/**
 * Batch sync dialog (§13 ⑤) — notebook-scoped, draft-only.
 *
 * One dialog, three rows of behaviour:
 *   1. pick a notebook → the document list comes from one SQL query over its doc blocks;
 *   2. check documents → `start` runs {@link SyncEngine.syncBatch}, serially, and every row
 *      reports its own state as the engine walks the list;
 *   3. read the summary → counts per outcome, so a partial batch is honest at a glance.
 *
 * Hard limits (by design, see the engine): draft mode only — a publish-mode batch is refused
 * here *and* in the engine, because N publishes behind one click is exactly what FR-13 exists
 * to prevent. Per-document overrides do not exist in batch: category/tags fall back to
 * mapping/binding/defaults, and a document that cannot resolve them fails alone in the summary.
 */
import { Dialog } from "siyuan";
import type { KernelApi, NotebookInfo, SyncResult } from "../types";
import { toSyncError } from "../core/errors";
import { textOf } from "../core/i18n";
import type { Logger } from "../core/logger";
import type { SettingsService } from "../core/settings";
import type { SyncEngine } from "../core/syncEngine";
import {
    badge,
    button,
    clear,
    el,
    ghostButton,
    hint,
    row,
    selectField,
    type BadgeTone,
} from "./components";

/** Row-level state, derived from the engine's per-document events. */
type RowState = "pending" | "running" | "ok" | "partial" | "failed" | "skipped" | "blocked";

const ROW_LABEL: Record<RowState, { key: string; tone: BadgeTone }> = {
    pending: { key: "batch.state.pending", tone: "muted" },
    running: { key: "batch.state.running", tone: "info" },
    ok: { key: "batch.state.ok", tone: "ok" },
    partial: { key: "batch.state.partial", tone: "warn" },
    failed: { key: "batch.state.failed", tone: "error" },
    skipped: { key: "batch.state.skipped", tone: "muted" },
    blocked: { key: "batch.state.blocked", tone: "error" },
};

interface DocRow {
    docId: string;
    title: string;
    root: HTMLElement;
    state: HTMLElement;
}

export interface BatchDialogDeps {
    i18n: Record<string, string>;
    engine: SyncEngine;
    kernel: KernelApi;
    settings: SettingsService;
    logger: Logger;
}

export class BatchDialog {
    private readonly deps: BatchDialogDeps;
    private dialog: Dialog | null = null;

    constructor(deps: BatchDialogDeps) {
        this.deps = deps;
    }

    private t(key: string, params?: Record<string, string | number>): string {
        return textOf(this.deps.i18n, key, params);
    }

    /** Destroy any open dialog on plugin unload so no detached DOM survives. */
    dispose(): void {
        this.dialog?.destroy();
        this.dialog = null;
    }

