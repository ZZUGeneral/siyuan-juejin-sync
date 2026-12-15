/**
 * Forward sync orchestration: the state machine of PRD §7.3 and the flow of §4.1.
 *
 * Full sequence: **S0–S5 → M1 → submit** (§5.2.0).
 *  - S0–S3 / S5 live in `core/markdown.ts` (`sanitize`),
 *  - S4 lives in `core/images.ts` and is called **unconditionally** (D1),
 *  - M1 (title / excerpt / category / tags → `DraftInput`) is assembled here.
 *
 * Two rules that are easy to break and therefore spelled out:
 *  - **D1** the image stage always runs. `autoUploadImages === false` produces failures, never a
 *    silent pass.
 *  - **D2** the pre-flight result is only ever turned into warnings. There is no early return
 *    between the pre-flight and the draft submission.
 */
import type { BatchSummary, ImageRef, JuejinApi, DraftInput, DocBinding, KernelApi, LastRunRecord, SyncAction, SyncPreview, SyncResult, SyncStatus } from "../types";
import { BRIEF_MIN, ErrorKind } from "../types";
import { draftUrl } from "../api/juejin";
import { countChars, buildBrief, fitBrief, plainText } from "./brief";
import { BindingService } from "./binding";
import { toSyncError, isPublishedHint, SyncError } from "./errors";
import { ImagePipeline } from "./images";
import type { Logger } from "./logger";
import { extractTitle, sanitize, UNSUPPORTED_PLACEHOLDER_KEY } from "./markdown";
import type { SettingsService } from "./settings";
import type { SyncStore } from "./store";
import type { SyncSettings } from "../types";

export interface SyncOverrides {
    title?: string;
    brief?: string;
    categoryId?: string;
    tagIds?: string[];
    /** Set only after the second confirmation of `publishMode === "publish"` (FR-13). */
    confirmedPublish?: boolean;
    /** FR-14①: set only after the dialog collected an explicit second confirmation. */
    confirmedUpdatePublished?: boolean;
}

export interface SyncEngineOptions {
    kernel: KernelApi;
    api: JuejinApi;
    settings: SettingsService;
    binding: BindingService;
    pipeline: ImagePipeline;
    store: SyncStore;
    logger: Logger;
    /** i18n resolver — the engine never renders text itself. */
    translate: (key: string, params?: Record<string, string | number>) => string;
    /** Progress callback: receives an i18n key plus optional counters. */
    onProgress?: (stage: string, done: number, total: number) => void;
}

interface LastRun {
    docId: string;
    /** Markdown that was actually submitted (images already replaced). */
    markdown: string;
    /** Locally failed references, so a retry re-uploads only those. */
    failedRefs: Array<{ ref: string; assetPath?: string }>;
    /** Degradations of the last full run, so a retry result stays truthful about partial. */
    degradations: SyncResult["degradations"];
    meta: DraftInput;
    draftId: string;
    /** FR-14①: set when the last submission was a published-article update. */
    articleId?: string;
    status?: SyncStatus;
}

/** Order-insensitive tag list equality (the skip gate compares user-edited tags). */
function sameTagIds(a: string[], b: string[]): boolean {
    if (a.length !== b.length) {
        return false;
    }
    const seen = new Set(a);
    return b.every((id) => seen.has(id)) && new Set(b).size === b.length;
}

export class SyncEngine {
    private readonly deps: SyncEngineOptions;
    private lastRun: LastRun | null = null;
    /** True while a batch run owns the loop; single-doc `sync()` politely refuses (§13 ⑤). */
    private batchActive = false;

    constructor(options: SyncEngineOptions) {
        this.deps = options;
    }

    /* ---------------- preview ---------------- */

