// Settings → MCP servers: remote MCP servers only the person's runs connect to, as my-<name>.
// Tokens are write-only: a server is listed with the last four characters of its token at most.
// A server that sends custom headers is edited where the person's chat system has native personal
// settings (`nativePersonalSettings`), named by its declared label; with none, the list says
// only that it uses custom headers.
import type { McpServer } from "../../contracts/settings.ts";
import { button, card, drafted, empty, field, form, input, row, type Section, select, text, value } from "./parts.ts";

const AUTH_CHOICES: Readonly<Record<string, string>> = { bearer: "Bearer token", composio: "Composio consumer key" };

export const mcps: Section = {
  view({ data, state, platforms, locked }) {
    const m = data.mcps ?? { limit: 0, servers: [] };
    const servers = Array.isArray(m.servers) ? m.servers : [];
    const native = platforms.labelsWith("nativePersonalSettings");
    const auth: Record<string, string> = { ...AUTH_CHOICES, custom: native ? `Custom headers (edit in ${native} Settings)` : "Custom headers" };
    const list = card("Your MCP servers", `Remote MCP servers only your runs connect to, as my-<name>. Up to ${m.limit}. Tokens are write-only.`,
      servers.map(server => row(server.serverName,
        `${text(server.url).replace(/^https:\/\//, "")} · ${auth[server.authType] ?? "Bearer token"}${server.tokenLast4 ? ` · ••${server.tokenLast4}` : ""}`,
        [button("Edit", "mcp-edit", { data: { name: server.name }, disabled: locked }),
          button("Remove", "mcp-remove", { kind: "danger", data: { name: server.name, server: server.serverName }, disabled: locked })], `mcp:${server.name}`)),
      servers.length ? null : empty("No MCP servers yet."));
    const current: McpServer | null = state.editing?.kind === "mcp" ? servers.find(server => server.name === state.editing!.name) ?? null : null;
    const id = current ? "mcp-edit" : "mcp-add";
    const at = (name: string, fallback: string) => drafted(state, id, name, fallback);
    const custom = current?.authType === "custom";
    const add = card(current ? `Edit ${current.serverName}` : "Add a server", current ? "Leave the token blank to keep the stored one." : "The URL must be public HTTPS. Its tools reach your next run.",
      form(id, current?.name ?? "", [
        current ? null : field("Name", input("name", { value: at("name", ""), max: 40, placeholder: "notion", disabled: locked }), "Lowercase letters, digits and dashes."),
        field("URL", input("url", { type: "url", value: at("url", text(current?.url)), max: 2048, placeholder: "https://mcp.example.com/mcp", disabled: locked })),
        custom ? null : field("Authentication", select("authType", ["bearer", "composio"], at("authType", current?.authType || "bearer"), AUTH_CHOICES, { disabled: locked })),
        custom ? null : field("Token", input("token", { type: "password", max: 8192, placeholder: current ? "Leave blank to keep" : "", disabled: locked })),
      ], current ? "Save changes" : "Add server", "mcp-save", { locked, state, cancel: current ? "cancel-edit" : undefined }));
    return [list, add];
  },
  actions: {
    "mcp-edit": (page, action) => page.set({ editing: { kind: "mcp", name: action.data.name ?? "" }, formError: null, draft: null }),
    "mcp-remove": (page, action) => {
      if (!page.confirm(`Remove ${action.data.server || action.data.name}? Runs stop receiving it, including any in progress.`)) return undefined;
      return page.send({ action: "mcp.remove", name: action.data.name ?? "" });
    },
    "mcp-save": (page, action) => {
      const editing = page.state().editing;
      const current = editing?.kind === "mcp" ? page.state().settings?.mcps?.servers?.find(server => server.name === editing.name) ?? null : null;
      const token = value(action, "token");
      return page.send({ action: "mcp.save", name: current ? current.name : value(action, "name"), url: value(action, "url"),
        ...(token ? { token } : {}), ...(current?.authType === "custom" ? {} : { authType: value(action, "authType") }) }, action);
    },
  },
};
