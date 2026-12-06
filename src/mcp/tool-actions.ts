// One gateway tool for a family of operations, chosen by its `action` argument.
//
//   actionTool(server, ctx, {
//     name: "channel_folders",
//     header: "This conversation's work folder and additional folders.",
//     actions: {
//       show: { audience: "everyone", fields: {}, line: "the work folder and the additional folders", handler },
//       add: { audience: "admin", fields: { path: z.string(), mode: z.enum(["ro", "rw"]).optional() }, line: "mount a host folder", handler },
//     },
//     replaces: ["list_channel_folders", "add_channel_folder"],
//   });
//
// It registers ONE tool through server.registerTool, so the gateway server's capability
// chokepoint and control-plane gate wrap it exactly like any other tool; the gate decides per
// action (gateByAction in ./gateway-server.js).
//
// The input schema is ONE flat object: `action` plus every action's fields, each optional. A
// top-level union would not do: an OpenAI/Codex function schema must be an object at the top. The
// chosen action's own fields are then checked strictly, and a field that belongs to another action
// (or a missing one) is answered in words: by the gateway server's chokepoint BEFORE the
// control-plane gate (checkActionArgs), so a call that could never apply posts no approval card
// and saves nothing but the action's own fields, and again by the handler, which a saved card's
// executor reaches directly.
//
// The description is the header, one line per action and, when the tool replaces older names, a
// `Replaces: …` line (./tool-names.ts). The listing (./gateway-server.js) shows a caller only the
// actions offered to them: it narrows the `action` enum and these lines per caller, and drops the
// tool when no action is offered. An action may also narrow single values of one of its enum fields
// (`values`: an organization `scope` for admins), which the listing drops from that field's enum for
// anyone else. Listing never authorizes: a hidden action (or value) called by name still
// reaches the gate and the handler, which refuse it in words.
//
// Name the tool with a string literal (`name: "…"`): the source scans of the allow-list and the
// audience tests find a tool by that literal.
import { z } from "zod";
import { TOOL_AUDIENCES, actionAudiences, offeredTo, type AudienceFacts, type ToolAudience } from "./tool-audience.ts";
import { replacesLine } from "./tool-names.ts";

type ToolResult = { content: { type: string; text?: string }[]; isError?: boolean; [key: string]: unknown };
type ActionHandler = (args: Record<string, unknown>, extra: unknown) => ToolResult | Promise<ToolResult>;

export interface ToolActionSpec {
  /** Who the action is listed for (./tool-audience.ts); derived from what its gate and handler enforce. */
  audience: ToolAudience;
  /** The action's own arguments, as a zod raw shape. Optional ones stay optional; required ones are checked per call. */
  fields?: z.ZodRawShape;
  /** One line for the description: what the action does. */
  line: string;
  handler: ActionHandler;
  /**
   * Values of one of the action's enum fields that are offered to fewer callers than the action
   * itself, e.g. `{ scope: { organization: "admin" } }`. The listing drops such a value from the
   * field's enum for a caller no offered action offers it to. Like any audience this is never the
   * authorization: a call with the value still reaches the gate and the handler, which decide.
   */
  values?: Record<string, Record<string, ToolAudience>>;
}

export interface ActionToolSpec {
  name: string;
  /** The description's first part: what the tool is about. */
  header: string;
  actions: Record<string, ToolActionSpec>;
  /** Older tool names this tool answers for (their aliases live in ./tool-names.ts). */
  replaces?: string[];
}

interface ServerLike {
  registerTool: (name: string, definition: object, handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult>) => unknown;
}

const ACTION_NAME = /^[a-z][a-z0-9_]*$/;

interface Described { header: string; lines: Readonly<Record<string, string>>; replaces: string }
// Beside the definition object, like the audience: the SDK receives the definition unchanged.
const described = new WeakMap<object, Described>();
type ArgsCheck = { ok: true; args: Record<string, unknown> } | { ok: false; result: ToolResult };
const checks = new WeakMap<object, (args: Record<string, unknown>) => ArgsCheck>();
// Per action: its field names and the narrower audiences of some of their values.
type ValueAudiences = Readonly<Record<string, { fields: readonly string[]; values: Readonly<Record<string, Readonly<Record<string, ToolAudience>>>> }>>;
const valueAudiences = new WeakMap<object, ValueAudiences>();

