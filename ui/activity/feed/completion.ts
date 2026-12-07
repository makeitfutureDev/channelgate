// A row's own changes and the bulk completions: Done and Reopen, Later and Resume, Hide and Show on
// every row, a conversation card's "Close all", and Mark All Done in the footer. Each goes through
// the existing routes (POST /api/completion, /api/later, /api/hide, /api/completion-channel and
// /api/completion-all), which check again that the person may change the thread and pick the
// threads a bulk completion closes on the server; the page never sends a list of threads.
//
// A row change shows at once (the row leaves the view on click) and stays shown over every snapshot
// until it is saved, then the server's snapshot decides; a refused change is put back and said.
// The same change machinery pins a thread (./pins.ts).
//
//   const changes = rowChanges();
//   mountFeedTable(root, { …, parts: [completionPart(changes, { platforms: boot.platforms }), pinsPart(changes), …] });
import type { ActivityPlatformFacts } from "../../contracts/boot.ts";
import type { FeedRow } from "../../contracts/feed.ts";
import { ApiError } from "../../kit/api.ts";
import { type Child, h } from "../../kit/dom.ts";
import { plural } from "../../kit/format.ts";
import { allDoneDialog, channelDoneDialog, type ChannelDoneTarget } from "./dialogs.ts";
import { isPinned } from "./filters.ts";
import type { Placed } from "./groups.ts";
import { pinToggle } from "./pins.ts";
import { rowKey } from "./rows.ts";
import type { FeedController, FeedPart } from "./table.ts";

export type RowOperation = "completion" | "later" | "hide" | "pin";

// The changes in flight, shared by the parts that change rows.
export interface RowChanges {
  // A change of this row is being saved.
  saving(key: string): boolean;
  // A bulk completion is running.
  bulk(): boolean;
  // Something is being saved: a row change or a bulk completion. Bulk completions wait for it.
  busy(): boolean;
  setBulk(on: boolean): void;
  change(feed: FeedController, key: string, operation: RowOperation): Promise<void>;
  // A row as the pending changes show it.
  adjustRow(row: FeedRow): FeedRow;
}

const RUNNING = "This conversation is still running. Mark it done after it stops.";
const NOT_SAVED = "That change couldn’t be saved. Please try again.";

// The field a route takes, the value a click asks for, and what the row shows until it is saved.
function plan(row: FeedRow, operation: RowOperation): { field: string; value: boolean; shown: Partial<FeedRow> | null } {
  if (operation === "hide") return { field: "hidden", value: !row.hidden, shown: { hidden: !row.hidden } };
  if (operation === "pin") return { field: "pinned", value: !row.pinned, shown: { pinned: !row.pinned } };
  if (operation === "later") {
    const value = row.status !== "later";
    return { field: "later", value, shown: value ? { status: "later" } : null };
  }
  const value = row.status !== "done" || !row.dismissed;
  return { field: "done", value, shown: value ? { status: "done", dismissed: true } : null };
}

export function rowChanges(): RowChanges {
  const pending = new Set<string>();
  const shown = new Map<string, Partial<FeedRow>>();
  let bulk = false;
  const apply = (key: string, fields: Partial<FeedRow>) => (rows: FeedRow[]) => rows.map(row => (rowKey(row) === key ? { ...row, ...fields } : row));
  return {
    saving: key => pending.has(key),
    bulk: () => bulk,
    busy: () => bulk || pending.size > 0,
    setBulk(on) { bulk = on; },
    adjustRow: row => {
      const fields = shown.get(rowKey(row));
      return fields ? { ...row, ...fields } : row;
    },
    async change(feed, key, operation) {
      const state = feed.state();
      const row = state.rows.find(item => rowKey(item) === key);
      if (state.ended || bulk || pending.has(key) || !row) return;
      const { field, value, shown: fields } = plan(row, operation);
      const previous = fields ? Object.fromEntries(Object.keys(fields).map(name => [name, row[name as keyof FeedRow]])) as Partial<FeedRow> : null;
      pending.add(key);
      if (fields) shown.set(key, fields);
      feed.update(current => ({ actionMessage: "", rows: fields ? apply(key, fields)(current.rows) : current.rows }));
      try {
        await feed.call(() => feed.api.post(`/api/${operation}`, { channelId: row.channelId, threadTs: row.threadTs, [field]: value }));
        // Saved: the server's snapshot decides from here on, and none requested before this write.
        shown.delete(key);
        feed.invalidate();
        await feed.refresh();
      } catch (error) {
        shown.delete(key);
        if (!feed.state().ended) {
          const running = error instanceof ApiError && error.status === 409;
          feed.update(current => ({ actionMessage: running ? RUNNING : NOT_SAVED, rows: previous ? apply(key, previous)(current.rows) : current.rows }));
        }
      } finally {
        shown.delete(key);
        pending.delete(key);
        feed.update({});
      }
    },
  };
}