    /**
     * Build the read-only view shown by the confirmation dialog (M1 input).
     *
     * No upload happens here; the image count is the number of distinct references found.
     */
    async preview(docId: string): Promise<SyncPreview> {
        const settings = await this.deps.settings.load();
        const doc = await this.deps.kernel.exportMdContent(docId);
        const binding = await this.deps.binding.read(docId);
        const clean = sanitize(doc.content, { placeholder: this.placeholder });
        const notebook = await this.notebookOf(docId);
        const meta = await this.resolveMeta(settings, binding, notebook, {});
        const title = this.composeTitle(settings, extractTitle(clean.markdown) || this.titleFromPath(doc.hPath));

        // A1: a body shorter than the brief floor cannot yield a real excerpt — the generated
        // brief would be padded repetition. Surface that as an explicit "write it yourself"
        // warning instead of letting it pass silently.
        const warnings = [...clean.warnings];
        if (countChars(plainText(clean.markdown)) < BRIEF_MIN) {
            warnings.push("sync.warn.shortBody");
        }

        return {
            docId,
            notebook,
            title,
            brief: buildBrief(clean.markdown, { fallback: this.deps.translate("sync.brief.fallback") }),
            categoryId: meta.categoryId,
            tagIds: meta.tagIds,
            // FR-28: an imported document always starts a new article, even if a stale draft-id
            // survived from before the import. A *published* document is "blocked" unless the
            // experimental FR-14① update path is enabled (§13 ④).
            action:
                binding.status === "published"
                    ? settings.allowUpdatePublished && binding.articleId
                        ? "updated"
                        : "blocked"
                    : binding.draftId && binding.status !== "imported"
                      ? "updated"
                      : "created",
            status: binding.status ?? "unsynced",
            publishMode: settings.publishMode,
            binding,
            imageTotal: clean.imageRefs.length,
            contentLength: countChars(clean.markdown),
            degradations: clean.degradations,
            warnings,
        };
    }

    /* ---------------- sync ---------------- */

    /** Execute one sync. Never throws; every failure becomes a {@link SyncResult}. */
    async sync(docId: string, overrides: SyncOverrides = {}): Promise<SyncResult> {
        // A batch run owns the pipeline loop; a single-doc sync racing it would interleave two
        // drafts and corrupt the busy flag (§13 ⑤).
        if (this.batchActive) {
            return this.blockedResult(
                docId,
                new Date().toISOString(),
                Date.now(),
                new SyncError(ErrorKind.UNKNOWN, { i18nKey: "sync.blocked.busy" }),
            );
        }
        return this.executeSync(docId, overrides);
    }

    private async executeSync(docId: string, overrides: SyncOverrides): Promise<SyncResult> {
        const startedAt = new Date().toISOString();
        const startedMs = Date.now();
        const state = this.deps.store.getState();
        if (state.busy) {
            return this.blockedResult(
                docId,
                startedAt,
                startedMs,
                new SyncError(ErrorKind.UNKNOWN, { i18nKey: "sync.blocked.busy" }),
            );
        }

        this.deps.store.patch({ busy: true, docId, status: "syncing", banner: null, progress: null });
        try {
            const result = await this.run(docId, overrides, startedAt, startedMs);
            this.applyResult(result);
            return result;
        } catch (error) {
            const issue = toSyncError(error);
            const result = this.blockedResult(docId, startedAt, startedMs, issue);
            await this.rememberFailure(docId, issue);
            this.applyResult(result);
            return result;
        } finally {
            this.deps.store.patch({ busy: false, progress: null });
        }
    }

