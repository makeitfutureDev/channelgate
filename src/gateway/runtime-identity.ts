// These are spawn facts, not the provider's later response metadata. Deliver them per attempt,
// never in a shared channel instruction file: concurrent threads can select different models,
// a retry can change the model, and healing/failover can change session state or the engine.
// `setBy` is where each value comes from (./runtime-provenance.ts, the settings layer's own read),
// so "is this the thread's own or inherited?" needs no tool call. The same facts are said once
// more as one plain sentence (originsSentence), built from `setBy` alone, so an engine reading the
// compact JSON cannot merge two different origins into one.
import { harnessOf } from "../engines/registry.js";
import type { RuntimeSource, RuntimeSources } from "./runtime-provenance.ts";
import type { SessionKeeps } from "./settings/runtime.ts";

const ORIGIN: Record<RuntimeSource, readonly [one: string, many: string]> = {
  "thread": ["this thread's own setting", "this thread's own settings"],
  "conversation": ["this conversation's own setting", "this conversation's own settings"],
  "conversation template": ["the conversation template's", "the conversation template's"],
  "gateway default": ["the gateway default", "the gateway default"],
  "harness default": ["the harness's own default", "the harness's own default"],
  "session": ["kept from this session's start", "kept from this session's start"],
  "this run": ["set for this run only", "set for this run only"],
  "skill": ["a skill's preferred model", "a skill's preferred model"],
  "failover": ["chosen by the gateway's recovery (no setting names it)", "chosen by the gateway's recovery (no setting names it)"],
};
const DEFAULT_OF: Record<SessionKeeps["from"], string> = { channel: "the conversation's default", gateway: "the gateway default" };

const harnessWords = (engine: string): string => {
  const harness = String((harnessOf as (engine: string) => string)(engine) || engine);
  return harness === engine ? `the harness (${engine})` : `the harness (${harness}, license ${engine})`;
};
const joined = (names: string[]): string => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]);

/**
 * Where each value comes from, in one sentence generated from `setBy` (never a second reading):
 * equal origins grouped, each setting named once, a group of one before a larger group (so the
 * origin that differs is said first), "all three" when they agree. `keeps` adds what a new
 * session here would start on, only when the engine is kept from the session's start.
 */
export function originsSentence(engine: string, setBy: RuntimeSources, keeps: SessionKeeps | null = null): string {
  const names: Record<keyof RuntimeSources, string> = { engine: harnessWords(engine), model: "the model", effort: "the effort" };
  const groups = new Map<RuntimeSource, (keyof RuntimeSources)[]>();
  for (const key of ["engine", "model", "effort"] as const) groups.set(setBy[key], [...(groups.get(setBy[key]) ?? []), key]);
  const said = (source: RuntimeSource, keys: (keyof RuntimeSources)[]): string => {
    const tail = source === "session" && keeps ? `, and a new session here would start on ${keeps.startsOn} (${DEFAULT_OF[keeps.from]})` : "";
    return `${joined(keys.map((key) => names[key]))} ${keys.length > 1 ? "are" : "is"} ${ORIGIN[source][keys.length > 1 ? 1 : 0]}${tail}`;
  };
  if (groups.size === 1) return `Where each comes from: all three are ${ORIGIN[setBy.engine][1]}.`;
  const ordered = [...groups].sort(([, a], [, b]) => a.length - b.length);
  return `Where each comes from: ${ordered.map(([source, keys]) => said(source, keys)).join("; ")}.`;
}

const SET_BY = "set_by is that sentence as data (session = kept because this thread's engine session started on it, not from the conversation or the gateway default; failover = the gateway's recovery chose it). "
  + "Asked what this thread runs on, say for each value whether it is this thread's own or inherited and from where, as that sentence says; list_settings is only for the full list or for changing something. ";
const NO_SET_BY = "Whether a value is this thread's own or inherited (conversation, gateway default): call list_settings. ";

export function runtimeIdentityPreamble({ engine, model, effort, fresh, setBy = null, keeps = null }: { engine: string; model: string; effort: string; fresh: boolean; setBy?: RuntimeSources | null; keeps?: SessionKeeps | null }): string {
  const facts = {
    engine,
    configured_model: model || null,
    configured_effort: effort || null,
    session: fresh ? "fresh" : "resumed",
    ...(setBy ? { set_by: setBy } : {}),
  };
  return `[Gateway runtime for THIS attempt: ${JSON.stringify(facts)}\n`
    + (setBy ? `${originsSentence(engine, setBy, keeps)} ` : "")
    + "Use these current facts instead of earlier runtime notes or generic model self-descriptions. "
    + "For engine/model questions, quote engine and configured_model exactly, identifying the model as configured. "
    + (setBy ? SET_BY : NO_SET_BY)
    + "This is the configured model selection, not a provider-reported model identity; aliases may resolve differently. "
    + "null means the harness default is not exposed at prompt construction: say unknown rather than guessing. "
    + "session is the gateway's fresh/resume choice for this attempt, not a claim about how much conversation history is present.]\n\n";
}
