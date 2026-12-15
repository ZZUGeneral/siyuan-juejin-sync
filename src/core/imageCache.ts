/**
 * Wiring-layer implementation of {@link PersistentImageCache} over plugin storage (§13 ①b).
 *
 * The pipeline's cache port is synchronous (`get`/`put`/`reused`), so this adapter loads the
 * whole map once at plugin startup (`init`) and thereafter answers from memory:
 *
 *   get    → memory hit, or `undefined` (treated as a miss; the upload path then runs);
 *   put    → recorded in a pending map;
 *   reused → recorded in a pending set (LRU timestamp refresh);
 *   flush  → ONE storage write per `process()` run: pending entries are saved (merged + LRU
 *            trimmed by the settings service), then reuse stamps are refreshed.
 *
 * A storage failure inside `flush` is logged and swallowed — the sync already succeeded, and a
 * dead cache only costs re-uploads, never correctness.
 */
import type { ImageCacheEntry } from "../types";
import type { PersistentImageCache } from "./images";
import type { Logger } from "./logger";
import type { SettingsService } from "./settings";

export class SettingsImageCache implements PersistentImageCache {
    private readonly settings: SettingsService;
    private readonly logger: Logger;
    private entries: Record<string, ImageCacheEntry> = {};
    private pending: Record<string, ImageCacheEntry> = {};
    private reusedHashes = new Set<string>();
    private initialized = false;

    constructor(options: { settings: SettingsService; logger: Logger }) {
        this.settings = options.settings;
        this.logger = options.logger;
    }

    /** Load the persisted map once; safe to call repeatedly. */
    async init(): Promise<void> {
        if (this.initialized) {
            return;
        }
        try {
            this.entries = await this.settings.loadImageCache();
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`image cache load failed (cache disabled for this session): ${message}`);
            this.entries = {};
        }
        this.initialized = true;
    }

    get(hash: string): string | undefined {
        return this.entries[hash]?.url ?? this.pending[hash]?.url;
    }

    put(hash: string, url: string, mime: string): void {
        this.pending[hash] = { url, mime, at: new Date().toISOString() };
    }

    reused(hash: string): void {
        this.reusedHashes.add(hash);
    }

    async flush(): Promise<void> {
        const hasPuts = Object.keys(this.pending).length > 0;
        const reusedList = [...this.reusedHashes];
        try {
            if (hasPuts) {
                await this.settings.saveImageCache(this.pending);
                this.entries = { ...this.entries, ...this.pending };
                this.pending = {};
            }
            if (reusedList.length > 0) {
                await this.settings.loadImageCache(reusedList);
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`image cache flush failed (next sync will re-upload): ${message}`);
        } finally {
            this.reusedHashes.clear();
        }
    }
}