    private async run(
        docId: string,
        overrides: SyncOverrides,
        startedAt: string,
        startedMs: number,
    ): Promise<SyncResult> {
        const settings = await this.deps.settings.load();

        // ---- read (FR-04)
        this.progress("sync.progress.reading", 0, 0);
        const doc = await this.deps.kernel.exportMdContent(docId);
        if (!doc.content.trim()) {
            throw new SyncError(ErrorKind.UNKNOWN, { i18nKey: "sync.blocked.empty" });
        }

        // ---- S0-S3 + S5
        this.progress("sync.progress.sanitizing", 0, 0);
        const clean = sanitize(doc.content, { placeholder: this.placeholder });
        const binding = await this.deps.binding.read(docId);

        // ---- repeat-sync guard (FR-10) + experimental update path (FR-14①, §13 ④)
        const updatePublished =
            binding.status === "published" &&
            settings.allowUpdatePublished &&
            (binding.articleId ?? "").length > 0;
        if (binding.status === "published" && !updatePublished) {
            throw new SyncError(ErrorKind.UNKNOWN, { i18nKey: "sync.blocked.published" });
        }
        if (updatePublished && !overrides.confirmedUpdatePublished) {
            // Default-safe, same shape as FR-13: the engine never performs a public mutation
            // because a setting alone says so.
            throw new SyncError(ErrorKind.UNKNOWN, { i18nKey: "sync.update.confirmRequired" });
        }

        // ---- meta validation *before* wasting uploads (config check, not content review)
        const notebook = await this.notebookOf(docId);
        const warnings: string[] = [...clean.warnings];
        const meta = await this.resolveMeta(settings, binding, notebook, overrides, warnings);
        if (!meta.categoryId) {
            throw new SyncError(ErrorKind.UNKNOWN, { i18nKey: "sync.blocked.noCategory" });
        }
        if (meta.tagIds.length === 0) {
            throw new SyncError(ErrorKind.UNKNOWN, { i18nKey: "sync.blocked.noTag" });
        }

        // ---- §13 ①a: hash short-circuit — nothing new to submit, no request leaves the machine.
        //
        // Runs *before* preflight/process on purpose: a skip that first re-uploads every image
        // and then discards the result would burn the FR-20 budget for nothing. Requires the
        // *persisted* last-run record (the binding alone knows neither the submitted title nor
        // whether images failed), draft mode (a publish must never be short-circuited), and an
        // exact match of content hash **and** every meta field the user could have edited in
        // the dialog. The title/brief compared here are derived from the *clean* body; they
        // equal the submitted ones unless an image reference falls inside the brief window —
        // in which case the comparison simply never matches and the run falls through to a
        // full submission (conservative direction). First sync of a document can never skip.
        if (
            settings.publishMode === "draft" &&
            binding.status === "draft" &&
            (binding.draftId ?? "").length > 0 &&
            binding.contentHash === clean.contentHash
        ) {
            const skipTitle = this.composeTitle(
                settings,
                overrides.title?.trim() || extractTitle(clean.markdown) || this.titleFromPath(doc.hPath),
            );
            const fallback = this.deps.translate("sync.brief.fallback");
            const skipBrief = fitBrief(overrides.brief ?? buildBrief(clean.markdown, { fallback }), { fallback });
            const record = await this.deps.settings.loadLastRun(docId);
            if (
                record &&
                record.draftId === binding.draftId &&
                record.status === "draft" &&
                record.imageFailed === 0 &&
                record.title === skipTitle &&
                record.brief === skipBrief &&
                record.categoryId === meta.categoryId &&
                sameTagIds(record.tagIds, meta.tagIds)
            ) {
                this.deps.logger.info(`sync skipped for ${docId}: content hash and meta unchanged`);
                return {
                    ok: true,
                    partial: false,
                    docId,
                    action: "skipped",
                    status: "draft",
                    title: skipTitle,
                    draftId: binding.draftId,
                    juejinUrl: draftUrl(binding.draftId),
                    imageTotal: clean.imageRefs.length,
                    imageUploaded: 0,
                    imageFailed: [],
                    degradations: clean.degradations,
                    warnings,
                    brief: skipBrief,
                    startedAt,
                    elapsedMs: Date.now() - startedMs,
                };
            }
        }

        // ---- D2: pre-flight is informational only and cannot abort the run
        this.progress("sync.progress.images", 0, clean.imageRefs.length);
        const preflight = await this.deps.pipeline.preflight(clean.imageRefs);
        if (preflight.warnings.length > 0) {
            warnings.push("sync.warn.precheckFailed");
            this.deps.logger.warn(`image preflight incomplete: ${preflight.warnings.join(", ")}`);
        }

        // ---- D1: S4 always runs, whatever `autoUploadImages` says
        const images = await this.deps.pipeline.process(clean.markdown, clean.imageRefs);
        images.warnings.forEach((warning) => {
            if (!warnings.includes(warning)) {
                warnings.push(warning);
            }
        });
        if (images.failed.some((item) => item.reason === "image.skip.disabled") && !warnings.includes("sync.blocked.noImage")) {
            warnings.push("sync.blocked.noImage");
        }

        // ---- M1: assemble the legal payload (the only place a length rule exists)
        const title = this.composeTitle(
            settings,
            overrides.title?.trim() || extractTitle(images.markdown) || this.titleFromPath(doc.hPath),
        );
        const fallback = this.deps.translate("sync.brief.fallback");
        const brief = fitBrief(overrides.brief ?? buildBrief(images.markdown, { fallback }), { fallback });
        const input: DraftInput = {
            title,
            briefContent: brief,
            categoryId: meta.categoryId,
            tagIds: meta.tagIds,
            markdown: images.markdown,
            coverImage: "",
        };

        // ---- submit
        this.progress("sync.progress.submitting", 0, 0);
        // FR-28: an imported document is a *new* article on the forward path. Even if a stale
        // forward binding survived on the block (e.g. an overwrite import from an older plugin
        // version), never update that draft — it belongs to a different article and updating it
        // would silently overwrite the original Juejin draft.
        const isImported = binding.status === "imported";
        const existingDraftId = isImported ? "" : (binding.draftId ?? "");
        let draftId = existingDraftId;
        let articleId = isImported ? "" : (binding.articleId ?? "");
        let action: SyncAction = existingDraftId ? "updated" : "created";

        if (settings.publishMode === "publish" && !updatePublished && !overrides.confirmedPublish) {
            // Default-safe: publishing is never implied by a setting alone (FR-13).
            throw new SyncError(ErrorKind.UNKNOWN, { i18nKey: "sync.publish.confirmTitle" });
        }

        if (updatePublished) {
            // FR-14① (§13 ④): mutate the published article. A rejection here leaves the online
            // original intact — that is what makes the off-by-default experiment safe.
            const ref = await this.deps.api.updatePublishedArticle(articleId, input);
            articleId = ref.articleId;
            action = "updated";
        } else if (existingDraftId) {
            try {
                const updated = await this.deps.api.updateDraft(existingDraftId, input);
                draftId = updated.draftId;
            } catch (error) {
                const issue = toSyncError(error);
                if (!isPublishedHint(issue)) {
                    throw issue;
                }
                // FR-10② / PRD R6: the local status said "draft" but Juejin refuses to edit it,
                // which is what happens once the user publishes on the web. We cannot verify the
                // article state without another round trip, so record "unknown" and tell the user
                // to check the website instead of retrying an operation that can never succeed.
                this.deps.logger.warn(`draft ${existingDraftId} rejected as not editable, marking status unknown`);
                await this.deps.binding.write(docId, {
                    status: "unknown",
                    lastError: this.deps.translate(issue.i18nKey, issue.params),
                });
                if (!warnings.includes("sync.hint.maybePublished")) {
                    warnings.push("sync.hint.maybePublished");
                }
                return {
                    ok: false,
                    partial: false,
                    docId,
                    action: "blocked",
                    status: "unknown",
                    title,
                    draftId: existingDraftId,
                    juejinUrl: draftUrl(existingDraftId),
                    imageTotal: images.total,
                    imageUploaded: images.uploaded,
                    imageFailed: images.failed,
                    degradations: clean.degradations,
                    warnings,
                    brief,
                    error: issue.toIssue(),
                    startedAt,
                    elapsedMs: Date.now() - startedMs,
                };
            }
        } else {
            const created = await this.deps.api.createDraft(input);
            draftId = created.draftId;
            action = "created";
        }

        if (settings.publishMode === "publish" && !updatePublished) {
            const published = await this.deps.api.publishDraft(draftId, input);
            articleId = published.articleId;
        }

        const status: SyncStatus =
            updatePublished || settings.publishMode === "publish" ? "published" : "draft";

        // ---- write back (FR-09)
        this.progress("sync.progress.writing", 0, 0);
        await this.deps.binding.write(docId, {
            draftId,
            articleId: articleId || undefined,
            syncTime: new Date().toISOString(),
            status,
            contentHash: clean.contentHash,
            categoryId: meta.categoryId,
            tagIds: meta.tagIds,
            brief,
            lastError: "",
            // FR-28: once an imported document has been synced forward it is bound to the NEW
            // draft; dropping the import provenance keeps the next sync an update (FR-10)
            // instead of creating yet another article.
            ...(isImported ? { sourceArticleId: "" } : {}),
        });

        this.lastRun = {
            docId,
            markdown: images.markdown,
            failedRefs: images.failed.map((item) => ({ ref: item.ref, assetPath: item.assetPath })),
            degradations: clean.degradations,
            meta: input,
            draftId,
            articleId: articleId || undefined,
            status,
        };
        await this.persistLastRun(docId, {
            docId,
            contentHash: clean.contentHash,
            title: input.title,
            brief: input.briefContent,
            categoryId: input.categoryId,
            tagIds: input.tagIds,
            draftId,
            status,
            imageFailed: images.failed.length,
            failedRefs: images.failed.map((item) => ({ ref: item.ref, assetPath: item.assetPath })),
            degradations: clean.degradations,
            at: new Date().toISOString(),
        });

        const juejinUrl = articleId ? `https://juejin.cn/post/${articleId}` : draftId ? draftUrl(draftId) : "";

        return {
            ok: true,
            partial: images.failed.length > 0 || clean.degradations.length > 0,
            docId,
            action,
            status,
            title,
            articleId: articleId || undefined,
            draftId,
            juejinUrl,
            imageTotal: images.total,
            imageUploaded: images.uploaded,
            imageFailed: images.failed,
            degradations: clean.degradations,
            warnings,
            brief,
            startedAt,
            elapsedMs: Date.now() - startedMs,
        };
    }

