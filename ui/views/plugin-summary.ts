// A plugin package's badge and summary, from the metadata the catalog answers carry (`plugin`, or
// a revision's `meta.plugin`). A port of public/plugin-summary.js onto the kit's h(): metadata
// only, never the raw manifest, which may contain connection secrets.
import { type Child, h } from "../kit/dom.ts";

export interface PluginMeta {
  kind?: unknown;
  engines?: unknown;
  components?: Readonly<Record<string, unknown>>;
}

export interface PluginCarrier {
  plugin?: PluginMeta | null;
  meta?: { plugin?: PluginMeta | null } | null;
}

const COMPONENT_LABELS: readonly [string, string][] = [
  ["skills", "Skills"], ["commands", "Commands"], ["agents", "Agents"], ["hooks", "Hooks"], ["mcpServers", "MCP servers"],
  ["apps", "Apps (unsupported)"], ["lspServers", "LSP servers (unsupported)"],
];

// The plugin manifests a package can declare, as their chips read; any other value is not shown.
const ENGINE_LABELS: Readonly<Record<string, string>> = Object.freeze({ claude: "Claude", codex: "Codex" });

export function pluginOf(item: PluginCarrier | null | undefined): PluginMeta | null {
  const plugin = item?.plugin || item?.meta?.plugin;
  return plugin?.kind === "plugin" ? plugin : null;
}

// " Plugin" after an item's name, or nothing for a plain skill.
export function pluginBadge(item: PluginCarrier | null | undefined): Child {
  return pluginOf(item) ? [" ", h("span", { class: "pill" }, "Plugin")] : null;
}

export function pluginSummary(item: PluginCarrier | null | undefined): Child {
  const plugin = pluginOf(item);
  if (!plugin) return null;
  const components = COMPONENT_LABELS.flatMap(([key, label]) => {
    const value = plugin.components?.[key];
    const paths = Array.isArray(value) ? value.filter((path): path is string => typeof path === "string") : [];
    if (!paths.length) return [];
    const codes: Child[] = [];
    paths.forEach((path, index) => { if (index) codes.push(", "); codes.push(h("code", null, path)); });
    return [h("dt", null, label), h("dd", null, codes)];
  });
  const engines = Array.isArray(plugin.engines)
    ? plugin.engines.filter((engine): engine is string => typeof engine === "string" && Object.hasOwn(ENGINE_LABELS, engine)).map(engine => ENGINE_LABELS[engine])
    : [];
  return h("div", { class: "skills-plugin-summary" },
    h("dl", null, h("dt", null, "Plugin manifests"), h("dd", null, engines.join(", ") || "Unknown"), components),
    h("p", { class: "skills-note" }, "Engine compatibility is checked when the conversation runs. Skills work with Claude and Codex; native components depend on the selected engine. Unsupported components stop the run with a reason. Hooks require an authorized admin turn in a Full-access conversation."),
    h("p", { class: "skills-note" }, "The whole package shares one approval and grant, including its declared MCP tools. Hooks and server commands can execute code inside the conversation container. Required accounts and credentials must be configured separately; enabling a plugin does not connect them."));
}
