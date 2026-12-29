// GPT-Live delegates text. Recognise runtime changes before ordinary work or navigation.
import { isValidModel } from "../../engines/model-shape.ts";
import { harnessListText, offeredHarnesses } from "../settings/runtime.ts";
import { normalizeUtterance } from "./delegation-router.ts";
import { isSpokenYes } from "./request-check.ts";

const ACTION = /^(?:(?:please|can you|could you|would you|will you|i want you to|i'd like to|let's) )*(?:change|set|switch|use|make|reset|raise|lower|increase|reduce|run) (.+)$/;
const SETTING = /^(?:(?:the|this|my|a|an|another|different|default|thread's|conversation's|channel's|reasoning|thinking|low|medium|high) )*(?:harness|engine|license|model|effort)\b/;
const TARGET = /^(?:this|the|our) (?:thread|conversation|channel)(?:'s)? (?:to|on|with|harness|engine|license|model|reasoning effort|effort)\b/;

export function asksForRuntimeChange(text: string): boolean {
  const target = ACTION.exec(normalizeUtterance(text))?.[1];
  if (!target) return false;
  if (TARGET.test(target)) return true;
  const setting = SETTING.exec(target);
  if (setting && /^(?:$| (?:to|from|of|for|on|in|back to|level|default)\b)/.test(target.slice(setting[0].length))) return true;
  const value = target.replace(/^(?:(?:the|a) )?(?:model|license|harness|engine) /, "");
  const name = value.replace(/^(?:over )?to /, "").replace(/ (?:here|(?:in|for|on) (?:this|the) (?:thread|conversation|channel))$/, "");
  const harness = name.replace(/ (?:this|the) (?:channel|conversation|thread)'s default$/, "");
  if (offeredHarnesses().some(id => harness === id || harness === harnessListText([id]).toLowerCase())) return true;
  if (name.includes("/")) return false;
  // ASR spells versions and separates display names ("Opus 5.6", "GPT-6.3 Astra").
  const [family, ...version] = name.split(" ");
  if (version.length && version.every(word => /^\d+$/.test(word)) && isValidModel(family)) return true;
  return isValidModel(name) || (/^[\w-]+(?: \d+)+(?: [a-z]+)?$/.test(name) && isValidModel(name.replace(/ /g, "-")));
}

interface Line { who: string; text: string; open?: boolean }
interface WaitingRequest {
  request: string;
  bound: object;
  ms: number;
  after?: Line;
  afterLength: number;
}

// Match the read-back and its answer within this exchange. A later unrelated yes must never
// revive an earlier refusal. A model's own claim of confirmation is never an answer.
export function settingsAnswer(transcript: Line[], held: WaitingRequest): "yes" | "other" | "waiting" {
  const index = held.after ? transcript.indexOf(held.after) : -1;
  if (held.after && index < 0) return "other";
  const later = transcript.slice(index + 1);
  let readBack = held.after?.who === "agent" ? held.after.text.slice(held.afterLength) : "";
  // The initial caller transcript may arrive after the delegation.
  if (!readBack) {
    while (later[0]?.who === "caller") later.shift();
  }
  while (later[0]?.who === "agent") readBack += later.shift()!.text;
  if (!later.length) return "waiting";
  const spoken = " " + normalizeUtterance(readBack) + " ";
  if (!spoken.includes(" " + normalizeUtterance(held.request) + " ")) return "other";
  let reply = "";
  while (later[0]?.who === "caller") {
    const line = later.shift()!;
    if (line.open) return "waiting";
    reply += line.text;
  }
  return isSpokenYes(reply) && later.every(line => line.who !== "caller") ? "yes" : "other";
}