    /* ---------------- retry ---------------- */

    /**
     * Re-upload only the images that failed in the previous run and update the same draft.
     *
     * Falls back to a full sync when there is nothing to retry. Since 0.2.0 (§13 ⑥) the
     * fallback chain has one more link: when the in-memory run is gone (restart) but the
     * persisted last-run record says the document is unchanged, the run is *re-derived* —
     * re-export, re-sanitize, hash check — and the previously-succeeded images resolve from
     * the persistent image cache, so only the actually-failed ones are uploaded again.
     */
    async retryFailedImages(docId: string): Promise<SyncResult> {
        // Same busy guard as sync(): a retry running concurrently with a sync would race two
        // updateDraft/createDraft calls against the same draft and corrupt the busy flag.
        if (this.deps.store.getState().busy || this.batchActive) {
            return this.blockedResult(
                docId,
                new Date().toISOString(),
                Date.now(),
                new SyncError(ErrorKind.UNKNOWN, { i18nKey: "sync.blocked.busy" }),
            );
        }
        let last = this.lastRun && this.lastRun.docId === docId ? this.lastRun : null;
        let refs: ImageRef[] | null = null;

        if (!last || last.failedRefs.length === 0) {
            const restored = await this.restoreLastRun(docId);
            if (!restored) {
                return this.sync(docId);
            }
            last = restored.last;
            refs = restored.refs;
        }
        if (!refs) {
            // Only local references can be retried; a remote image is skipped by design (P0),
            // so retrying it would just produce a misleading "asset missing" entry.
            // Computed *before* the busy patch: the fallback must be able to enter sync().
            const local = last.failedRefs
                .filter((item) => (item.assetPath ?? "").length > 0)
                .map((item) => ({
                    kind: "local" as const,
                    ref: item.ref,
                    assetPath: item.assetPath,
                }));
            if (local.length === 0) {
                return this.sync(docId);
            }
            refs = local;
        }

        const startedAt = new Date().toISOString();
        const startedMs = Date.now();
        this.deps.store.patch({ busy: true, docId, status: "syncing", banner: null });
        try {
            const images = await this.deps.pipeline.process(last.markdown, refs);
            const markdown = images.markdown;
            // FR-14①: a run that updated a published article retries against the article, not
            // the (frozen) draft.
            if (last.status === "published" && last.articleId) {
                await this.deps.api.updatePublishedArticle(last.articleId, { ...last.meta, markdown });
            } else {
                await this.deps.api.updateDraft(last.draftId, { ...last.meta, markdown });
            }
            // Keep the binding truthful after a successful retry (FR-09): refresh sync-time and
            // clear the stale failure note; the content hash is unchanged (S0–S3 output).
            await this.deps.binding.write(docId, {
                syncTime: new Date().toISOString(),
                lastError: "",
            });
            const result: SyncResult = {
                ok: true,
                partial: images.failed.length > 0 || last.degradations.length > 0,
                docId,
                action: "updated",
                status: last.status === "published" ? "published" : "draft",
                title: last.meta.title,
                articleId: last.articleId,
                draftId: last.draftId,
                juejinUrl: last.articleId
                    ? `https://juejin.cn/post/${last.articleId}`
                    : draftUrl(last.draftId),
                imageTotal: images.total,
                imageUploaded: images.uploaded,
                imageFailed: images.failed,
                degradations: last.degradations,
                warnings: images.warnings,
                brief: last.meta.briefContent,
                startedAt,
                elapsedMs: Date.now() - startedMs,
            };
            // Refresh the persisted record so the next restart still knows what failed (§13 ⑥).
            await this.persistRetryOutcome(docId, images);
            this.lastRun = { ...last, markdown, failedRefs: images.failed.map((item) => ({ ref: item.ref, assetPath: item.assetPath })) };
            this.applyResult(result);
            return result;
        } catch (error) {
            const issue = toSyncError(error);
            const result = this.blockedResult(docId, startedAt, startedMs, issue);
            this.applyResult(result);
            return result;
        } finally {
            this.deps.store.patch({ busy: false, progress: null });
        }
    }

