// Credentials, from inside a conversation: `list_credentials`, `add_credential`,
// `remove_credential` and `change_credential`, each with a `type`:
//   api_token   — an HTTP run API token for THIS conversation (./api-tokens.js);
//   skill_token — a personal token for the skill catalog's MCP endpoint (./skills.js);
//   ssh_key     — the requester's SSH public key (./ssh-access.js);
//   public_link — a temporary public download URL for one of this channel's files (./file-sharing.js);
//   secret      — an environment secret of the organization, the person or the conversation
//                 (./tokens.js); `change_credential` takes only this type (hidden or readable, and
//                 the servers a hidden one may be sent to);
//   app_connection — the requester's own application connections (./app-connections.ts): listed,
//                 and removed only when one no longer works (an expired or never finished
//                 sign-in). Not a type of `add_credential`: a sign-in is the person's own to give.
// The handlers are those modules' own (apiTokenHandlers, skillTokenHandlers, sshKeyHandlers,
// publicLinkHandlers, secretHandlers), so every rule they enforce holds unchanged: who may mint,
// the person's own foreground turn for a token (src/gateway/credential-tools.ts), the thread
// notice, a value shown once and never in a list, revoking only one's own (another person's API
// token for a manager or an admin), a secret's scope deciding who may write it.
//
// The input schema is ONE flat object: `type` plus every type's fields, each optional (an
// OpenAI/Codex function schema must be an object at the top). The chosen type's own fields are
// then checked strictly and a field that belongs to another type, or a missing one, is answered in
// words; nothing is changed. The gateway server's chokepoint runs that check BEFORE the
// control-plane gate (checkCredentialArgs, beside the action tools' checkActionArgs), so a call
// that could never apply posts no approval card, and the handler runs it again for a saved card's
// executor, which reaches it directly. The control-plane gate (../gateway-server.js) decides `add_credential`,
// `remove_credential` and `change_credential` per type, exactly as it decided the tools they
// replace: a share link's inline card, a secret's scope (an organization secret is an admin's),
// a card for making a secret readable or approving a server for it; the token and key types are
// automatic for their author. A secret's `value` is never on a card, a listing or an answer. The
// older names are retired (../tool-names.ts): a call by one is refused with the call to use now.
//
// Register each tool with a string literal name: the source scans of the allow-list, the audience
// tests and the documentation check find a tool by that literal.
import { z } from "zod";
import { audience } from "../tool-audience.ts";
import { apiTokenHandlers } from "./api-tokens.js";
import { skillTokenHandlers } from "./skills.js";
import { KEY_DOC, OWN_ACCESS_RULE, sshKeyHandlers } from "./ssh-access.js";
import { SSH_PUBLIC_KEY_HELP } from "../../gateway/ssh-access.js";
import { PUBLIC_LINK_FIELDS, PUBLIC_LINK_LINES, publicLinkHandlers } from "./file-sharing.js";
import { SECRET_FIELDS, SECRET_LINES, secretAddLine, secretHandlers } from "./tokens.js";
import { APP_CONNECTION_FIELDS, APP_CONNECTION_LINES, appConnectionHandlers } from "./app-connections.ts";

type ToolResult = { content: { type: string; text?: string }[]; isError?: boolean; [key: string]: unknown };
type Handler = (args: Record<string, unknown>) => Promise<ToolResult>;
/** `overview`: the type's part of a list of every type, when it differs from `list` (an empty answer leaves the type out). */
interface TypeHandlers { add: Handler; list: Handler; remove: Handler; overview?: Handler }
interface SecretHandlers extends TypeHandlers { mode: Handler; allowHost: Handler }
interface ServerLike {
  registerTool: (name: string, definition: object, handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult>) => unknown;
}

export const CREDENTIAL_TYPES = ["api_token", "skill_token", "ssh_key", "public_link", "secret", "app_connection"] as const;
export type CredentialType = typeof CREDENTIAL_TYPES[number];
/** The types `change_credential` takes. */
export const CHANGEABLE_TYPES = ["secret"] as const;

