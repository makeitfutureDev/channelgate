// Who a gateway tool is LISTED for. One declaration per tool, next to its registration:
//
//   server.registerTool("restart_gateway", audience("admin", { description, inputSchema }), handler)
//
// The control server (./gateway-server.js) answers `tools/list` with the tools whose audience the
// caller belongs to, so a member is not offered some thirty tools that would only refuse them.
//
// LISTING IS NOT AUTHORIZATION. A tool that is not listed stays registered: called by name it runs
// the same capability check, control-plane gate and handler as before and is refused there, in the
// handler's own words. Nothing in this file is read by a handler or a gate, and no check may ever
// be replaced by an audience. The same holds for each action of a tool with actions: the listing
// shows a caller only the actions offered to them, and a hidden action called by name is refused
// by its gate entry or handler.
//
// An audience is DERIVED from what the tool's handler and gate entry already enforce, never chosen:
// it is the set of callers the handler does not refuse for who they are. A tool that serves
// everyone and admins for some of its calls (`add_credential` with an organization secret,
// `update_channel_instructions`, `schedules` `create` with `sudo`) is therefore `everyone`. test/gateway-tool-audience.test.ts calls
// every tool as every kind of caller and fails when a tool is hidden from someone it would serve.
//
// This module imports nothing, so every tool module can import it without closing a cycle.

export const TOOL_AUDIENCES = Object.freeze([
  // Never hidden, whoever asks: the harness or the daemon calls the tool by name
  // (`--permission-prompt-tool`, the progress plan), so no audience rule may ever remove it.
  "always",
  // Everyone the conversation admits. Rank, where it matters, is decided per call by the handler.
  "everyone",
  // The conversation's managers (ctx.requireManage: an admin, or a member the channel lets manage).
  "manager",
  // Organization admins (ctx.requireAdmin).
  "admin",
  // The owner of a direct message, in that direct message.
  "dm-owner",
] as const);
export type ToolAudience = (typeof TOOL_AUDIENCES)[number];

/** What the listing knows about the caller. Read live, from the sources the handlers read. */
export interface AudienceFacts {
  admin: boolean;
  manager: boolean;
  dmOwner: boolean;
}
/** A caller nothing could be established about: offered what everyone is offered, nothing more. */
export const NO_STANDING: AudienceFacts = Object.freeze({ admin: false, manager: false, dmOwner: false });

// Kept beside the definition object instead of on it: the object goes to the MCP SDK unchanged, so
// the audience can never ride a `tools/list` answer or collide with a field the SDK adds later.
// A tool with an `action` (./tool-actions.ts) also records each action's own audience.
interface Declared {
  who: ToolAudience;
  actions?: Readonly<Record<string, ToolAudience>>;
}
const declared = new WeakMap<object, Declared>();

function known(who: ToolAudience): ToolAudience {
  if (!TOOL_AUDIENCES.includes(who)) throw new Error(`unknown gateway tool audience "${String(who)}"`);
  return who;
}

/** Declare a tool's audience. Returns the same definition object, for `registerTool`. */
export function audience<T extends object>(who: ToolAudience, definition: T): T {
  declared.set(definition, { who: known(who) });
  return definition;
}

/**
 * The audience of a tool whose actions serve different callers: offered to whoever any action is
 * offered to. "always" and "everyone" win; actions all for admins stay "admin"; admins and
 * managers together are "manager" (an admin is a manager); one owner-only audience alone stays
 * itself; any other mix is "everyone", and the listing then narrows the actions per caller.
 */
export function mostOpenAudience(list: readonly ToolAudience[]): ToolAudience {
  const set = new Set(list.map(known));
  if (!set.size) throw new Error("a gateway tool with actions declares at least one action");
  if (set.has("always")) return "always";
  if (set.has("everyone")) return "everyone";
  if (set.size === 1) return [...set][0];
  if ([...set].every((who) => who === "admin" || who === "manager")) return "manager";
  return "everyone";
}

/** Declare the audience of each action of a tool; the tool's own is the most open of them. */
export function actionAudiences<T extends object>(definition: T, map: Readonly<Record<string, ToolAudience>>): T {
  const actions = Object.freeze(Object.fromEntries(Object.entries(map).map(([action, who]) => [action, known(who)])));
  declared.set(definition, { who: mostOpenAudience(Object.values(actions)), actions });
  return definition;
}

/** The audience a definition was declared with, or undefined when it declared none. */
export function audienceOf(definition: unknown): ToolAudience | undefined {
  return definition && typeof definition === "object" ? declared.get(definition)?.who : undefined;
}

/** Each action's audience, for a tool declared with actionAudiences; undefined for any other tool. */
export function actionAudiencesOf(definition: unknown): Readonly<Record<string, ToolAudience>> | undefined {
  return definition && typeof definition === "object" ? declared.get(definition)?.actions : undefined;
}

/** The actions of a tool offered to a caller with these facts, in declaration order; undefined for a tool without actions. */
export function offeredActions(definition: unknown, facts: AudienceFacts): string[] | undefined {
  const actions = actionAudiencesOf(definition);
  return actions ? Object.keys(actions).filter((action) => offeredTo(actions[action], facts)) : undefined;
}

/** Whether a tool of this audience is listed for a caller with these facts. */
export function offeredTo(who: ToolAudience, facts: AudienceFacts): boolean {
  if (who === "admin") return facts.admin === true;
  if (who === "manager") return facts.manager === true;
  if (who === "dm-owner") return facts.dmOwner === true;
  return who === "always" || who === "everyone";
}

/** One value that changes exactly when a caller's listing would (the warm pool's fingerprint). */
export function audienceStamp(facts: AudienceFacts): string {
  return `${facts.admin ? "a" : ""}${facts.manager ? "m" : ""}${facts.dmOwner ? "d" : ""}`;
}
