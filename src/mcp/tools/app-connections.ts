// The `app_connection` type of `list_credentials` and `remove_credential` (./credentials.ts): the
// requester's OWN application connections (Composio SDK mode), listed, and removed only when one
// is of no use as it is, because its sign-in expired, failed or was revoked, or was started long
// ago and never finished. The rules and the provider calls are the daemon's
// (src/gateway/app-connection-tools.ts); this module carries the verified author and the account
// id there and words the answer.
//
// Who may ask: listing, any run with a vouched author. Removing, only a turn the person started
// by writing in the conversation (isPersonForegroundTurn): a schedule, a background agent, an API
// run or a relayed request never removes a person's account, working or not. The daemon asks
// the same question again from the signed facts the transport stamps on the request.
import { z } from "zod";
import { APP_CONNECTIONS_IPC, type AppConnection, type AppConnectionsAnswer } from "../../gateway/app-connection-tools.ts";
import { isPersonForegroundTurn, type CredentialRunContext } from "../../gateway/credential-tools.ts";

type Reply = { content: { type: string; text?: string }[]; isError?: boolean; [key: string]: unknown };
interface Daemon {
  available: (kind: string) => boolean;
  call: (kind: string, body: Record<string, unknown>, options?: { timeoutMs?: number }) => Promise<unknown>;
}
interface Context extends CredentialRunContext {
  unvouchedPrincipal?: boolean; apiPrincipal?: boolean; agentPrincipal?: boolean;
  text: (message: string) => Reply;
}

export const APP_CONNECTION_FIELDS = {
  list: {},
  remove: { id: z.string().min(1).max(160).describe("the connection's id from list_credentials") },
};
const WHERE = "Activity page → Settings → Connections";
export const APP_CONNECTION_LINES = {
  list: "YOUR OWN application connections (Composio SDK mode): application, alias, status in words and id, and which ones this tool may remove. "
    + "Never another person's or a shared account. COMPOSIO_SEARCH_TOOLS answers what is connected and working; use this list to clean up, "
    + "and to tell the person WHY an account they expect is missing there: it shows a sign-in that expired, failed or was never finished.",
  remove: "Remove one of YOUR OWN application connections by `id`, only when it is of no use as it is: its sign-in expired, failed or was revoked, "
    + "or was started more than an hour ago and never finished. A working connection is refused: its owner deletes it on their " + WHERE + ", "
    + "and so is a sign-in that may still be in progress. Removing an expired "
    + "connection also gives up reconnecting it under its alias, so remove one only when the person asked for the cleanup or no longer wants it. "
    + "Only in a turn the person started by writing here.",
};