/**
 * The enum values of an action tool's fields a caller with these facts is not offered, given the
 * actions they are offered: field → values to drop from its enum. A value is kept while any offered
 * action that takes the field offers it (an action offers a value unless it narrows that value's
 * audience). Empty for a tool that narrows no value, or for a definition actionTool did not build.
 */
export function hiddenFieldValues(definition: unknown, offered: readonly string[], facts: AudienceFacts): Record<string, string[]> {
  const declared = definition && typeof definition === "object" ? valueAudiences.get(definition) : undefined;
  if (!declared) return {};
  const narrowed = new Map<string, Set<string>>();
  for (const { values } of Object.values(declared)) {
    for (const [field, byValue] of Object.entries(values)) {
      for (const value of Object.keys(byValue)) narrowed.set(field, (narrowed.get(field) || new Set<string>()).add(value));
    }
  }
  const hidden: Record<string, string[]> = {};
  for (const [field, values] of narrowed) {
    const gone = [...values].filter((value) => !offered.some((action) => {
      const spec = declared[action];
      if (!spec?.fields.includes(field)) return false;
      const who = spec.values[field]?.[value];
      return who === undefined || offeredTo(who, facts);
    }));
    if (gone.length) hidden[field] = gone;
  }
  return hidden;
}

/**
 * The arguments of a call to an action tool, checked against the chosen action's own fields: the
 * call as the action takes it (`action` plus its parsed fields, nothing else), or the refusal in
 * words. Undefined for a definition actionTool did not build.
 */
export function checkActionArgs(definition: unknown, args: Record<string, unknown> | undefined): ArgsCheck | undefined {
  const check = definition && typeof definition === "object" ? checks.get(definition) : undefined;
  return check ? check(args || {}) : undefined;
}

function renderDescription({ header, lines, replaces }: Described, actions: readonly string[]): string {
  return [header.trim(), "Actions:", ...actions.map((action) => `- \`${action}\`: ${lines[action]}`), ...(replaces ? [replaces] : [])].join("\n");
}

/**
 * The description an action tool's definition carries, for the given actions only (all of them
 * when omitted). Undefined for a definition actionTool did not build.
 */
export function actionToolDescription(definition: unknown, actions?: readonly string[]): string | undefined {
  const parts = definition && typeof definition === "object" ? described.get(definition) : undefined;
  if (!parts) return undefined;
  return renderDescription(parts, actions ?? Object.keys(parts.lines));
}

// The flat schema holds one entry per field name. Two actions that share a name with different
// schemas get a union, so the protocol's own validation accepts either and the per-action check
// below decides. Every flat field is optional, so one action's `X` and another's `X.optional()`
// are the same field there (no union of a schema with itself; the first one declared is listed).
function flatShape(actions: Record<string, ToolActionSpec>): z.ZodRawShape {
  const byField = new Map<string, { same: z.ZodType; schema: z.ZodType }[]>();
  for (const spec of Object.values(actions)) {
    for (const [field, declared] of Object.entries(spec.fields || {})) {
      const schema = declared as z.ZodType;
      const same = (schema instanceof z.ZodOptional ? schema.unwrap() : schema) as z.ZodType;
      const seen = byField.get(field) || [];
      if (!seen.some((entry) => entry.same === same)) seen.push({ same, schema });
      byField.set(field, seen);
    }
  }
  return Object.fromEntries([...byField].map(([field, entries]) => {
    const schemas = entries.map((entry) => entry.schema);
    const one = schemas.length === 1 ? schemas[0] : z.union(schemas as [z.ZodType, z.ZodType, ...z.ZodType[]]);
    return [field, one.optional()];
  }));
}

const text = (message: string): ToolResult => ({ content: [{ type: "text", text: message }], isError: true });