const LABELS: Record<CredentialType, string> = {
  api_token: "HTTP run API tokens of this conversation",
  skill_token: "Personal skill catalog tokens",
  ssh_key: "SSH keys",
  public_link: "Public file links of this channel",
  secret: "Environment secrets",
  app_connection: "Your application connections",
};

// Each type's own fields, per tool, checked strictly on every call.
const API_TOKEN_NAME = z.string().describe("A short label, e.g. 'Make.com invoice flow'");
const SKILL_TOKEN_NAME = z.string().describe("A label, e.g. 'work laptop'");
// A token's number, as the listing prints it. The tool's published schema lets `id` be a number
// or text (an SSH key's id is text), so a harness may send the number as text: "74" is read as 74.
const TOKEN_ID = z.preprocess(
  (value) => (typeof value === "string" && /^\d{1,15}$/.test(value) ? Number(value) : value),
  z.number({ error: "a token's id is its number from list_credentials" }).int(),
);
type TypeFields = Partial<Record<CredentialType, z.ZodRawShape>>;
const FIELDS: Record<"list" | "add" | "remove" | "change", TypeFields> = {
  list: {
    api_token: {},
    skill_token: {},
    ssh_key: {},
    public_link: PUBLIC_LINK_FIELDS.list,
    secret: SECRET_FIELDS.list,
    app_connection: APP_CONNECTION_FIELDS.list,
  },
  add: {
    api_token: { name: API_TOKEN_NAME },
    skill_token: { name: SKILL_TOKEN_NAME },
    ssh_key: { public_key: z.string(), label: z.string().optional() },
    public_link: PUBLIC_LINK_FIELDS.add,
    secret: SECRET_FIELDS.add,
  },
  remove: {
    api_token: { id: TOKEN_ID },
    skill_token: { id: TOKEN_ID },
    ssh_key: { id: z.string() },
    public_link: PUBLIC_LINK_FIELDS.remove,
    secret: SECRET_FIELDS.remove,
    app_connection: APP_CONNECTION_FIELDS.remove,
  },
  change: {
    secret: SECRET_FIELDS.change,
  },
};

const ADD_LINES: Partial<Record<CredentialType, string>> = {
  api_token: "Create a personal HTTP run API token for THIS conversation (`name`: a short label). Runs started with it act as YOU "
    + "(your current role, your authorization here, your personal connections), are bound to this conversation, and stop working "
    + "when you revoke the token or lose access. The value is shown ONCE.",
  skill_token: "Create YOUR personal access token for the skill catalog's MCP endpoint (`name`: a label; laptop Claude Code, Codex, any MCP client). "
    + "It reaches exactly what you reach: organization skills, the skills of channels that admit you, and your own personal skills; "
    + "it can read, propose and edit within those rules, never export the library. Shown once; up to 5 active per person.",
  ssh_key: `Register YOUR OWN SSH public key with the gateway (\`public_key\`, optional \`label\`), then ask for your own SSH access with channel_ssh (action \`grant\`). `
    + `Registering a key needs no approval and opens nothing by itself. ${OWN_ACCESS_RULE}. ${KEY_DOC} `
    + `Pass the single line of the .pub file exactly as pasted. Never accept a private key. ${SSH_PUBLIC_KEY_HELP}`,
  public_link: PUBLIC_LINK_LINES.add,
  secret: SECRET_LINES.add,
};
const ADD_TOKENS_RULE = "A token (`api_token`, `skill_token`) is created only in a turn the person started by writing here "
  + "(never from a schedule, a background agent, a loop or an API run), and the gateway announces every new token in the thread.";

const LIST_LINES: Record<CredentialType, string> = {
  api_token: "the HTTP run API tokens of this conversation: your own, or every token here when you manage the channel or are an admin. "
    + "Each with its number, name and masked form (prefix…last four), never the value.",
  skill_token: "YOUR personal skill catalog tokens (name, prefix, created, last used, revoked). Values are never shown again.",
  ssh_key: "the SSH public keys registered for YOUR account (fingerprints, labels, last use). Never shows anyone else's.",
  public_link: PUBLIC_LINK_LINES.list,
  secret: SECRET_LINES.list,
  app_connection: APP_CONNECTION_LINES.list,
};

