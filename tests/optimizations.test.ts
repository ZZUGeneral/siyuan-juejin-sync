/**
 * 0.2.0 §13 optimization round — offline tests for the new behavior.
 *
 * Covers the five behavior changes that the existing suites deliberately pinned the *old*
 * semantics of:
 *
 *   ①a  the unchanged-content short circuit (skip) and everything that defeats it,
 *   ①b  the persistent `sha256 → CDN URL` image cache (incl. upload counting),
 *   ⑤   batch sync (serialization, busy guard, publish-mode refusal, event stream),
 *   ④   the opt-in update path for published articles (off/confirm/update),
 *   ⑥   retry-after-restart: last-run record + image cache re-derive a retry.
 *
 * Same discipline as `syncEngine.test.ts`: real engine/pipeline/store against fake
 * transports; no network, no kernel, no account.
 */
import { describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import { BindingService } from "../src/core/binding";
import { DEFAULT_SETTINGS } from "../src/core/settings";
import { ImagePipeline, type PersistentImageCache } from "../src/core/images";
import { SyncEngine } from "../src/core/syncEngine";
import { SyncStore } from "../src/core/store";
import { sha256Hex } from "../src/api/juejinSign";
import { BLOCK_ATTR } from "../src/types";
import type {
    JuejinApi,
    KernelApi,
    LastRunRecord,
    SyncSettings,
} from "../src/types";
import type { Logger } from "../src/core/logger";
import type { SettingsService } from "../src/core/settings";

const DOC_A = "20261215220000-docaaaa";
const DOC_B = "20261215220000-docbbbb";
const DOC_C = "20261215220000-doccccc";

const silentLogger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
};

const t = (key: string, params?: Record<string, string | number>): string =>
    params ? `${key}:${JSON.stringify(params)}` : key;

/** One image per doc in the simple fixtures; the retry fixture has two. */
const contentOf = (title: string): string => {
    const slug = title.replace(/\s+/g, "-");
    return [
        "---",
        `title: ${title}`,
        "---",
        "",
        `# ${title}`,
        "",
        "A paragraph of body text that is long enough to look like a real article.",
        "",
        `![shot](assets/${slug}.png)`,
        "",
        "Tail paragraph.",
        "",
    ].join("\n");
};

const RETRY_CONTENT = [
    "---",
    "title: Retry Doc",
    "---",
    "",
    "# Retry Doc",
    "",
    "Body text before the images.",
    "",
    "![a](assets/aaa.png)",
    "",
    "![b](assets/bbb.png)",
    "",
    "Tail paragraph.",
    "",
].join("\n");

interface FakeApi extends Record<string, Mock> {
    createDraft: Mock;
    updateDraft: Mock;
    updatePublishedArticle: Mock;
    uploadImage: Mock;
}

interface FakeCache extends PersistentImageCache {
    /** Pre-seeded entries (hash → url). */
    entries: Map<string, string>;
    /** Entries added by `put` during the runs under test. */
    putEntries: Map<string, string>;
    /** Hashes reported via `reused` during the runs under test. */
    reusedHashes: Set<string>;
}

function createCache(seed: Record<string, string> = {}): FakeCache {
    const entries = new Map(Object.entries(seed));
    const putEntries = new Map<string, string>();
    const reusedHashes = new Set<string>();
    const fake = {
        entries,
        putEntries,
        reusedHashes,
        get: (hash: string) => entries.get(hash),
        put: (hash: string, url: string) => {
            entries.set(hash, url);
            putEntries.set(hash, url);
        },
        reused: (hash: string) => {
            reusedHashes.add(hash);
        },
        flush: vi.fn(async () => undefined),
    };
    return fake as unknown as FakeCache;
}

interface HarnessOptions {
    contents?: Record<string, string>;
    attrs?: Record<string, Record<string, string>>;
    settings?: Partial<SyncSettings>;
    /** Bytes per asset path; a missing path returns `null` (D2 preflight miss). */
    assetBytes?: Record<string, Uint8Array>;
    uploadImage?: Mock;
    cache?: PersistentImageCache;
}

interface Harness {
    engine: SyncEngine;
    api: FakeApi;
    kernel: KernelApi;
    store: SyncStore;
    lastRunStore: Map<string, LastRunRecord>;
    cache: FakeCache | undefined;
    attrsOf: (docId: string) => Record<string, string>;
}