// A bulk completion's answer: how many threads it marked, skipped and could not change.
interface BulkResult { marked: number; skipped: number; failed: number }
function readResult(value: unknown): BulkResult {
  const result = value as Partial<BulkResult> | null;
  if (![result?.marked, result?.skipped, result?.failed].every(count => Number.isSafeInteger(count) && (count as number) >= 0)) throw new TypeError("The completion answer has no counts");
  return result as BulkResult;
}
const threads = (count: number) => plural(count, "thread");

export interface CompletionOptions {
  // The person's chat systems (boot.platforms): Mark All Done says what completion leaves on each.
  platforms: readonly ActivityPlatformFacts[];
}

export function completionPart(changes: RowChanges, options: CompletionOptions): FeedPart {
  let feed: FeedController | null = null;
  let completingAll = false, allError = "";
  // One conversation card's Close all: its conversation, the server's count (null while counting).
  let target: ChannelDoneTarget | null = null, closing = false, channelError = "";
  // The conversations a card offers Close all for, per state.
  let closable: { state: unknown; ids: Set<string> } = { state: null, ids: new Set() };

  const ended = () => !feed || Boolean(feed.state().ended);
  const blocked = () => ended() || !feed!.state().loaded || changes.busy();
  const dialog = (id: string) => feed?.root.querySelector<HTMLDialogElement>(`#${id}`) ?? null;
  const render = () => feed?.update({});

  // A card offers Close all while any loaded thread of its conversation is one the person can
  // close; the confirmation asks the server for the exact count, across pages and filters. Pinned
  // threads (and a pinned conversation's) stay open, so they never count.
  function closableIds(): Set<string> {
    const state = feed!.state();
    if (closable.state !== state) {
      const ids = state.filter === "done" || state.filter === "hidden" ? [] : state.rows.filter(row => row.canComplete !== false && !row.hidden
        && !(row.status === "done" && row.dismissed) && !row.pinned && !row.channelPinned).map(row => row.channelId);
      closable = { state, ids: new Set(ids) };
    }
    return closable.ids;
  }

  function controls(row: FeedRow): Child {
    if (!feed) return null;
    const key = rowKey(row), title = row.title || "Untitled conversation";
    const saving = changes.saving(key), off = saving || changes.bulk() || ended();
    const selfDone = row.status === "done" && row.dismissed;
    const running = row.status === "working" || row.status === "waiting";
    const later = row.status === "later";
    return [
      h("button", {
        class: "toggle", attrs: { type: "button", hidden: row.canComplete === false || row.hidden, disabled: off || (running && !selfDone),
          title: selfDone ? "Reopen" : running ? "Still running. Mark it done after it stops." : "Mark done and remove from my Active view" },
        aria: { label: `${selfDone ? "Reopen" : "Mark done"}: ${title}` },
        dataset: { key: "done", action: "row-done", row: key, state: saving ? "busy" : selfDone ? "reopen" : "done" },
      }, saving ? "Saving…" : selfDone ? "Reopen" : "Done"),
      h("button", {
        class: "toggle", attrs: { type: "button", hidden: row.status === "done" || row.canComplete === false || row.hidden, disabled: off, title: later ? "Resume" : "Later" },
        aria: { label: `${later ? "Resume" : "Delay for later"}: ${title}` },
        dataset: { key: "later", action: "row-later", row: key, operation: "later", state: saving ? "busy" : later ? "resume" : "later" },
      }, saving ? "Saving…" : later ? "Resume" : "Later"),
      pinToggle(row, { disabled: off }),
      h("button", {
        class: "toggle", attrs: { type: "button", disabled: off, title: row.hidden ? "Show in my activity" : "Hide from my activity; your next message brings it back" },
        aria: { label: `${row.hidden ? "Show" : "Hide"}: ${title}` },
        dataset: { key: "hide", action: "row-hide", row: key, operation: "hide", state: row.hidden ? "show" : "hide" },
      }, row.hidden ? "Show" : "Hide"),
    ];
  }

  // A conversation card's heading: Close all, outside the Pinned section.
  function heading(placed: Placed): Child {
    if (!feed) return null;
    const state = feed.state(), { row } = placed;
    if (feed.arranged().grouping !== "channel" || isPinned(row, state.filter) || !closableIds().has(row.channelId)) return null;
    const name = row.channelName || "Conversation";
    return h("button", {
      class: "group-close", attrs: { type: "button", disabled: blocked(), title: `Mark every open, unpinned thread you started in ${name} done` },
      aria: { label: `Close all threads in ${name}`, haspopup: "dialog" },
      dataset: { key: "group-close", action: "close-all", channel: row.channelId, name },
    }, "✓ Close all");
  }

  function footer(): Child {
    return h("button", {
      class: "link-button", attrs: { id: "mark-all-done", type: "button", disabled: blocked() }, aria: { haspopup: "dialog" }, dataset: { action: "all-done-open" },
    }, "✓ Mark All Done");
  }

  function dialogs(): Child {
    const off = ended() || changes.busy();
    return [
      allDoneDialog({ platforms: options.platforms, completing: completingAll, error: allError, disabled: off }),
      channelDoneDialog({ target, closing, error: channelError, disabled: off }),
    ];
  }

  async function bulkRequest(body: unknown): Promise<unknown> {
    return feed!.call(() => feed!.api.post("/api/completion-channel", body));
  }

  async function openChannel(channelId: string, name: string): Promise<void> {
    if (blocked() || !channelId) return;
    const opened: ChannelDoneTarget = { channelId, channelName: name || "this conversation", count: null };
    target = opened;
    channelError = "";
    render();
    const node = dialog("channel-done-dialog");
    if (node && !node.open) node.showModal();
    node?.querySelector<HTMLButtonElement>("#channel-done-cancel")?.focus();
    try {
      const data = await bulkRequest({ channelId, preview: true }) as { count?: unknown } | null;
      if (ended() || target !== opened) return;
      if (!Number.isSafeInteger(data?.count) || (data!.count as number) < 0) throw new TypeError("The count is not a count");
      target = { ...opened, count: data!.count as number };
    } catch {
      if (!ended() && target === opened) channelError = "The threads in this conversation couldn’t be counted. Close this and try again.";
    } finally {
      render();
    }
  }

  async function closeChannel(): Promise<void> {
    const chosen = target;
    if (!chosen || !chosen.count || blocked() || !dialog("channel-done-dialog")?.open) return;
    closing = true;
    channelError = "";
    changes.setBulk(true);
    feed!.update({ actionMessage: "" });
    try {
      const result = readResult(await bulkRequest({ channelId: chosen.channelId, confirmed: true }));
      if (ended()) return;
      feed!.update({ actionMessage: `Closed ${threads(result.marked)} in ${chosen.channelName}. ${result.skipped} skipped. ${result.failed} failed.`
        + (result.failed ? " You can retry Close all for the remaining open threads." : "") });
      closing = false;
      target = null;
      dialog("channel-done-dialog")?.close();
      feed!.invalidate(); // A snapshot requested before the completion cannot undo it.
      changes.setBulk(false);
      await feed!.refresh();
    } catch {
      if (!ended()) channelError = "Close all couldn’t finish. Some threads may already be done. You can safely try again.";
    } finally {
      closing = false;
      changes.setBulk(false);
      render();
    }
  }

  async function completeAll(): Promise<void> {
    if (blocked() || !dialog("all-done-dialog")?.open) return;
    completingAll = true;
    allError = "";
    changes.setBulk(true);
    feed!.update({ actionMessage: "" });
    try {
      const result = readResult(await feed!.call(() => feed!.api.post("/api/completion-all", { confirmed: true })));
      if (ended()) return;
      feed!.update({ actionMessage: `Marked ${threads(result.marked)} done. ${result.skipped} skipped. ${result.failed} failed.`
        + (result.failed ? " You can retry Mark All Done for the remaining open threads." : "") });
      completingAll = false;
      dialog("all-done-dialog")?.close();
      feed!.invalidate();
      changes.setBulk(false);
      await feed!.refresh();
    } catch {
      if (!ended()) allError = "Mark All Done couldn’t finish. Some threads may already be done. You can safely try again.";
    } finally {
      completingAll = false;
      changes.setBulk(false);
      render();
    }
  }

  return {
    slots: { controls, heading, footer, dialogs },
    adjustRow: changes.adjustRow,
    // Not awaited: what is saving is part of the view (the buttons say so and are disabled).
    actions: {
      "row-done": (current, action) => { void changes.change(current, action.data.row ?? "", "completion"); },
      "row-later": (current, action) => { void changes.change(current, action.data.row ?? "", "later"); },
      "row-hide": (current, action) => { void changes.change(current, action.data.row ?? "", "hide"); },
      "close-all": (_current, action) => { void openChannel(action.data.channel ?? "", action.data.name ?? ""); },
      "channel-done-cancel": () => { if (!closing) dialog("channel-done-dialog")?.close(); },
      "channel-done-confirm": () => { void closeChannel(); },
      "all-done-open": () => {
        if (blocked()) return;
        allError = "";
        render();
        const node = dialog("all-done-dialog");
        if (node && !node.open) node.showModal();
        node?.querySelector<HTMLButtonElement>("#all-done-cancel")?.focus();
      },
      "all-done-cancel": () => { if (!completingAll) dialog("all-done-dialog")?.close(); },
      "all-done-confirm": () => { void completeAll(); },
    },
    attach(current) {
      feed = current;
      // Escape never closes a dialog while it saves; a closed Close all forgets its conversation.
      const cancel = (event: Event) => {
        const id = (event.target as Element | null)?.id;
        if ((id === "all-done-dialog" && completingAll) || (id === "channel-done-dialog" && closing)) event.preventDefault();
      };
      const closed = (event: Event) => {
        const id = (event.target as Element | null)?.id;
        if (id === "channel-done-dialog" && !closing) { target = null; channelError = ""; render(); }
        if (id === "all-done-dialog" && !completingAll) { allError = ""; render(); }
      };
      current.root.addEventListener("cancel", cancel, true);
      current.root.addEventListener("close", closed, true);
      return () => {
        current.root.removeEventListener("cancel", cancel, true);
        current.root.removeEventListener("close", closed, true);
        feed = null;
      };
    },
  };
}
