// The confirmations of the feed's bulk completions (./completion.ts owns their state): Mark All Done,
// across every conversation, and a conversation card's Close all, which names the number the
// server counted. What completion leaves behind on each chat system comes from the person's
// declared facts (`completionMark`): chat systems that mark it with a reaction put ✅ on the main
// message, the others keep it in Activity; each list is named by its labels and left out when empty.
import type { ActivityPlatformFacts } from "../../contracts/boot.ts";
import { h } from "../../kit/dom.ts";
import { joinList, plural } from "../../kit/format.ts";

// What completing a thread leaves on the person's chat systems: "<A> threads get ✅ on their main
// messages; <B> completion is saved in Activity.", either half alone, or "" without chat systems.
export function completionMarkCopy(platforms: readonly ActivityPlatformFacts[]): string {
  const facts = Array.isArray(platforms) ? platforms : [];
  // Only a reaction mark puts ✅ on a message; any other (or no) mark keeps completion in Activity.
  const labels = (reaction: boolean) => joinList(facts.filter(platform => (platform?.completionMark === "reaction") === reaction).map(platform => String(platform?.label ?? "").trim()));
  const marked = labels(true), saved = labels(false);
  const parts = [marked && `${marked} threads get ✅ on their main messages`, saved && `${saved} completion is saved in Activity`].filter(Boolean);
  return parts.length ? `${parts.join("; ")}.` : "";
}

export interface AllDoneDialogProps {
  platforms: readonly ActivityPlatformFacts[];
  completing: boolean;
  error: string;
  // Confirming is not possible right now (the session ended, or something else is saving).
  disabled: boolean;
}

// Actions: `all-done-cancel`, `all-done-confirm`.
export function allDoneDialog({ platforms, completing, error, disabled }: AllDoneDialogProps): HTMLElement {
  const description = ["This marks tracked agent threads you started done and removes them from your Active view across all channels, including threads outside the current filter, search, or page.",
    "Hidden threads and conversations started by someone else stay unchanged.", completionMarkCopy(platforms), "Running work continues."].filter(Boolean).join(" ");
  return h("dialog", { class: "order-dialog bulk-dialog", attrs: { id: "all-done-dialog" }, aria: { labelledby: "all-done-title", describedby: "all-done-description", busy: completing } },
    h("h2", { attrs: { id: "all-done-title" } }, "Mark all threads you started done?"),
    h("p", { attrs: { id: "all-done-description" } }, description),
    h("p", { class: "order-error", attrs: { id: "all-done-error", role: "alert" } }, error),
    h("div", { class: "order-footer" },
      h("button", { attrs: { id: "all-done-cancel", type: "button", disabled: completing }, dataset: { action: "all-done-cancel" } }, "Cancel"),
      h("button", { class: "order-save", attrs: { id: "all-done-confirm", type: "button", disabled }, dataset: { action: "all-done-confirm" } },
        completing ? "Marking all done…" : "Mark All Done")));
}

// The conversation a Close all is about; `count` is null while the server counts.
export interface ChannelDoneTarget { channelId: string; channelName: string; count: number | null }

export interface ChannelDoneDialogProps {
  target: ChannelDoneTarget | null;
  closing: boolean;
  error: string;
  disabled: boolean;
}

const threads = (count: number) => plural(count, "thread");

// Actions: `channel-done-cancel`, `channel-done-confirm`.
export function channelDoneDialog({ target, closing, error, disabled }: ChannelDoneDialogProps): HTMLElement {
  const name = target?.channelName ?? "", count = target?.count ?? null, counted = count !== null;
  const title = !target ? "" : !counted ? `Close all threads in ${name}?` : count ? `Close ${threads(count)} in ${name}?` : `Nothing to close in ${name}`;
  const description = !target ? "" : !counted ? "Counting the open threads you started in this conversation…"
    : count ? `This will close ${threads(count)} you started in ${name}: each is marked done and leaves your Active view, including threads outside the current filter, search, or page. Pinned and hidden threads and conversations started by someone else stay unchanged. Running work continues.`
    : `You have no open, unpinned threads you started in ${name}.`;
  return h("dialog", { class: "order-dialog bulk-dialog", attrs: { id: "channel-done-dialog" },
    aria: { labelledby: "channel-done-title", describedby: "channel-done-description", busy: closing || (Boolean(target) && !counted) } },
    h("h2", { attrs: { id: "channel-done-title" } }, title),
    h("p", { attrs: { id: "channel-done-description" } }, description),
    h("p", { class: "order-error", attrs: { id: "channel-done-error", role: "alert" } }, error),
    h("div", { class: "order-footer" },
      h("button", { attrs: { id: "channel-done-cancel", type: "button", disabled: closing }, dataset: { action: "channel-done-cancel" } }, "Cancel"),
      h("button", { class: "order-save", attrs: { id: "channel-done-confirm", type: "button", hidden: counted && !count, disabled: disabled || !counted || !count },
        dataset: { action: "channel-done-confirm" } }, closing ? "Closing…" : counted && count ? `Close ${threads(count)}` : "Close all")));
}