function createHarness(options: HarnessOptions = {}): Harness {
    const contents: Record<string, string> = options.contents ?? {
        [DOC_A]: contentOf("Doc A"),
        [DOC_B]: contentOf("Doc B"),
        [DOC_C]: contentOf("Doc C"),
    };
    const settings: SyncSettings = {
        ...DEFAULT_SETTINGS,
        riskAccepted: true,
        defaultCategoryId: "6809637767543259144",
        defaultTagIds: ["tag-a"],
        requestIntervalMs: 0,
        publishMode: "draft",
        ...options.settings,
    };

    const attrStore = new Map<string, Record<string, string>>();
    Object.entries(options.attrs ?? {}).forEach(([docId, attrs]) => {
        attrStore.set(docId, { ...attrs });
    });

    const kernel = {
        exportMdContent: vi.fn(async (docId: string) => ({
            hPath: `/notes/${docId}`,
            content: contents[docId] ?? "",
        })),
        getBlockAttrs: vi.fn(async (id: string) => ({ ...(attrStore.get(id) ?? {}) })),
        setBlockAttrs: vi.fn(async (id: string, attrs: Record<string, string>) => {
            const merged = { ...(attrStore.get(id) ?? {}) };
            Object.entries(attrs).forEach(([key, value]) => {
                if (value === "") {
                    delete merged[key];
                } else {
                    merged[key] = value;
                }
            });
            attrStore.set(id, merged);
        }),
        getDocNotebook: vi.fn(async () => "nb-1"),
        createDocWithMd: vi.fn(async () => "new-doc"),
        fetchAssetBinary: vi.fn(async (path: string) => {
            const bytes = (options.assetBytes ?? {})[path];
            if (bytes) {
                return { bytes: bytes.buffer, mime: "image/png" };
            }
            // A fixture that names specific paths must MISS for unknown paths (that is how
            // D2's "asset deleted" is faked); without a fixture every path hits a default.
            if (options.assetBytes) {
                return null;
            }
            return { bytes: new Uint8Array([1, 2, 3, 4]).buffer, mime: "image/png" };
        }),
        uploadAsset: vi.fn(async () => ({ ok: true, path: "assets/x.png" })),
        querySql: vi.fn(async () => []),
        listNotebooks: vi.fn(async () => []),
        openDoc: vi.fn(),
    } as unknown as KernelApi;

    const api = {
        probeCredential: vi.fn(),
        fetchCategories: vi.fn(async () => []),
        fetchTags: vi.fn(async () => []),
        createDraft: vi.fn(async () => ({ draftId: "draft-1" })),
        updateDraft: vi.fn(async () => ({ draftId: "draft-1" })),
        updatePublishedArticle: vi.fn(async () => ({ articleId: "article-9" })),
        getDraft: vi.fn(),
        publishDraft: vi.fn(async () => ({ articleId: "article-1", draftId: "draft-1" })),
        getArticle: vi.fn(),
        uploadImage: options.uploadImage ?? vi.fn(async (bytes: Uint8Array) => `https://cdn.example/${bytes.length}.png`),
        probeEndpoints: vi.fn(async () => []),
        downloadBinary: vi.fn(),
        fetchArticlePage: vi.fn(),
    } as unknown as FakeApi;

    const binding = new BindingService({ kernel, logger: silentLogger });
    const pipeline = new ImagePipeline({
        api: api as unknown as JuejinApi,
        kernel,
        logger: silentLogger,
        uploadEnabled: settings.autoUploadImages,
        intervalMs: 0,
        ...(options.cache ? { cache: options.cache } : {}),
    });
    const store = new SyncStore();

    const lastRunStore = new Map<string, LastRunRecord>();
    const settingsService = {
        load: async () => settings,
        loadLastRun: vi.fn(async (docId: string) => lastRunStore.get(docId) ?? null),
        saveLastRun: vi.fn(async (record: LastRunRecord) => {
            lastRunStore.set(record.docId, record);
        }),
    } as unknown as SettingsService;

    const engine = new SyncEngine({
        kernel,
        api: api as unknown as JuejinApi,
        settings: settingsService,
        binding,
        pipeline,
        store,
        logger: silentLogger,
        translate: t,
    });

    return {
        engine,
        api,
        kernel,
        store,
        lastRunStore,
        cache: options.cache as FakeCache | undefined,
        attrsOf: (docId: string) => ({ ...(attrStore.get(docId) ?? {}) }),
    };
}

