// A Claude agent's type describes its capabilities, not the task it was given. Keep the
// launch label by the stream consumer's canonical tool-use id; task_progress descriptions
// and completion summaries can then change independently without renaming the row.
export type NameSource = "launch" | "task";
type AgentName = { name: string; priority: number };

function text(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

export function createClaudeAgentNames(): {
  observe(id: string, metadata: unknown, source: NameSource): { name?: string };
} {
  const names = new Map<string, AgentName>();
  return {
    observe(id, metadata, source) {
      const fields = metadata && typeof metadata === "object" && !Array.isArray(metadata)
        ? metadata as Record<string, unknown> : {};
      const explicit = source === "launch" ? text(fields.name) : "";
      const description = source === "launch" || fields.subtype === "task_started"
        ? text(fields.description) : "";
      const type = text(fields.subagent_type) || text(fields.subagentType);
      const candidate = explicit || description || type;
      const priority = explicit ? 3 : description ? 2 : 1;
      const previous = names.get(id);
      if (candidate && (!previous || priority > previous.priority
        || (source === "launch" && priority >= 2))) {
        names.set(id, { name: candidate, priority });
      }
      const name = names.get(id)?.name;
      return name ? { name } : {};
    },
  };
}