    /**
     * §13 ⑥: rebuild a retryable run from the persisted record.
     *
     * The record deliberately stores no markdown; the body is re-derived (export → sanitize)
     * and only accepted when the content hash still matches. Published runs are **not**
     * restorable — updating a public article must go through the confirmed dialog flow again.
     */
    private async restoreLastRun(docId: string): Promise<{ last: LastRun; refs: ImageRef[] } | null> {
        let record: LastRunRecord | null = null;
        try {
            record = await this.deps.settings.loadLastRun(docId);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.deps.logger.warn(`loadLastRun(${docId}) failed: ${message}`);
            return null;
        }
        if (!record || record.failedRefs.length === 0 || record.status !== "draft" || !record.draftId) {
            return null;
        }
        const doc = await this.deps.kernel.exportMdContent(docId);
        const clean = sanitize(doc.content, { placeholder: this.placeholder });
        if (clean.contentHash !== record.contentHash) {
            // The document moved on since the failed run — a full sync is the only honest path.
            this.deps.logger.info(`persisted retry for ${docId} skipped: content changed`);
            return null;
        }
        const last: LastRun = {
            docId,
            markdown: clean.markdown,
            failedRefs: record.failedRefs,
            degradations: record.degradations,
            meta: {
                title: record.title,
                briefContent: record.brief,
                categoryId: record.categoryId,
                tagIds: record.tagIds,
                markdown: clean.markdown,
                coverImage: "",
            },
            draftId: record.draftId,
            status: "draft",
        };
        // Re-process **all** references: the clean body carries local paths everywhere, and the
        // previously-succeeded ones resolve from the image cache instead of re-uploading.
        return { last, refs: clean.imageRefs };
    }