describe("§13 ①a · the skip short circuit is conservative", () => {
    it("submits again when the user changed the brief, even though the body is unchanged", async () => {
        const harness = createHarness();
        const first = await harness.engine.sync(DOC_A);
        expect(first.action).toBe("created");

        const second = await harness.engine.sync(DOC_A, { brief: "A different brief." });
        expect(second.action).toBe("updated");
        expect(harness.api.updateDraft).toHaveBeenCalledTimes(1);
    });

    it("does not skip a failed-image run: another submission happens (retry precondition)", async () => {
        const uploadImage = vi.fn(async () => {
            throw new Error("upload quota");
        });
        const harness = createHarness({ uploadImage });
        const first = await harness.engine.sync(DOC_A);
        expect(first.ok).toBe(true);
        expect(first.partial).toBe(true);

        const second = await harness.engine.sync(DOC_A);
        expect(second.action).toBe("updated");
        expect(harness.api.updateDraft).toHaveBeenCalledTimes(1);
    });
});

describe("§13 ①b · persistent image cache", () => {
    it("skips the upload on the second run and reports the reuse", async () => {
        const cache = createCache();
        const harness = createHarness({ cache });
        await harness.engine.sync(DOC_A);
        const uploadsAfterFirst = harness.api.uploadImage.mock.calls.length;

        // Force a real second submission (title override) — the image bytes are identical,
        // so the cache must answer for them and no network upload may happen.
        await harness.engine.sync(DOC_A, { title: "Doc A+" });

        expect(harness.api.uploadImage.mock.calls.length).toBe(uploadsAfterFirst);
        expect(cache.reusedHashes.size).toBe(1);
        expect(cache.putEntries.size).toBe(1);
        const submitted = harness.api.updateDraft.mock.calls[0][1] as { markdown: string };
        expect(submitted.markdown).toContain("https://cdn.example/");
    });
});

describe("§13 ④ · opt-in update of published articles", () => {
    const publishedAttrs = (): Record<string, string> => ({
        [BLOCK_ATTR.DRAFT_ID]: "draft-9",
        [BLOCK_ATTR.ARTICLE_ID]: "article-9",
        [BLOCK_ATTR.STATUS]: "published",
        [BLOCK_ATTR.CONTENT_HASH]: "",
    });

    it("stays blocked by default (FR-10① hard stop survives 0.2.0)", async () => {
        const harness = createHarness({ attrs: { [DOC_A]: publishedAttrs() } });
        const result = await harness.engine.sync(DOC_A);
        expect(result.ok).toBe(false);
        expect(result.error?.i18nKey).toBe("sync.blocked.published");
        expect(harness.api.updatePublishedArticle).not.toHaveBeenCalled();
    });

    it("requires the explicit confirmation flag even when the setting is on", async () => {
        const harness = createHarness({
            attrs: { [DOC_A]: publishedAttrs() },
            settings: { allowUpdatePublished: true },
        });
        const result = await harness.engine.sync(DOC_A);
        expect(result.ok).toBe(false);
        expect(result.error?.i18nKey).toBe("sync.update.confirmRequired");
        expect(harness.api.updatePublishedArticle).not.toHaveBeenCalled();
    });

    it("updates through the article endpoint when setting AND confirmation are present", async () => {
        const harness = createHarness({
            attrs: { [DOC_A]: publishedAttrs() },
            settings: { allowUpdatePublished: true },
        });
        const result = await harness.engine.sync(DOC_A, { confirmedUpdatePublished: true });

        expect(result.ok).toBe(true);
        expect(result.action).toBe("updated");
        expect(result.status).toBe("published");
        expect(harness.api.updatePublishedArticle).toHaveBeenCalledTimes(1);
        expect(harness.api.updatePublishedArticle.mock.calls[0][0]).toBe("article-9");
        expect(harness.api.createDraft).not.toHaveBeenCalled();
        const binding = harness.attrsOf(DOC_A);
        expect(binding[BLOCK_ATTR.ARTICLE_ID]).toBe("article-9");
        expect(binding[BLOCK_ATTR.STATUS]).toBe("published");
    });
});

