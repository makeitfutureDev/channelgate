// These are spawn facts, not the provider's later response metadata. Deliver them per attempt,
// never in a shared channel instruction file: concurrent threads can select different models,
// a retry can change the model, and healing/failover can change session state or the engine.
// `setBy` is where each value comes from (./runtime-provenance.ts, the settings layer's own read),
// so "is this the thread's own or inherited?" needs no tool call.
import type { RuntimeSources } from "./runtime-provenance.ts";

const SET_BY = "set_by says where each value comes from: thread = this thread's own setting; conversation, conversation template, gateway default, harness default = inherited from that level; "
  + "session = kept because this thread's engine session started on it (not from the conversation or the gateway default); this run = a per-run override; skill = a skill's preferred model; failover = the gateway's recovery chose it, no setting names it. "
  + "Asked what this thread runs on, say for each value whether it is this thread's own or inherited and from where, from set_by; list_settings is only for the full list or for changing something. ";
const NO_SET_BY = "Whether a value is this thread's own or inherited (conversation, gateway default): call list_settings. ";

export function runtimeIdentityPreamble({ engine, model, effort, fresh, setBy = null }: { engine: string; model: string; effort: string; fresh: boolean; setBy?: RuntimeSources | null }): string {
  const facts = {
    engine,
    configured_model: model || null,
    configured_effort: effort || null,
    session: fresh ? "fresh" : "resumed",
    ...(setBy ? { set_by: setBy } : {}),
  };
  return `[Gateway runtime for THIS attempt: ${JSON.stringify(facts)}\n`
    + "Use these current facts instead of earlier runtime notes or generic model self-descriptions. "
    + "For engine/model questions, quote engine and configured_model exactly, identifying the model as configured. "
    + (setBy ? SET_BY : NO_SET_BY)
    + "This is the configured model selection, not a provider-reported model identity; aliases may resolve differently. "
    + "null means the harness default is not exposed at prompt construction: say unknown rather than guessing. "
    + "session is the gateway's fresh/resume choice for this attempt, not a claim about how much conversation history is present.]\n\n";
}
