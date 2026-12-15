/**
 * S4 — image relocation, the only step of the pipeline with network side effects.
 *
 * Contract highlights (all of them are hard constraints from §0.1 / §5.2.1):
 *  - **D1**: this stage runs *unconditionally* in `syncEngine`. `uploadEnabled === false` does
 *    not skip anything: every local reference is still reported as failed
 *    (`reason: "image.skip.disabled"`) and the result becomes `partial`. Silent success when
 *    images were never uploaded is forbidden.
 *  - **D2**: {@link ImagePipeline.preflight} always resolves. A missing or unreadable asset is
 *    a warning plus one failed entry, never an abort. There is no `return`/`throw` branch that
 *    depends on the pre-flight outcome.
 *  - A failed upload never throws: it returns `ok: false` with an i18n `reason`, the original
 *    reference stays in the body, and the entry is listed in `failed[]` (rendered at the top of
 *    the result panel, A3).
 */
import { sha256Hex } from "../api/juejinSign";
import type { AssetBinary, JuejinApi, ImageProcessResult, ImageRef, ImageUploadResult, KernelApi, PreflightReport } from "../types";
import { toSyncError } from "./errors";
import { replaceUrlToken } from "./markdown";
import type { Logger } from "./logger";

/** Gap between two uploads; part of the risk-control mitigation (FR-20). */
export const UPLOAD_INTERVAL_MS = 300;

/**
 * Persistence port of the `sha256 → CDN URL` image cache (0.2.0 §13 ①b).
 *
 * Implemented by the wiring layer over plugin storage; the pipeline stays storage-agnostic
 * (and testable with an in-memory fake). `flush` is called once per `process()` run, so one
 * run with 30 cache misses costs exactly one storage write, not thirty.
 */
export interface PersistentImageCache {
    get(hash: string): string | undefined;
    put(hash: string, url: string, mime: string): void;
    /** Mark an entry as just reused (LRU timestamp refresh). */
    reused(hash: string): void;
    flush(): Promise<void>;
}

export interface ImagePipelineOptions {
    api: JuejinApi;
    kernel: KernelApi;
    logger: Logger;
    /**
     * D1: `false` means "do not upload", **not** "skip the stage". Every local reference is
     * still reported as a failure so the user can never publish while believing images work.
     */
    uploadEnabled: boolean;
    intervalMs?: number;
    onProgress?: (done: number, total: number) => void;
    /** 0.2.0 §13 ①b: content-addressed upload cache; `undefined` disables it. */
    cache?: PersistentImageCache;
}