const REMOVE_LINES: Record<CredentialType, string> = {
  api_token: "Revoke one of this conversation's HTTP run API tokens by `id` (a number from list_credentials; your own; a channel manager "
    + "or admin may revoke any token of the conversation). The next call with it answers 401.",
  skill_token: "Revoke one of YOUR personal skill catalog tokens by `id` (a number from list_credentials). Takes effect on its next request.",
  ssh_key: "Remove one of YOUR registered SSH keys by fingerprint (SHA256:…) or id, given as `id`. New connections using that key are refused "
    + "immediately; open sessions using it are closed on the next refresh.",
  public_link: PUBLIC_LINK_LINES.remove,
  secret: SECRET_LINES.remove,
  app_connection: APP_CONNECTION_LINES.remove,
};

function describe(header: string, lines: Partial<Record<CredentialType, string>>, footer = ""): string {
  const types = CREDENTIAL_TYPES.filter((type) => lines[type]);
  return [header, "Types:", ...types.map((type) => `- \`${type}\`: ${lines[type]}`), ...(footer ? [footer] : [])].join("\n");
}

const problem = (message: string): ToolResult => ({ content: [{ type: "text", text: message }], isError: true });

/**
 * The closing line of a listing that shows masked identifiers. A run that read "never a value"
 * as a limit on what it may say dropped them and answered "#256 is active"; the masked form is
 * exactly what tells two credentials apart, so the answer says to keep it.
 */
export const MASKED_FORMS_LINE = "The masked forms above (prefix…last four, …last four, SHA256 fingerprint) are not secret: "
  + "pass each one on exactly as shown, next to its number or name, so the person can tell these credentials apart.";
const MASKED = /…|SHA256:/;
function withMaskedFormsLine(result: ToolResult): ToolResult {
  if (!result || result.isError || !Array.isArray(result.content)) return result;
  const body = textOf(result);
  if (!MASKED.test(body)) return result;
  return { ...result, content: [...result.content, { type: "text", text: `\n${MASKED_FORMS_LINE}` }] };
}
const textOf = (result: ToolResult): string => (result?.content || []).map((part) => part?.text || "").join("\n");

/** The chosen type's own fields, checked strictly: the call as the handler takes it, or the refusal in words. */
function typedArgs(tool: string, fields: TypeFields, args: Record<string, unknown>, { optionalType = false } = {}):
  { ok: true; type: CredentialType | ""; args: Record<string, unknown> } | { ok: false; result: ToolResult } {
  const { type, ...rest } = args || {};
  const given = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined));
  if (type === undefined && optionalType) {
    if (Object.keys(given).length) return { ok: false, result: problem(`\`${tool}\` takes only \`type\` when no type is given. Nothing was changed.`) };
    return { ok: true, type: "", args: {} };
  }
  const types = CREDENTIAL_TYPES.filter((name) => fields[name]);
  if (typeof type !== "string" || !(types as readonly string[]).includes(type)) {
    return { ok: false, result: problem(`\`${tool}\` has no type \`${String(type)}\`. Its types: ${types.map((name) => `\`${name}\``).join(", ")}. Nothing was changed.`) };
  }
  const own = fields[type as CredentialType] || {};
  const parsed = z.object(own).strict().safeParse(given);
  if (parsed.success) return { ok: true, type: type as CredentialType, args: parsed.data as Record<string, unknown> };
  const allowed = Object.keys(own);
  const takes = allowed.length ? `It takes ${allowed.map((field) => `\`${field}\``).join(", ")}.` : "It takes no other arguments.";
  const problems = parsed.error.issues.map((issue) => {
    if (issue.code === "unrecognized_keys") return `${issue.keys.map((key) => `\`${key}\``).join(", ")} ${issue.keys.length === 1 ? "is" : "are"} not an argument of this type`;
    const field = issue.path.map(String).join(".");
    return field ? `\`${field}\`: ${issue.message}` : issue.message;
  });
  return { ok: false, result: problem(`\`${tool}\` with type \`${type}\`: ${problems.join("; ")}. ${takes} Nothing was changed.`) };
}