    /* ---------------- batch (§13 ⑤) ---------------- */

    /**
     * Sync several documents, one at a time, on the **draft** path only.
     *
     * Design limits, deliberately conservative for a first batch feature:
     *  - serial, never concurrent: one draft pipeline, one FR-20 budget, honest busy state;
     *  - `publishMode === "publish"` is refused outright — publishing N articles with one
     *    click is exactly the irreversible action the PRD wants a per-document confirmation
     *    for, so the caller is told to switch modes instead of being silently throttled;
     *  - per-document overrides do not exist here: category/tags come from mapping/binding/
     *    defaults, and a document that cannot resolve them fails *alone* in the summary.
     *
     * Never throws; every failure is a per-document {@link SyncResult}.
     */
    async syncBatch(
        docIds: string[],
        onDoc?: (event: { phase: "start" | "done"; index: number; total: number; docId: string; result?: SyncResult }) => void,
    ): Promise<BatchSummary> {
        const startedMs = Date.now();
        const startedAt = new Date().toISOString();

        if (docIds.length === 0) {
            return { docIds: [], results: [], ok: 0, partial: 0, failed: 0, skipped: 0, elapsedMs: 0 };
        }
        const busyError = (): SyncResult =>
            this.blockedResult(
                docIds[0],
                startedAt,
                Date.now(),
                new SyncError(ErrorKind.UNKNOWN, { i18nKey: "sync.blocked.busy" }),
            );
        if (this.deps.store.getState().busy || this.batchActive) {
            const results = docIds.map(() => busyError());
            return this.batchSummary(docIds, results, startedMs);
        }
        // Set BEFORE the first await: a synchronous `sync()` call issued right after
        // `syncBatch()` (without awaiting it) must already see the batch running and
        // return busy, instead of racing the batch for the kernel.
        this.batchActive = true;
        try {
            const settings = await this.deps.settings.load();
            if (settings.publishMode === "publish") {
                const results = docIds.map((docId) =>
                    this.blockedResult(
                        docId,
                        startedAt,
                        Date.now(),
                        new SyncError(ErrorKind.UNKNOWN, { i18nKey: "sync.batch.publishMode" }),
                    ),
                );
                return this.batchSummary(docIds, results, startedMs);
            }

            const results: SyncResult[] = [];
            for (let index = 0; index < docIds.length; index += 1) {
                const docId = docIds[index];
                onDoc?.({ phase: "start", index, total: docIds.length, docId });
                const result = await this.executeSync(docId, {});
                results.push(result);
                onDoc?.({ phase: "done", index, total: docIds.length, docId, result });
            }
            return this.batchSummary(docIds, results, startedMs);
        } finally {
            this.batchActive = false;
        }
    }