/** Why the arguments do not fit the action, in words; "" when they do. */
function fieldProblem(name: string, action: string, fields: z.ZodRawShape, error: z.ZodError): string {
  const allowed = Object.keys(fields);
  const takes = allowed.length ? `It takes ${allowed.map((field) => `\`${field}\``).join(", ")}.` : "It takes no other arguments.";
  const problems = error.issues.map((issue) => {
    if (issue.code === "unrecognized_keys") return `${issue.keys.map((key) => `\`${key}\``).join(", ")} ${issue.keys.length === 1 ? "is" : "are"} not an argument of this action`;
    const field = issue.path.map(String).join(".");
    return field ? `\`${field}\`: ${issue.message}` : issue.message;
  });
  return `\`${name}\` with action \`${action}\`: ${problems.join("; ")}. ${takes} Nothing was changed.`;
}

/** Register one tool whose `action` chooses among the family's operations. */
export function actionTool(server: ServerLike, _ctx: unknown, spec: ActionToolSpec): unknown {
  const { name, header, actions } = spec;
  const keys = Object.keys(actions || {});
  if (!keys.length) throw new Error(`gateway tool "${name}" declares no action`);
  for (const action of keys) {
    if (!ACTION_NAME.test(action)) throw new Error(`gateway tool "${name}": action "${action}" is not a snake_case name`);
    if (Object.hasOwn(actions[action].fields || {}, "action")) throw new Error(`gateway tool "${name}": action "${action}" declares a field named "action"`);
    if (typeof actions[action].handler !== "function") throw new Error(`gateway tool "${name}": action "${action}" has no handler`);
    if (!String(actions[action].line || "").trim()) throw new Error(`gateway tool "${name}": action "${action}" has no description line`);
    for (const [field, byValue] of Object.entries(actions[action].values || {})) {
      const schema = actions[action].fields?.[field] as unknown as { options?: unknown[]; unwrap?: () => { options?: unknown[] } } | undefined;
      const options = schema?.options ?? schema?.unwrap?.()?.options;
      if (!Array.isArray(options)) throw new Error(`gateway tool "${name}": action "${action}" narrows values of "${field}", which is not one of its enum fields`);
      for (const [value, who] of Object.entries(byValue)) {
        if (!options.includes(value)) throw new Error(`gateway tool "${name}": action "${action}" narrows "${field}" value "${value}", which the field does not take`);
        if (!TOOL_AUDIENCES.includes(who)) throw new Error(`gateway tool "${name}": action "${action}" gives "${field}" value "${value}" the unknown audience "${String(who)}"`);
      }
    }
  }
  const parts: Described = {
    header: String(header || ""),
    lines: Object.freeze(Object.fromEntries(keys.map((action) => [action, actions[action].line.trim()]))),
    replaces: replacesLine(spec.replaces || []),
  };
  const definition = {
    description: renderDescription(parts, keys),
    inputSchema: { action: z.enum(keys as [string, ...string[]]), ...flatShape(actions) },
  };
  described.set(definition, parts);
  actionAudiences(definition, Object.fromEntries(keys.map((action) => [action, actions[action].audience])));
  if (keys.some((action) => Object.keys(actions[action].values || {}).length)) {
    valueAudiences.set(definition, Object.freeze(Object.fromEntries(keys.map((action) => [action, {
      fields: Object.freeze(Object.keys(actions[action].fields || {})),
      values: Object.freeze({ ...(actions[action].values || {}) }),
    }]))));
  }
  const check = (args: Record<string, unknown>): ArgsCheck => {
    const { action, ...rest } = args;
    const chosen = typeof action === "string" && Object.hasOwn(actions, action) ? actions[action] : null;
    if (!chosen) return { ok: false, result: text(`\`${name}\` has no action \`${String(action)}\`. Its actions: ${keys.map((key) => `\`${key}\``).join(", ")}. Nothing was changed.`) };
    const given = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined));
    const fields = chosen.fields || {};
    const parsed = z.object(fields).strict().safeParse(given);
    if (!parsed.success) return { ok: false, result: text(fieldProblem(name, action as string, fields, parsed.error)) };
    return { ok: true, args: { action, ...(parsed.data as Record<string, unknown>) } };
  };
  checks.set(definition, check);
  return server.registerTool(name, definition, async (args = {}, extra) => {
    const checked = check(args);
    if (!checked.ok) return checked.result;
    const { action, ...fields } = checked.args;
    return actions[action as string].handler(fields, extra);
  });
}