type ArgsCheck = { ok: true; args: Record<string, unknown> } | { ok: false; result: ToolResult };
// Beside the definition object, like the audience: the SDK receives the definition unchanged.
const checks = new WeakMap<object, (args: Record<string, unknown>) => ArgsCheck>();

/** Remember the strict per-type check of a credential tool's definition, for the chokepoint. */
function withCheck<T extends object>(definition: T, tool: string, fields: TypeFields, options: { optionalType?: boolean } = {}): T {
  checks.set(definition, (args) => {
    const checked = typedArgs(tool, fields, args, options);
    if (!checked.ok) return checked;
    return { ok: true, args: checked.type ? { type: checked.type, ...checked.args } : {} };
  });
  return definition;
}

/**
 * The arguments of a call to a credential tool, checked against the chosen type's own fields
 * BEFORE the control-plane gate: the call as the gate and the handler take it (`type` plus its
 * parsed fields, nothing else), or the refusal in words. Undefined for any other definition.
 */
export function checkCredentialArgs(definition: unknown, args: Record<string, unknown> | undefined): ArgsCheck | undefined {
  const check = definition && typeof definition === "object" ? checks.get(definition) : undefined;
  return check ? check(args || {}) : undefined;
}

// `change_credential`: the secret's hidden or readable choice, or a server it may be sent to — one
// of the two per call, as the two older tools were.
const CHANGE_LINES: Partial<Record<CredentialType, string>> = { secret: SECRET_LINES.change };
const ONE_CHANGE = "`change_credential` with type `secret` takes exactly one of `mode` or `allow_host`. Nothing was changed.";