    private batchSummary(docIds: string[], results: SyncResult[], startedMs: number): BatchSummary {
        return {
            docIds,
            results,
            // "ok" counts real submissions; skips have their own counter.
            ok: results.filter((item) => item.ok && !item.partial && item.action !== "skipped").length,
            partial: results.filter((item) => item.ok && item.partial).length,
            failed: results.filter((item) => !item.ok).length,
            skipped: results.filter((item) => item.action === "skipped").length,
            elapsedMs: Date.now() - startedMs,
        };
    }

    /* ---------------- helpers ---------------- */

    private placeholder = (kind: keyof typeof UNSUPPORTED_PLACEHOLDER_KEY): string =>
        this.deps.translate(UNSUPPORTED_PLACEHOLDER_KEY[kind]);

    private progress(stage: string, done: number, total: number): void {
        this.deps.store.patch({ progress: { label: stage, done, total } });
        this.deps.onProgress?.(stage, done, total);
    }

    /** Persist the last-run record; a storage failure degrades to a warning (sync succeeded). */
    private async persistLastRun(docId: string, record: LastRunRecord): Promise<void> {
        try {
            await this.deps.settings.saveLastRun(record);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.deps.logger.warn(`saveLastRun(${docId}) failed: ${message}`);
        }
    }

    /** After a retry, refresh the persisted record's failure bookkeeping (§13 ⑥). */
    private async persistRetryOutcome(docId: string, images: { failed: Array<{ ref: string; assetPath?: string }> }): Promise<void> {
        const record = await this.deps.settings.loadLastRun(docId);
        if (!record || record.docId !== docId) {
            return;
        }
        await this.persistLastRun(docId, {
            ...record,
            imageFailed: images.failed.length,
            failedRefs: images.failed.map((item) => ({ ref: item.ref, assetPath: item.assetPath })),
            at: new Date().toISOString(),
        });
    }

    private composeTitle(settings: SyncSettings, base: string): string {
        const trimmed = base.trim();
        return `${settings.titlePrefix}${trimmed}${settings.titleSuffix}`.trim();
    }

