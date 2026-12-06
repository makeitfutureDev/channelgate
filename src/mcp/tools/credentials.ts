// A person's own long-lived credentials, from inside a conversation: `list_credentials`,
// `add_credential` and `remove_credential`, each with a `type`:
//   api_token   — an HTTP run API token for THIS conversation (./api-tokens.js);
//   skill_token — a personal token for the skill catalog's MCP endpoint (./skills.js);
//   ssh_key     — the requester's SSH public key (./ssh-access.js).
// The handlers are those modules' own (apiTokenHandlers, skillTokenHandlers, sshKeyHandlers), so
// every rule they enforce holds unchanged: who may mint, the person's own foreground turn for a
// token (src/gateway/credential-tools.ts), the thread notice, a value shown once and never in a
// list, revoking only one's own (another person's API token for a manager or an admin).
//
// The input schema is ONE flat object: `type` plus every type's fields, each optional (an
// OpenAI/Codex function schema must be an object at the top). The chosen type's own fields are
// then checked strictly and a field that belongs to another type, or a missing one, is answered in
// words; nothing is changed. None of these tools has a control-plane gate entry: each answers for
// the verified author only, as the tools it replaces did. The older names are aliases
// (../tool-names.ts) until 0.7.4.
//
// Register each tool with a string literal name: the source scans of the allow-list, the audience
// tests and the documentation check find a tool by that literal.
import { z } from "zod";
import { audience } from "../tool-audience.ts";
import { replacesLine } from "../tool-names.ts";
import { apiTokenHandlers } from "./api-tokens.js";
import { skillTokenHandlers } from "./skills.js";
import { KEY_DOC, OWN_ACCESS_RULE, sshKeyHandlers } from "./ssh-access.js";
import { SSH_PUBLIC_KEY_HELP } from "../../gateway/ssh-access.js";

type ToolResult = { content: { type: string; text?: string }[]; isError?: boolean; [key: string]: unknown };
type Handler = (args: Record<string, unknown>) => Promise<ToolResult>;
interface TypeHandlers { add: Handler; list: Handler; remove: Handler }
interface ServerLike {
  registerTool: (name: string, definition: object, handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult>) => unknown;
}

export const CREDENTIAL_TYPES = ["api_token", "skill_token", "ssh_key"] as const;
export type CredentialType = typeof CREDENTIAL_TYPES[number];

const LABELS: Record<CredentialType, string> = {
  api_token: "HTTP run API tokens of this conversation",
  skill_token: "Personal skill catalog tokens",
  ssh_key: "SSH keys",
};

// Each type's own fields, per tool, checked strictly on every call.
const API_TOKEN_NAME = z.string().describe("A short label, e.g. 'Make.com invoice flow'");
const SKILL_TOKEN_NAME = z.string().describe("A label, e.g. 'work laptop'");
const TOKEN_ID = z.number().int();
const FIELDS: Record<"add" | "remove", Record<CredentialType, z.ZodRawShape>> = {
  add: {
    api_token: { name: API_TOKEN_NAME },
    skill_token: { name: SKILL_TOKEN_NAME },
    ssh_key: { public_key: z.string(), label: z.string().optional() },
  },
  remove: {
    api_token: { id: TOKEN_ID },
    skill_token: { id: TOKEN_ID },
    ssh_key: { id: z.string() },
  },
};

const ADD_LINES: Record<CredentialType, string> = {
  api_token: "Create a personal HTTP run API token for THIS conversation (`name`: a short label). Runs started with it act as YOU "
    + "(your current role, your authorization here, your personal connections), are bound to this conversation, and stop working "
    + "when you revoke the token or lose access. The value is shown ONCE.",
  skill_token: "Create YOUR personal access token for the skill catalog's MCP endpoint (`name`: a label; laptop Claude Code, Codex, any MCP client). "
    + "It reaches exactly what you reach: organization skills, the skills of channels that admit you, and your own personal skills; "
    + "it can read, propose and edit within those rules, never export the library. Shown once; up to 5 active per person.",
  ssh_key: `Register YOUR OWN SSH public key with the gateway (\`public_key\`, optional \`label\`), then ask for your own SSH access with grant_channel_ssh. `
    + `Registering a key needs no approval and opens nothing by itself. ${OWN_ACCESS_RULE}. ${KEY_DOC} `
    + `Pass the single line of the .pub file exactly as pasted. Never accept a private key. ${SSH_PUBLIC_KEY_HELP}`,
};
const ADD_TOKENS_RULE = "A token (`api_token`, `skill_token`) is created only in a turn the person started by writing here "
  + "(never from a schedule, a background agent, a loop or an API run), and the gateway announces every new token in the thread.";

const LIST_LINES: Record<CredentialType, string> = {
  api_token: "the HTTP run API tokens of this conversation: your own, or every token here when you manage the channel or are an admin. "
    + "Names and last four characters only — never a value.",
  skill_token: "YOUR personal skill catalog tokens (name, prefix, created, last used, revoked). Values are never shown again.",
  ssh_key: "the SSH public keys registered for YOUR account (fingerprints, labels, last use). Never shows anyone else's.",
};