    async open(): Promise<void> {
        const settings = await this.deps.settings.load();

        this.dialog?.destroy();
        const dialog = new Dialog({
            title: this.t("batch.dialog.title"),
            content: '<div class="jjs-root jjs-batchdialog"></div>',
            width: "min(640px, 94vw)",
        });
        this.dialog = dialog;
        const root = dialog.element.querySelector(".jjs-batchdialog");
        if (!(root instanceof HTMLElement)) {
            return;
        }

        const status = hint("", "jjs-hint");
        status.hidden = true;
        const listHost = el("div", { class: "jjs-batchdialog__body" });
        const foot = el("div", { class: "jjs-syncdialog__foot" });
        root.append(status, listHost, foot);

        if (settings.publishMode === "publish") {
            // Refused up front with the reason spelled out; the engine guard stays as backstop.
            this.note(status, "batch.publishModeBlocked", "warn");
            this.renderClose(foot);
            return;
        }

        let notebooks: NotebookInfo[] = [];
        try {
            notebooks = await this.deps.kernel.listNotebooks();
        } catch (error) {
            const issue = toSyncError(error);
            this.deps.logger.warn(`batch: listNotebooks failed: ${issue.message}`);
            this.note(status, "batch.loadFailed", "error", { msg: issue.message.slice(0, 120) });
            this.renderClose(foot);
            return;
        }
        if (notebooks.length === 0) {
            this.note(status, "batch.empty", "warn");
            this.renderClose(foot);
            return;
        }

        const count = el("span", { class: "jjs-details__aside" });
        const select = selectField(
            notebooks.map((item) => ({ value: item.id, label: item.name })),
            notebooks[0].id,
            (value) => {
                void loadDocs(value);
            },
        );

        const selectAll = ghostButton(this.t("batch.selectAll"), () => setChecked(true));
        const selectNone = ghostButton(this.t("batch.selectNone"), () => setChecked(false));

        const head = el("div", { class: "jjs-batchdialog__head" }, [
            el("div", { class: "jjs-field" }, [el("div", { class: "jjs-field__label", text: this.t("batch.notebook") }), select]),
            row([count, selectAll, selectNone], "jjs-row jjs-row--end"),
        ]);
        root.prepend(head);

        let rows: DocRow[] = [];

        const renderState = (state: RowState, node: HTMLElement): void => {
            const item = ROW_LABEL[state];
            clear(node);
            node.append(badge(this.t(item.key), item.tone));
        };

        const setChecked = (value: boolean): void => {
            rows.forEach((item) => {
                const input = item.root.querySelector<HTMLInputElement>("input[type=checkbox]");
                if (input && input.disabled) {
                    return;
                }
                if (input) {
                    input.checked = value;
                }
            });
            refreshCount();
        };

        const refreshCount = (): void => {
            if (running || finished) {
                return;
            }
            const selected = rows.filter((item) => item.root.querySelector<HTMLInputElement>("input[type=checkbox]")?.checked).length;
            count.textContent = this.t("batch.count", { n: rows.length, m: selected });
            const gate = foot.querySelector<HTMLElement>(".jjs-gate");
            if (gate) {
                gate.hidden = true;
            }
            start.disabled = selected === 0;
            start.textContent = selected === 0 ? this.t("batch.start", { m: 0 }) : this.t("batch.start", { m: selected });
        };

        let running = false;
        let finished = false;
        const start = button(this.t("batch.start", { m: 0 }), () => {
            void run();
        }, { kind: "primary" });
        const close = button(this.t("sync.dialog.cancel"), () => {
            this.dispose();
        });

        const run = async (): Promise<void> => {
            const selected = rows
                .filter((item) => item.root.querySelector<HTMLInputElement>("input[type=checkbox]")?.checked)
                .map((item) => item.docId);
            if (selected.length === 0) {
                this.note(status, "batch.noSelection", "warn");
                status.hidden = false;
                return;
            }
            running = true;
            select.disabled = true;
            selectAll.disabled = true;
            selectNone.disabled = true;
            start.disabled = true;
            rows.forEach((item) => {
                const input = item.root.querySelector<HTMLInputElement>("input[type=checkbox]");
                if (input) {
                    input.disabled = true;
                }
                if (selected.includes(item.docId)) {
                    renderState("running", item.state);
                }
            });

            const summary = await this.deps.engine.syncBatch(selected, (event) => {
                const target = rows.find((item) => item.docId === event.docId);
                if (!target) {
                    return;
                }
                if (event.phase === "start") {
                    renderState("running", target.state);
                    return;
                }
                renderState(this.stateOf(event.result), target.state);
            });

            running = false;
            finished = true;
            status.className = "jjs-hint jjs-hint--inset";
            status.textContent = this.t("batch.summary", {
                ok: summary.ok,
                partial: summary.partial,
                failed: summary.failed,
                skipped: summary.skipped,
                sec: Math.max(1, Math.round(summary.elapsedMs / 1000)),
            });
            status.hidden = false;
            // The start button stays disabled: one batch per dialog, the close button exits.
            close.textContent = this.t("common.close");
        };

        const loadDocs = async (notebookId: string): Promise<void> => {
            this.note(status, "batch.loading", "");
            status.hidden = false;
            clear(listHost);
            rows = [];
            refreshCount();
            try {
                const docs = await this.deps.kernel.querySql<{ id?: string; content?: string }>(listDocsStmt(notebookId));
                rows = docs
                    .filter((item) => typeof item.id === "string" && item.id.length > 0)
                    .map((item) => {
                        const input = el("input", { class: "jjs-check", attrs: { type: "checkbox" } });
                        input.checked = true;
                        input.addEventListener("change", () => refreshCount());
                        const state = el("span", { class: "jjs-batchdialog__state" });
                        renderState("pending", state);
                        const title = String(item.content ?? item.id ?? "");
                        const root = el("div", { class: "jjs-batchdialog__row", title }, [
                            input,
                            el("span", { class: "jjs-batchdialog__title", text: title || item.id }),
                            state,
                        ]);
                        listHost.append(root);
                        return { docId: item.id as string, title, root, state };
                    });
                if (rows.length === 0) {
                    this.note(status, "batch.empty", "warn");
                    status.hidden = false;
                } else {
                    status.hidden = true;
                }
            } catch (error) {
                const issue = toSyncError(error);
                this.deps.logger.warn(`batch: doc list failed: ${issue.message}`);
                this.note(status, "batch.loadFailed", "error", { msg: issue.message.slice(0, 120) });
                status.hidden = false;
            }
            refreshCount();
        };

        foot.append(row([close, start], "jjs-row jjs-row--end"));
        void loadDocs(notebooks[0].id);
    }

    private renderClose(foot: HTMLElement): void {
        foot.append(
            row(
                [button(this.t("common.close"), () => this.dispose(), { kind: "primary" })],
                "jjs-row jjs-row--end",
            ),
        );
    }

    /** Map a finished per-document result onto a row state. */
    private stateOf(result: SyncResult | undefined): RowState {
        if (!result) {
            return "failed";
        }
        if (!result.ok) {
            return "failed";
        }
        if (result.partial) {
            return "partial";
        }
        if (result.action === "skipped") {
            return "skipped";
        }
        if (result.action === "blocked") {
            return "blocked";
        }
        return "ok";
    }

    private note(node: HTMLElement, key: string, kind: "warn" | "error" | "", params?: Record<string, string | number>): void {
        node.className = kind ? `jjs-hint jjs-hint--${kind}` : "jjs-hint";
        node.textContent = this.t(key, params);
    }
}

/**
 * SQL for a notebook's document blocks. Notebook ids are kernel-generated
 * (`20221103...-abcdefg`); anything that could break out of the literal is rejected outright.
 */
function listDocsStmt(notebookId: string): string {
    if (!/^[0-9a-zA-Z-]+$/.test(notebookId)) {
        throw new Error(`invalid notebook id: ${notebookId}`);
    }
    return `SELECT id, content FROM blocks WHERE type = 'd' AND box = '${notebookId}' ORDER BY created DESC`;
}