    private titleFromPath(hPath: string): string {
        const parts = hPath.split("/").filter((item) => item.length > 0);
        return parts.length > 0 ? parts[parts.length - 1] : "";
    }

    private async notebookOf(docId: string): Promise<string> {
        try {
            return await this.deps.kernel.getDocNotebook(docId);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.deps.logger.warn(`getDocNotebook(${docId}) failed: ${message}`);
            return "";
        }
    }

    /**
     * Resolve category and tags: override → notebook mapping → previous binding → global default.
     */
    private async resolveMeta(
        settings: SyncSettings,
        binding: DocBinding,
        notebook: string,
        overrides: SyncOverrides,
        warnings?: string[],
    ): Promise<{ categoryId: string; tagIds: string[] }> {
        const mapping = notebook ? settings.notebookCategoryMapping[notebook] : undefined;
        let categoryId = overrides.categoryId?.trim() ?? "";
        let tagIds = overrides.tagIds && overrides.tagIds.length > 0 ? [...overrides.tagIds] : [];

        if (!categoryId && mapping?.categoryId) {
            categoryId = mapping.categoryId;
        }
        if (tagIds.length === 0 && mapping?.tagIds && mapping.tagIds.length > 0) {
            tagIds = [...mapping.tagIds];
        }
        if (!categoryId && binding.categoryId) {
            categoryId = binding.categoryId;
        }
        if (tagIds.length === 0 && binding.tagIds && binding.tagIds.length > 0) {
            tagIds = [...binding.tagIds];
        }
        if (!categoryId) {
            categoryId = settings.defaultCategoryId;
        }
        if (tagIds.length === 0) {
            tagIds = [...settings.defaultTagIds];
        }
        // Only warn when the user actually configured per-notebook overrides but this notebook
        // is not among them. With no mapping at all the global defaults are the intended setup,
        // and a warning on every single sync would drown the real ones (failed images).
        const hasMapping = Object.keys(settings.notebookCategoryMapping).length > 0;
        if (warnings && notebook && hasMapping && !mapping) {
            warnings.push("sync.warn.notebookMappingMissing");
        }
        return { categoryId, tagIds };
    }

    private async rememberFailure(docId: string, issue: SyncError): Promise<void> {
        try {
            await this.deps.binding.write(docId, {
                status: "failed",
                lastError: this.deps.translate(issue.i18nKey, issue.params),
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.deps.logger.warn(`could not persist failure state: ${message}`);
        }
    }

    private blockedResult(docId: string, startedAt: string, startedMs: number, issue: SyncError): SyncResult {
        return {
            ok: false,
            partial: false,
            docId,
            action: "blocked",
            status: "failed",
            title: "",
            imageTotal: 0,
            imageUploaded: 0,
            imageFailed: [],
            degradations: [],
            warnings: [],
            error: issue.toIssue(),
            startedAt,
            elapsedMs: Date.now() - startedMs,
        };
    }

    /** Reflect the result into the dock store + history. */
    private applyResult(result: SyncResult): void {
        const state = this.deps.store.getState();
        const bannerKind = result.error ? "error" : result.partial ? "warn" : "info";
        const bannerKey = result.error
            ? "plugin.banner.failed"
            : result.status === "published"
              ? "plugin.banner.published"
              : result.status === "imported"
                ? "plugin.banner.imported"
                : "plugin.banner.draft";
        this.deps.store.patch({
            status: result.ok ? result.status : "failed",
            busy: false,
            juejinUrl: result.juejinUrl ?? "",
            lastResult: result,
            banner: { kind: bannerKind, text: this.deps.translate(bannerKey) },
            docTitle: result.title || state.docTitle,
        });
        this.deps.store.pushHistory({
            docId: result.docId,
            docTitle: result.title,
            at: result.startedAt,
            ok: result.ok,
            action: result.action,
            articleId: result.articleId,
            imageFailed: result.imageFailed.length,
            error: result.error ? this.deps.translate(result.error.i18nKey, result.error.params) : undefined,
        });
    }
}
