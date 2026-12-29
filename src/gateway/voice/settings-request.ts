// GPT-Live delegates text. Recognise runtime changes before ordinary work or navigation.
import { isValidModel } from "../../engines/model-shape.ts";
import { normalizeUtterance } from "./delegation-router.ts";
import { isSpokenYes } from "./request-check.ts";

const ACTION = /^(?:(?:please|can you|could you|would you|will you|i want you to|i'd like to|let's) )*(?:change|set|switch|use|make|reset|raise|lower|increase|reduce|run) (.+)$/;
const SETTING = /^(?:(?:the|this|my|a|an|another|different|default|thread's|conversation's|channel's|reasoning|thinking|low|medium|high) )*(?:harness|engine|license|model|effort)\b/;
const TARGET = /^(?:this|the|our) (?:thread|conversation|channel)(?:'s)? (?:to|on|with|harness|engine|license|model|effort)\b/;

export function asksForRuntimeChange(text: string): boolean {
  const target = ACTION.exec(normalizeUtterance(text))?.[1];
  if (!target) return false;
  if (SETTING.test(target) || TARGET.test(target)) return true;
  const name = target.replace(/^(?:over )?to /, "").replace(/ (?:here|(?:in|for|on) (?:this|the) (?:thread|conversation|channel))$/, "");
  return isValidModel(name) || isValidModel(name.replace(/ /g, "-"));
}

interface Line { who: string; text: string }
export interface WaitingRequest {
  request: string;
  bound: object;
  ms: number;
  after?: Line;
  afterLength: number;
}

// Match the read-back and its answer within this exchange. A later unrelated yes must never
// revive an earlier refusal. A model's own claim of confirmation is never an answer.
export function heardSettingsYes(transcript: Line[], held: WaitingRequest): boolean {
  const index = held.after ? transcript.indexOf(held.after) : -1;
  if (held.after && index < 0) return false;
  const later = transcript.slice(index + 1);
  let readBack = held.after?.who === "agent" ? held.after.text.slice(held.afterLength) : "";
  while (later[0]?.who === "agent") readBack += later.shift()!.text;
  return normalizeUtterance(readBack).includes(normalizeUtterance(held.request))
    && later[0]?.who === "caller" && isSpokenYes(later[0].text)
    && later.slice(1).every(line => line.who !== "caller");
}