describe("§13 ⑤ · batch sync", () => {
    it("syncs the selected docs serially and reports a summary with events", async () => {
        const harness = createHarness();
        const events: string[] = [];
        const summary = await harness.engine.syncBatch([DOC_A, DOC_B, DOC_C], (event) => {
            events.push(`${event.phase}:${event.docId}`);
        });

        expect(summary.ok).toBe(3);
        expect(summary.failed).toBe(0);
        expect(harness.api.createDraft).toHaveBeenCalledTimes(3);
        expect(events).toEqual([
            `start:${DOC_A}`, `done:${DOC_A}`,
            `start:${DOC_B}`, `done:${DOC_B}`,
            `start:${DOC_C}`, `done:${DOC_C}`,
        ]);
    });

    it("refuses to run while publish mode is active — every doc blocked, zero calls", async () => {
        const harness = createHarness({ settings: { publishMode: "publish" } });
        const summary = await harness.engine.syncBatch([DOC_A, DOC_B]);
        expect(summary.ok).toBe(0);
        expect(summary.results.every((result) => !result.ok)).toBe(true);
        expect(harness.api.createDraft).not.toHaveBeenCalled();
    });

    it("blocks a single-doc sync racing the batch (batchActive is set before the first await)", async () => {
        const resolveGate: { (): void }[] = [];
        const gatePromise = new Promise<void>((resolve) => {
            resolveGate.push(resolve);
        });
        const uploadImage = vi.fn(async () => {
            await gatePromise;
            return "https://cdn.example/1.png";
        });
        const harness = createHarness({ uploadImage });

        const batchPromise = harness.engine.syncBatch([DOC_A]);
        const racing = await harness.engine.sync(DOC_B);

        expect(racing.ok).toBe(false);
        expect(racing.action).toBe("blocked");
        resolveGate[0]();
        const summary = await batchPromise;
        expect(summary.ok).toBe(1);
    });
});

describe("§13 ⑥ · retry across a restart", () => {
    function retryFixture(): { bytes: Record<string, Uint8Array>; hashes: { a: string; b: string } } {
        const bytes = {
            "assets/aaa.png": new Uint8Array([1, 1, 1]),
            "assets/bbb.png": new Uint8Array([2, 2, 2, 2]),
        };
        return {
            bytes,
            hashes: {
                a: sha256Hex(bytes["assets/aaa.png"]),
                b: sha256Hex(bytes["assets/bbb.png"]),
            },
        };
    }

    it("re-derives the run from the persisted record and re-uploads only the failed image", async () => {
        const fixture = retryFixture();
        // First run (simulating the pre-restart session): image A uploaded, image B failed.
        // `uploadImage(bytes: ArrayBuffer, mime, filename)` — B is the 4-byte picture.
        const uploadImage = vi.fn(async (bytes: ArrayBuffer) => {
            if (bytes.byteLength === 4) {
                throw new Error("upload failed for b");
            }
            return "https://cdn.example/a.png";
        });
        const firstHarness = createHarness({
            contents: { [DOC_A]: RETRY_CONTENT },
            assetBytes: fixture.bytes,
            uploadImage,
        });
        const first = await firstHarness.engine.sync(DOC_A);
        expect(first.partial).toBe(true);
        const record = firstHarness.lastRunStore.get(DOC_A);
        expect(record?.imageFailed).toBe(1);

        // "Restart": a fresh engine (no in-memory lastRun) + an image cache seeded with A's URL.
        const cache = createCache({ [fixture.hashes.a]: "https://cdn.example/a.png" });
        const harness = createHarness({
            contents: { [DOC_A]: RETRY_CONTENT },
            assetBytes: fixture.bytes,
            cache,
        });
        // The binding from the first session is what the restart actually restores.
        await harness.kernel.setBlockAttrs(DOC_A, firstHarness.attrsOf(DOC_A));
        harness.lastRunStore.set(DOC_A, firstHarness.lastRunStore.get(DOC_A) as LastRunRecord);

        const result = await harness.engine.retryFailedImages(DOC_A);

        expect(result.ok).toBe(true);
        expect(result.partial).toBe(false);
        // Only image B went over the network; A resolved from the cache.
        expect(harness.api.uploadImage).toHaveBeenCalledTimes(1);
        expect(new Uint8Array(harness.api.uploadImage.mock.calls[0][0])).toEqual(fixture.bytes["assets/bbb.png"]);
        expect(cache.reusedHashes.has(fixture.hashes.a)).toBe(true);
        expect(harness.api.updateDraft).toHaveBeenCalledTimes(1);
        const submitted = harness.api.updateDraft.mock.calls[0][1] as { markdown: string };
        expect(submitted.markdown).toContain("https://cdn.example/a.png");
        // The record is rewritten with a clean image outcome.
        expect(harness.lastRunStore.get(DOC_A)?.imageFailed).toBe(0);
    });

    it("falls back to a full sync when the record is published or absent", async () => {
        const harness = createHarness({
            attrs: {
                [DOC_A]: {
                    [BLOCK_ATTR.DRAFT_ID]: "draft-9",
                    [BLOCK_ATTR.ARTICLE_ID]: "article-9",
                    [BLOCK_ATTR.STATUS]: "published",
                },
            },
        });
        const result = await harness.engine.retryFailedImages(DOC_A);
        // restoreLastRun refuses published records → fallback sync → FR-10① hard stop.
        expect(result.ok).toBe(false);
        expect(result.error?.i18nKey).toBe("sync.blocked.published");
    });
});
