// Which native subagents are still running, for a turn's heartbeat ("2 subagents running").
//
// One child can arrive under several ids over its life: Codex opens a row with the spawning call's
// item id and lists the child's THREAD id as an alias, and later reports that child's completion
// (from `agents_states`, a `SubAgentActivity` item or its own rollout) under the thread id alone.
// The progress rows already merge those ids (Slack's `agent()` alias map); the heartbeat count
// must merge them the same way, or a child that finished under its thread id keeps counting as
// "running" until the parent turn ends — the QA SLK-203 symptom. Held in the state of the one
// status reducer (gateway/turn-status.ts), so every chat surface's heartbeat (Slack's card and
// status line, Teams and Google Chat through conversation-progress.js) reads the same count.

export interface SubagentActivity {
  id?: unknown;
  aliasIds?: unknown;
  name?: unknown;
  status?: unknown;
}

/** An immutable tally: `tallySubagent` returns a new one and never changes its argument. */
export interface RunningSubagents {
  /** The stable keys of the children still running. */
  readonly running: ReadonlySet<string>;
  /** Every id a child has been seen under → the key it was first counted under. */
  readonly keys: ReadonlyMap<string, string>;
  readonly size: number;
}

export const NO_SUBAGENTS: RunningSubagents = Object.freeze({ running: new Set<string>(), keys: new Map<string, string>(), size: 0 });

/** Apply one `agent_activity` event to the tally. */
export function tallySubagent(tally: RunningSubagents, event: SubagentActivity | null | undefined): RunningSubagents {
  const aliases = Array.isArray(event?.aliasIds) ? event.aliasIds : [];
  const identities = [event?.id, ...aliases]
    .map((value) => String(value ?? "").trim())
    .filter(Boolean);
  const key = identities.map((id) => tally.keys.get(id)).find(Boolean)
    || identities[0]
    || String(event?.name || "agent");
  const keys = new Map(tally.keys);
  for (const id of identities) keys.set(id, key);
  const running = new Set(tally.running);
  if (event?.status === "running") running.add(key);
  else running.delete(key);
  return { running, keys, size: running.size };
}