const REMOVE_LINES: Record<CredentialType, string> = {
  api_token: "Revoke one of this conversation's HTTP run API tokens by `id` (a number from list_credentials; your own; a channel manager "
    + "or admin may revoke any token of the conversation). The next call with it answers 401.",
  skill_token: "Revoke one of YOUR personal skill catalog tokens by `id` (a number from list_credentials). Takes effect on its next request.",
  ssh_key: "Remove one of YOUR registered SSH keys by fingerprint (SHA256:…) or id, given as `id`. New connections using that key are refused "
    + "immediately; open sessions using it are closed on the next refresh.",
};

function describe(header: string, lines: Record<CredentialType, string>, replaces: string[], footer = ""): string {
  return [header, "Types:", ...CREDENTIAL_TYPES.map((type) => `- \`${type}\`: ${lines[type]}`), ...(footer ? [footer] : []), replacesLine(replaces)].join("\n");
}

const problem = (message: string): ToolResult => ({ content: [{ type: "text", text: message }], isError: true });
const textOf = (result: ToolResult): string => (result?.content || []).map((part) => part?.text || "").join("\n");

/** The chosen type's own fields, checked strictly: the call as the handler takes it, or the refusal in words. */
function typedArgs(tool: string, fields: Record<CredentialType, z.ZodRawShape> | null, args: Record<string, unknown>, { optionalType = false } = {}):
  { ok: true; type: CredentialType | ""; args: Record<string, unknown> } | { ok: false; result: ToolResult } {
  const { type, ...rest } = args || {};
  const given = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined));
  if (type === undefined && optionalType) {
    if (Object.keys(given).length) return { ok: false, result: problem(`\`${tool}\` takes only \`type\`. Nothing was changed.`) };
    return { ok: true, type: "", args: {} };
  }
  if (typeof type !== "string" || !(CREDENTIAL_TYPES as readonly string[]).includes(type)) {
    return { ok: false, result: problem(`\`${tool}\` has no type \`${String(type)}\`. Its types: ${CREDENTIAL_TYPES.map((name) => `\`${name}\``).join(", ")}. Nothing was changed.`) };
  }
  const own = fields ? fields[type as CredentialType] : {};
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

export function register(server: ServerLike, ctx: Record<string, unknown>): void {
  const handlers: Record<CredentialType, TypeHandlers> = {
    api_token: apiTokenHandlers(ctx) as unknown as TypeHandlers,
    skill_token: skillTokenHandlers(ctx) as unknown as TypeHandlers,
    ssh_key: sshKeyHandlers(ctx) as unknown as TypeHandlers,
  };
  const type = z.enum(CREDENTIAL_TYPES);

  server.registerTool(
    "list_credentials",
    audience("everyone", {
      description: describe(
        "List YOUR OWN credentials of one `type`, or of every type when `type` is omitted. A list never shows a token's or a key's value.",
        LIST_LINES, ["list_api_tokens", "list_my_skill_tokens", "list_my_ssh_keys"]),
      inputSchema: { type: type.optional() },
    }),
    async (args = {}) => {
      const checked = typedArgs("list_credentials", null, args, { optionalType: true });
      if (!checked.ok) return checked.result;
      if (checked.type) return handlers[checked.type].list({});
      const sections: string[] = [];
      for (const each of CREDENTIAL_TYPES) sections.push(`**${LABELS[each]}** (\`${each}\`):\n${textOf(await handlers[each].list({}))}`);
      return { content: [{ type: "text", text: sections.join("\n\n") }] };
    },
  );

  server.registerTool(
    "add_credential",
    audience("everyone", {
      description: describe("Create or register one of YOUR OWN credentials, chosen by `type`.", ADD_LINES,
        ["create_api_token", "create_my_skill_token", "add_my_ssh_key"], ADD_TOKENS_RULE),
      inputSchema: {
        type,
        name: z.string().optional().describe("api_token and skill_token: a short label, e.g. 'Make.com invoice flow' or 'work laptop'"),
        public_key: z.string().optional().describe("ssh_key: the single line of the .pub file, exactly as pasted"),
        label: z.string().optional().describe("ssh_key: an optional label for the key"),
      },
    }),
    async (args = {}) => {
      const checked = typedArgs("add_credential", FIELDS.add, args);
      if (!checked.ok) return checked.result;
      return handlers[checked.type as CredentialType].add(checked.args);
    },
  );

  server.registerTool(
    "remove_credential",
    audience("everyone", {
      description: describe("Revoke or remove one of YOUR OWN credentials, chosen by `type` and `id`.", REMOVE_LINES,
        ["revoke_api_token", "revoke_my_skill_token", "remove_my_ssh_key"]),
      inputSchema: {
        type,
        id: z.union([z.number().int(), z.string()]).describe("api_token and skill_token: the token's number from list_credentials; ssh_key: the key's fingerprint (SHA256:…) or id"),
      },
    }),
    async (args = {}) => {
      const checked = typedArgs("remove_credential", FIELDS.remove, args);
      if (!checked.ok) return checked.result;
      return handlers[checked.type as CredentialType].remove(checked.args);
    },
  );
}