export function register(server: ServerLike, ctx: Record<string, unknown>): void {
  const secrets = secretHandlers(ctx) as unknown as SecretHandlers;
  const handlers: Record<CredentialType, TypeHandlers> = {
    api_token: apiTokenHandlers(ctx) as unknown as TypeHandlers,
    skill_token: skillTokenHandlers(ctx) as unknown as TypeHandlers,
    ssh_key: sshKeyHandlers(ctx) as unknown as TypeHandlers,
    public_link: publicLinkHandlers(ctx) as unknown as TypeHandlers,
    secret: secrets,
    app_connection: appConnectionHandlers(ctx as never) as unknown as TypeHandlers,
  };
  const type = z.enum(CREDENTIAL_TYPES);
  // `add_credential` offers only the types it has fields for (an application connection is a
  // sign-in its owner gives, never something an agent creates).
  const addType = z.enum(CREDENTIAL_TYPES.filter((name) => FIELDS.add[name]) as [CredentialType, ...CredentialType[]]);

  server.registerTool(
    "list_credentials",
    audience("everyone", withCheck({
      description: describe(
        "List credentials of one `type`, or of every type when `type` is omitted: YOUR OWN tokens and SSH keys, this channel's public file links, "
          + "the environment secrets a run here receives and YOUR OWN application connections. A list never shows a token's, a key's or a secret's value, nor a link's URL. "
          + "The masked forms it does show (prefix…last four, …last four, a key's fingerprint) are safe to repeat and are how the person tells credentials apart: pass them on as listed.",
        LIST_LINES),
      inputSchema: { type: type.optional(), scope: SECRET_FIELDS.list.scope.describe("secret: which scope to list (default `all`)") },
    }, "list_credentials", FIELDS.list, { optionalType: true })),
    async (args = {}) => {
      const checked = typedArgs("list_credentials", FIELDS.list, args, { optionalType: true });
      if (!checked.ok) return checked.result;
      if (checked.type) return withMaskedFormsLine(await handlers[checked.type].list(checked.args));
      const sections: string[] = [];
      for (const each of CREDENTIAL_TYPES) {
        const body = textOf(await (handlers[each].overview || handlers[each].list)({}));
        if (body) sections.push(`**${LABELS[each]}** (\`${each}\`):\n${body}`);
      }
      return withMaskedFormsLine({ content: [{ type: "text", text: sections.join("\n\n") }] });
    },
  );

  server.registerTool(
    "add_credential",
    audience("everyone", withCheck({
      description: describe("Create or register a credential, chosen by `type`: one of YOUR OWN tokens or SSH keys, a public link to one of this channel's files, "
        + "or an environment secret.", { ...ADD_LINES, secret: secretAddLine() }, ADD_TOKENS_RULE),
      inputSchema: {
        type: addType,
        name: z.string().optional().describe("api_token and skill_token: a short label, e.g. 'Make.com invoice flow' or 'work laptop'; secret: the variable name, e.g. STRIPE_KEY"),
        public_key: z.string().optional().describe("ssh_key: the single line of the .pub file, exactly as pasted"),
        label: z.string().optional().describe("ssh_key: an optional label for the key"),
        path: PUBLIC_LINK_FIELDS.add.path.optional().describe("public_link: the file path relative to this channel's working folder"),
        purpose: PUBLIC_LINK_FIELDS.add.purpose.optional().describe("public_link: \"upload\" for a machine fetch, \"share\" for a person"),
        minutes: PUBLIC_LINK_FIELDS.add.minutes,
        value: SECRET_FIELDS.add.value.optional().describe("secret: the value; write-only, never shown again"),
        scope: SECRET_FIELDS.add.scope.describe("secret: `personal` (default) or `organization` (admins)"),
        hosts: SECRET_FIELDS.add.hosts.describe("secret: the hosts the egress proxy may use it on"),
        mode: SECRET_FIELDS.add.mode.describe("secret: how containers receive it (auto, hidden, readable)"),
        headers: SECRET_FIELDS.add.headers.describe("secret: the request headers it goes in"),
        format: SECRET_FIELDS.add.format.describe("secret: how it is written into a header"),
      },
    }, "add_credential", FIELDS.add)),
    async (args = {}) => {
      const checked = typedArgs("add_credential", FIELDS.add, args);
      if (!checked.ok) return checked.result;
      return handlers[checked.type as CredentialType].add(checked.args);
    },
  );

  server.registerTool(
    "remove_credential",
    audience("everyone", withCheck({
      description: describe("Revoke or remove a credential, chosen by `type`: one of YOUR OWN tokens or SSH keys (`id`), one of this channel's public file links (`id`), "
        + "an environment secret (`name`), or one of YOUR OWN application connections that no longer works (`id`).", REMOVE_LINES),
      inputSchema: {
        type,
        id: z.union([z.number().int(), z.string()]).optional().describe("api_token and skill_token: the token's number from list_credentials; ssh_key: the key's fingerprint (SHA256:…) or id; public_link: the link id from list_credentials; app_connection: the connection's id from list_credentials"),
        name: z.string().optional().describe("secret: the variable name"),
        scope: SECRET_FIELDS.remove.scope.describe("secret: `personal` (default) or `organization` (admins)"),
      },
    }, "remove_credential", FIELDS.remove)),
    async (args = {}) => {
      const checked = typedArgs("remove_credential", FIELDS.remove, args);
      if (!checked.ok) return checked.result;
      return handlers[checked.type as CredentialType].remove(checked.args);
    },
  );

  server.registerTool(
    "change_credential",
    audience("everyone", withCheck({
      description: describe("Change how an environment secret is used, chosen by `type` (`secret`): hidden or readable in containers, "
        + "or a server a hidden one may be sent to.", CHANGE_LINES),
      inputSchema: {
        type: z.enum(CHANGEABLE_TYPES),
        name: SECRET_FIELDS.change.name.describe("secret: the variable name"),
        scope: SECRET_FIELDS.change.scope.describe("secret: `personal` (default), `organization` (admins) or `conversation`"),
        mode: SECRET_FIELDS.change.mode.describe("secret: hidden, readable or auto"),
        allow_host: SECRET_FIELDS.change.allow_host.describe("secret: one host name (never a wildcard) the hidden secret may be sent to"),
      },
    }, "change_credential", FIELDS.change)),
    async (args = {}) => {
      const checked = typedArgs("change_credential", FIELDS.change, args);
      if (!checked.ok) return checked.result;
      const { mode, allow_host: host, ...rest } = checked.args;
      if ((mode === undefined) === (host === undefined)) return problem(ONE_CHANGE);
      return mode !== undefined ? secrets.mode({ ...rest, mode }) : secrets.allowHost({ ...rest, host });
    },
  );
}