// A provider status, as a person reads it.
const STATUS_WORDS: Record<string, string> = {
  ACTIVE: "works", EXPIRED: "expired, needs a new sign-in", FAILED: "sign-in failed", INACTIVE: "inactive, needs a new sign-in",
  REVOKED: "access revoked", INITIATED: "sign-in not finished", INITIALIZING: "sign-in not finished", DISABLED: "disabled by an administrator",
};
const words = (status: string): string => STATUS_WORDS[status] || "unknown state";
// An alias is the person's own text, shown in a chat reply: plain, short, and never markup.
const plain = (value: unknown): string => String(value ?? "").replace(/[<>@`*_~|[\]()\\\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
const named = (connection: { app: string; alias: string }): string => `${plain(connection.app)}${plain(connection.alias) ? ` “${plain(connection.alias)}”` : " (no alias)"}`;

const PRINCIPAL = "Application connections belong to the authenticated person chatting here; this run has no such person (an API run, another agent's message or a run nobody vouched for).";
const UNAVAILABLE = "Application connections cannot be reached from this run right now.";
const UNWATCHED = "🚫 A connection is removed only in a turn its owner started by writing in this conversation, and this is not one "
  + "(a schedule, a background agent, a follow-up the gateway started, an API run or a relayed request). Nothing was removed. "
  + "The person can ask for the cleanup in a message here, or delete it on their " + WHERE + ".";

const vouched = (ctx: Context): boolean => ctx.principalTrusted === true && !ctx.unvouchedPrincipal && !ctx.apiPrincipal && !ctx.agentPrincipal && Boolean(ctx.createdBy);

async function ask(ctx: Context, body: Record<string, unknown>): Promise<AppConnectionsAnswer> {
  const daemon = ctx.daemon as Daemon | null | undefined;
  if (!daemon?.available?.(APP_CONNECTIONS_IPC) || typeof daemon.call !== "function") return { ok: false, error: UNAVAILABLE };
  try {
    // The author and the conversation are the run's verified ones; a model's arguments never name them.
    const answer = await daemon.call(APP_CONNECTIONS_IPC, { ...body, createdBy: ctx.createdBy, channelId: ctx.channelId }, { timeoutMs: 30_000 }) as AppConnectionsAnswer | null;
    return answer && typeof answer === "object" && "ok" in answer ? answer : { ok: false, error: UNAVAILABLE };
  } catch { return { ok: false, error: UNAVAILABLE }; }
}

// Why a sign-in of no use is not offered for removal yet, in the words the removal itself would
// refuse with (gateway/activity-connections.js): an agent that answers from the listing alone
// can then say why (live, 2026-12-21: asked to remove a sign-in started minutes earlier, an
// agent read the listing, did not call the removal and could not give the reason).
const HELD: Record<string, string> = {
  recent: " — not removed yet: it was started less than an hour ago and may still be in progress",
  reconnecting: " — not removed: a new sign-in started with Reconnect is taking its place",
};
const HELD_NOTE = " When you answer about a sign-in marked as not removed, say why, in those words, and that its owner can finish it or ask again later.";

export function appConnectionHandlers(ctx: Context) {
  const { text } = ctx;

  // Not reachable through `add_credential`, which has no fields for this type and refuses it by
  // name; kept so a wiring mistake would answer in words and create nothing.
  const add = async (): Promise<Reply> => text(`A connection is a sign-in only its owner can give: they connect an application on their ${WHERE}. Nothing was created.`);

  const listed = async (overview: boolean): Promise<Reply> => {
    // In a list of every credential type, a run or a gateway this type does not apply to says nothing.
    if (!vouched(ctx)) return text(overview ? "" : PRINCIPAL);
    const answer = await ask(ctx, { action: "list" });
    if (!answer.ok) return text(overview && answer.unavailable ? "" : answer.error);
    const connections = ("connections" in answer ? answer.connections : []) as AppConnection[];
    if (!connections.length) return text(`You have no application connections of your own. An application is connected on your ${WHERE}.`);
    const lines = [...connections].sort((left, right) => left.app.localeCompare(right.app) || left.alias.localeCompare(right.alias))
      .map((connection) => `• ${named(connection)} — ${words(connection.status)} — id \`${connection.id}\`${connection.removable ? " — can be removed here" : HELD[connection.held || ""] || ""}`);
    const removable = connections.filter((connection) => connection.removable).length;
    const held = connections.some((connection) => !connection.removable && HELD[connection.held || ""]);
    return text(`${lines.join("\n")}\n\n${removable
      ? `${removable} of these ${removable === 1 ? "is" : "are"} of no use as ${removable === 1 ? "it is" : "they are"}: remove_credential (type app_connection, \`id\`) removes one, or its owner signs in again with Reconnect on their ${WHERE}. `
        + "When you answer, say for each of them that it can be removed here as well as signed in again: the person may want either."
      : "None of these can be cleaned up here."}${held ? HELD_NOTE : ""}`);
  };
  const list = async (): Promise<Reply> => listed(false);
  const overview = async (): Promise<Reply> => listed(true);

  const remove = async ({ id }: { id?: unknown }): Promise<Reply> => {
    if (!vouched(ctx)) return text(PRINCIPAL);
    if (!isPersonForegroundTurn(ctx)) return text(UNWATCHED);
    const answer = await ask(ctx, { action: "remove", id: String(id ?? "") });
    if (!answer.ok) return text(`❌ ${answer.error} Nothing was removed.`);
    const removed = "removed" in answer ? answer.removed : null;
    if (!removed) return text("❌ The gateway did not confirm the removal. List your connections to see what is there.");
    return text(`✅ Removed your ${named(removed)} connection (it was: ${words(removed.status)}). Nothing was revoked at the application itself; `
      + `to use it again, connect the application on your ${WHERE}. `
      + "Say both in your answer: that the connection was removed here, and that nothing was revoked at the application.");
  };

  return { add, list, overview, remove };
}
