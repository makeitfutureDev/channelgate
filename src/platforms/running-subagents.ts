// Which native subagents are still running, for a turn's heartbeat ("2 subagents running").
//
// One child can arrive under several ids over its life: Codex opens a row with the spawning call's
// item id and lists the child's THREAD id as an alias, and later reports that child's completion
// (from `agents_states`, a `SubAgentActivity` item or its own rollout) under the thread id alone.
// The progress rows already merge those ids (Slack's `agent()` alias map); the heartbeat count
// must merge them the same way, or a child that finished under its thread id keeps counting as
// "running" until the parent turn ends — the QA SLK-203 symptom. Shared by every chat surface's
// heartbeat (Slack's card, Teams and Google Chat through conversation-progress.js), so the count
// reads the same everywhere.

export interface SubagentActivity {
  id?: unknown;
  aliasIds?: unknown;
  name?: unknown;
  status?: unknown;
}

export interface RunningSubagents {
  // Apply one `agent_activity` event; returns the child's stable key.
  apply(event: SubagentActivity | null | undefined): string;
  readonly size: number;
}

export function createRunningSubagents(): RunningSubagents {
  const running = new Set<string>();
  // Every id a child has been seen under → the key it was first counted under.
  const keys = new Map<string, string>();
  return {
    apply(event) {
      const aliases = Array.isArray(event?.aliasIds) ? event.aliasIds : [];
      const identities = [event?.id, ...aliases]
        .map((value) => String(value ?? "").trim())
        .filter(Boolean);
      const key = identities.map((id) => keys.get(id)).find(Boolean)
        || identities[0]
        || String(event?.name || "agent");
      for (const id of identities) keys.set(id, key);
      if (event?.status === "running") running.add(key);
      else running.delete(key);
      return key;
    },
    get size() {
      return running.size;
    },
  };
}