function delay(ms: number): Promise<void> {
    if (ms <= 0) {
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

function basename(path: string): string {
    const parts = path.split("/");
    return parts[parts.length - 1] || "image";
}

/** `data:image/png;base64,AAA…` → bytes + mime, or `null` when malformed. */
function decodeDataUri(uri: string): { bytes: ArrayBuffer; mime: string } | null {
    const match = /^data:([^;,]*)(;base64)?,(.*)$/is.exec(uri);
    if (!match) {
        return null;
    }
    const mime = match[1] || "application/octet-stream";
    const isBase64 = Boolean(match[2]);
    try {
        const raw = isBase64 ? atob(match[3]) : decodeURIComponent(match[3]);
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i += 1) {
            bytes[i] = raw.charCodeAt(i);
        }
        return { bytes: bytes.buffer, mime };
    } catch {
        return null;
    }
}

/** Image relocation stage. */
export class ImagePipeline {
    private readonly options: ImagePipelineOptions;
    /**
     * 0.2.0 §13 ②: binaries fetched by {@link preflight}, consumed by {@link process} —
     * the same asset is read from the kernel **once** per run instead of twice.
     * Cleared both by the next `preflight` and at the end of `process`, so nothing is held
     * between runs.
     */
    private readonly binaries = new Map<string, AssetBinary>();
    /** Timestamp of the last *network* upload in the current `process()` run (FR-20 spacing). */
    private lastNetworkUploadAt = 0;

    constructor(options: ImagePipelineOptions) {
        this.options = { ...options, intervalMs: options.intervalMs ?? UPLOAD_INTERVAL_MS };
    }

    /** Swap the settings-driven flags without rebuilding the pipeline. */
    configure(patch: { uploadEnabled?: boolean; intervalMs?: number; onProgress?: (done: number, total: number) => void; cache?: PersistentImageCache }): void {
        if (patch.uploadEnabled !== undefined) {
            this.options.uploadEnabled = patch.uploadEnabled;
        }
        if (patch.intervalMs !== undefined) {
            this.options.intervalMs = patch.intervalMs;
        }
        if (patch.onProgress !== undefined) {
            this.options.onProgress = patch.onProgress;
        }
        if (patch.cache !== undefined) {
            this.options.cache = patch.cache;
        }
    }

    /**
     * Best-effort reachability probe (D2).
     *
     * Always resolves; findings only become warnings. The caller keeps going regardless of
     * `reachable` — see the forbidden list in §5.2.1.
     */
    async preflight(refs: ImageRef[]): Promise<PreflightReport> {
        const report: PreflightReport = { total: refs.length, reachable: 0, warnings: [] };
        // A fresh run starts with a fresh binary cache — a probe result from a previous run
        // must never pass for "the asset is still there now".
        this.binaries.clear();
        try {
            for (const ref of refs) {
                if (ref.kind !== "local" || !ref.assetPath) {
                    // A remote/data reference cannot "miss" locally; do not report it as incomplete.
                    report.reachable += 1;
                    continue;
                }
                try {
                    const binary = await this.options.kernel.fetchAssetBinary(ref.assetPath);
                    if (binary) {
                        report.reachable += 1;
                        // §13 ②: keep the fresh bytes so process() does not read them a second time.
                        this.binaries.set(ref.assetPath, binary);
                    } else {
                        report.warnings.push(`preflight.miss:${ref.assetPath}`);
                    }
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    report.warnings.push(`preflight.error:${ref.assetPath}:${message}`);
                }
            }
        } catch (error) {
            // Even an unexpected failure only degrades to a warning.
            const message = error instanceof Error ? error.message : String(error);
            report.warnings.push(`preflight.fatal:${message}`);
        }
        if (report.reachable < report.total) {
            report.warnings.push("preflight.incomplete");
        }
        return report;
    }

    /**
     * Upload every local image and rewrite the body in place.
     *
     * Only complete URL tokens are replaced (boundary-aware, see {@link replaceUrlToken}) so
     * the surrounding `![alt](…)` syntax — and any longer URL sharing the same prefix — is
     * never damaged.
     */
    async process(markdown: string, refs: ImageRef[]): Promise<ImageProcessResult> {
        const results: ImageUploadResult[] = [];
        const failed: ImageUploadResult[] = [];
        const warnings: string[] = [];
        const replacements = new Map<string, string>();
        const done = new Set<string>();
        let uploaded = 0;
        let seen = 0;
        // FR-20 spacing is between two *network* uploads; cache hits are local work and reset
        // nothing (0.2.0 §13 ①b).
        this.lastNetworkUploadAt = 0;

        try {
            for (const ref of refs) {
                seen += 1;
                if (done.has(ref.ref)) {
                    this.options.onProgress?.(seen, refs.length);
                    continue;
                }
                done.add(ref.ref);

                if (ref.kind === "remote") {
                    // P0 keeps remote images untouched; hotlink protection is surfaced as a warning.
                    results.push({
                        kind: ref.kind,
                        ref: ref.ref,
                        sourceUrl: ref.sourceUrl,
                        ok: false,
                        reason: "image.skip.remote",
                    });
                    if (!warnings.includes("sync.warn.remoteImage")) {
                        warnings.push("sync.warn.remoteImage");
                    }
                    // Remote references count towards progress too, otherwise the bar stalls
                    // below 100% whenever the body mixes local and remote images.
                    this.options.onProgress?.(seen, refs.length);
                    continue;
                }

                const result = await this.relocate(ref);
                results.push(result);
                if (result.ok && result.cdnUrl) {
                    uploaded += 1;
                    replacements.set(ref.ref, result.cdnUrl);
                } else {
                    failed.push(result);
                }
                this.options.onProgress?.(seen, refs.length);
            }

            let output = markdown;
            // Longest token first: a shorter path that is a prefix of another one must not get
            // the chance to rewrite the longer token's occurrence.
            const ordered = [...replacements.entries()].sort((a, b) => b[0].length - a[0].length);
            ordered.forEach(([token, cdnUrl]) => {
                output = replaceUrlToken(output, token, cdnUrl);
            });

            return {
                markdown: output,
                total: refs.length,
                uploaded,
                failed,
                results,
                warnings,
            };
        } finally {
            // One storage write per run, however many uploads succeeded (§13 ①b).
            await this.options.cache?.flush();
            // The preflight binaries have served their purpose; never hold image bytes past
            // the end of a run (§13 ②).
            this.binaries.clear();
        }
    }

    /**
     * Relocate a single reference. Never throws; failures are values.
     *
     * Order of operations (0.2.0): resolve bytes → hash → persistent cache hit? → upload.
     * The cache is keyed by the **full** sha256 of the bytes, so the same picture under two
     * file names, or the same inline data URI in two documents, uploads exactly once.
     */
    private async relocate(ref: ImageRef): Promise<ImageUploadResult> {
        const startedAt = Date.now();
        const base: ImageUploadResult = {
            kind: ref.kind,
            ref: ref.ref,
            assetPath: ref.assetPath,
            sourceUrl: ref.sourceUrl,
            ok: false,
        };

        if (!this.options.uploadEnabled) {
            // D1: explicit, countable failure — never a silent pass. The cache is deliberately
            // *not* consulted here: "disabled" means "no Juejin-hosted images", including ones
            // uploaded earlier.
            return { ...base, reason: "image.skip.disabled", elapsedMs: 0 };
        }

        try {
            let bytes: ArrayBuffer;
            let mime: string;
            let filename: string;

            if (ref.kind === "data") {
                const decoded = decodeDataUri(ref.ref);
                if (!decoded || decoded.bytes.byteLength === 0) {
                    return { ...base, reason: "image.err.empty", elapsedMs: Date.now() - startedAt };
                }
                bytes = decoded.bytes;
                mime = decoded.mime;
                filename = `inline-${sha256Hex(new Uint8Array(bytes)).slice(0, 8)}.png`;
            } else {
                if (!ref.assetPath) {
                    return { ...base, reason: "image.err.missingAsset", elapsedMs: Date.now() - startedAt };
                }
                // §13 ②: the preflight already read this binary; only fetch when this run has
                // no fresh copy (e.g. `retryFailedImages`, which skips the preflight).
                const binary = this.binaries.get(ref.assetPath) ?? (await this.options.kernel.fetchAssetBinary(ref.assetPath));
                if (!binary) {
                    this.options.logger.warn(`image missing: ${ref.assetPath}`);
                    return { ...base, reason: "image.err.missingAsset", elapsedMs: Date.now() - startedAt };
                }
                if (binary.bytes.byteLength === 0) {
                    return { ...base, reason: "image.err.empty", elapsedMs: Date.now() - startedAt };
                }
                bytes = binary.bytes;
                mime = binary.mime;
                filename = basename(ref.assetPath);
            }

            const hash = sha256Hex(new Uint8Array(bytes));
            const cached = this.options.cache?.get(hash);
            if (cached) {
                this.options.cache?.reused(hash);
                return { ...base, ok: true, cdnUrl: cached, reused: true, elapsedMs: Date.now() - startedAt };
            }

            // FR-20: hold the gap before every *network* upload attempt, not between every
            // reference — and a failed upload counts too, otherwise retries would burst.
            if (this.lastNetworkUploadAt > 0) {
                await delay(this.options.intervalMs ?? UPLOAD_INTERVAL_MS);
            }
            this.lastNetworkUploadAt = Date.now();
            const cdnUrl = await this.options.api.uploadImage(bytes, mime, filename);
            this.options.cache?.put(hash, cdnUrl, mime);
            return { ...base, ok: true, cdnUrl, elapsedMs: Date.now() - startedAt };
        } catch (error) {
            const issue = toSyncError(error);
            this.options.logger.warn(`image upload failed for ${ref.ref}: ${issue.message}`);
            return {
                ...base,
                reason: issue.i18nKey,
                reasonParams: { ...issue.params },
                elapsedMs: Date.now() - startedAt,
            };
        }
    }
}
