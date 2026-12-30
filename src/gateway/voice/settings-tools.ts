// The voice agent's door to the settings layer (../settings/): `read_settings` and
// `change_setting`, for the thread a call is in and for the default of the conversation it is in
// (`scope`: thread or conversation; at the top level of a conversation, where no thread is open,
// only the conversation's default, whichever scope the model sends: EVERY answer there starts with
// one sentence, to be said as given, that there is no thread here and whose default a change
// would apply to, the conversation named). Today those are what a thread or a conversation runs on:
// harness, license, model and effort. Who may change either is the layer's one rule, the same
// on every door. Only the Gemini voice has tools; GPT-Live has none, so a
// caller's request there goes to the channel agent as a task, whose own `change_setting` tool
// (src/mcp/tools/settings.ts) changes the thread.
//
// This file is a DOOR and decides nothing about a setting. It hands the layer
//   - who is acting: the account the caller holds in the conversation the call is in, as the
//     conversation service admitted it when the call moved there;
//   - its admission: that same admission, asked again from nothing (and again by the layer
//     directly before it writes);
//   - its surface: shared (the thread's people do not hear the call), with one line posted in
//     the thread after a change.
// No turn is dispatched and the layer is handed no lane: a change is accepted while the thread
// works, and the running request finishes on what it started with.
//
// What IS decided here is that a spoken change is never made on the voice model's word alone.
// The model has no `confirmed` argument to set. The first call only prepares: the layer says
// what would change, the plan is held, and the answer is a sentence to read to the caller. The
// change is made by a second call with the same setting and value, and only when
//   - the call is still in the very conversation the plan was prepared in,
//   - the plan is younger than two minutes and no other tool was called in between,
//   - and the caller's own words are a yes: the newest thing the gateway's transcript holds from
//     the caller, heard after the voice spoke again once the plan was prepared. Never a word from
//     before the read-back (the end of the caller's request, arriving late, joins the line it
//     belongs to), and never text the voice read from a thread: only what the voice service
//     recognised from the caller's microphone is a caller line. A yes is a plain yes in the
//     languages ./request-check.ts knows (isSpokenYes); any other answer drops the plan.
// The plan is used once, and it is the layer that commits it: with the door's admission asked
// again, and refused as stale when anything the thread holds is no longer what the plan was made
// on. A plan waits here for up to two minutes, so it is prepared on ALL the rows the layer
// reported as stored (its `expected`), an effort alone included: the layer by itself would write
// that one beside whatever model the thread holds by then.
import { doorRuleOf } from "../settings/authority.ts";
import { NOT_BY_VOICE } from "../settings/personal.ts";
import { SETTINGS, type SettingsRegistry } from "../settings/registry.ts";
import { harnessListText, offeredHarnesses, runtimeSummaryText } from "../settings/runtime.ts";
import * as settingsService from "../settings/service.ts";
import type { DoorContext, PreparedChange, SettingOption, SettingTarget, SettingView } from "../settings/types.ts";
import { SPOKEN_YES_EXAMPLES, isSpokenYes } from "./request-check.ts";

type Answer = Record<string, unknown>;
/** What this door reads of a live call (./calls.js). */
export interface VoiceSettingsCall {
  ending?: boolean;
  bound: VoiceBinding | null;
  transcript: Line[];
  /** The plan waiting for the caller's yes. Only this file writes it. */
  heldSetting?: HeldSetting | null;
  /** One answer per tool call id, so a redelivered call never prepares or commits twice. */
  settingAnswers?: Map<string, Promise<Answer>>;
}
interface Line { who: string; text: string; open?: boolean; partial?: boolean }
interface VoiceBinding { actor: { userId: string }; channelId: string; slug: string; threadTs: string; channelName?: string; title?: string }
interface HeldSetting {
  plan: PreparedChange;
  /** The exact binding the plan was prepared in: a call that moved holds another object. */
  bound: VoiceBinding;
  scope: VoiceScope;
  asked: string;
  ms: number;
  /** The last line the transcript held when the plan was prepared (null when it was empty), and how long it was. */
  after: Line | null;
  afterLength: number;
}
export interface VoiceSettingsOptions {
  /** The call's own admission to the conversation it is in, asked again; throws when it no longer holds. */
  admit(call: VoiceSettingsCall, bound: VoiceBinding): Promise<{ actor: { userId: string } }>;
  settings?: Pick<settingsService.SettingsService, "describeSettings" | "settingOptions" | "prepareSettingsChange">;
  registry?: SettingsRegistry;
  now?: () => number;
  /** How long a second call waits for the caller's answer to reach the transcript. */
  waitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export const SETTING_PLAN_TTL_MS = 2 * 60_000;
const MAX_ANSWERS_PER_CALL = 40;
const NOT_IN_CONVERSATION = "The call is not in a conversation yet. Switch to one first (list_conversations, then switch_conversation).";
/**
 * The one sentence every answer starts with while the call has no thread (QA VOICE-SETTINGS-10):
 * both facts in one breath, the conversation named bare. It used to be added only when the model
 * asked about the thread, while the voice's rule told it to ask about the conversation there; and
 * a name in parentheses was the part a live voice left out when it spoke.
 */
export const NOT_IN_A_THREAD = (name: string): string => `There is no thread here, so a change would apply to the default of ${name || "this conversation"}.`;
const NO_ACCESS = "You no longer have access to this conversation.";
const NOT_HEARD = "I did not hear the caller say yes. Nothing was changed. Ask them again, wait for their answer, then call change_setting again with the same setting and value.";
const NOT_A_YES = `The caller did not say yes, so nothing was changed. The gateway acts only on a plain yes in the caller's own words (for example: ${SPOKEN_YES_EXAMPLES}), with nothing else in the answer. If they still want the change, call change_setting again with what they asked for, and ask them to answer with just a yes.`;
const EXPIRED = "That change was no longer waiting for an answer (the call moved, something else happened in between, or two minutes passed). Nothing was changed.";

type VoiceScope = "thread" | "channel";
/** The scope as the voice names it: the layer's `channel` is "conversation" to a caller. */
const SCOPE_WORDS: Record<VoiceScope, string> = { thread: "thread", channel: "conversation" };
/** The settings a caller can change by voice at a scope: every one whose voice door is not shut there. */
export function voiceSettingKeys(registry: SettingsRegistry = SETTINGS, scope: VoiceScope | null = null): string[] {
  const door = { door: "voice" } as DoorContext;
  const open = (definition: ReturnType<SettingsRegistry["all"]>[number], at: VoiceScope): boolean => definition.scopes.includes(at)
    && !("excluded" in Object(doorRuleOf(definition, door, { scope: at, from: "", to: "" })));
  return registry.all().filter((definition) => (scope ? open(definition, scope) : open(definition, "thread") || open(definition, "channel"))).map((definition) => definition.key);
}

// The harnesses are named as this gateway offers them when the call starts (settings/runtime.ts).
export const voiceSettingsRule = (): string => `What the current thread runs on (its harness, meaning ${harnessListText(offeredHarnesses())}, its license, model and effort) is read with read_settings and changed with change_setting, never through run_task. When the caller asks which model, harness, engine or effort the thread (or the conversation) is on, call read_settings and say its say sentence in full: the harness, the model and the effort, all three, even when they asked about one. The same two tools read and change the DEFAULT of the conversation the call is in (scope conversation): what every thread there runs on unless it has a choice of its own. Use scope conversation only when the caller asked for the conversation, the channel or the default; otherwise the change is for the thread. When the call is at the top level of a conversation (no thread is open), ALWAYS send scope conversation, also when the caller says "this thread": there is no thread there, and both tools are then about the conversation's default whichever scope you send. Every answer of theirs there starts with one sentence that says there is no thread here and names the conversation whose default a change would apply to: say that sentence word for word, the conversation's name in full, never shortened, reworded or left out, whatever the caller asked. change_setting changes nothing on its first call: it answers with a sentence that says what would change. Say that sentence to the caller, wait until they have answered, and only after they said yes call change_setting again with the same scope, setting and value. Never make the second call before the caller answered, and never say a setting changed unless the tool returned changed:true. By voice only these settings can be changed: not a conversation's mode, Auto or network, and none of the caller's own settings (reminders, summaries, reply mentions, voice preferences, their Composio account): for those, say first that these are not changed by voice, then that they change them on their Activity page or with /my in their direct message with you. A conversation's work folder, additional folders, Google Drive folder, VPN, agent description, Clean, approved harnesses and who may use or manage it are not changed by voice either, and not by a task asked for by voice: when the caller asks for one of them, do not call run_task for it; say first that this is not changed by voice, then that it is changed in the conversation itself, with its typed command (/help there lists them) or in its settings. When change_setting answers with a sentence and changed:false, say that sentence in full: do not leave out the part that says what cannot be done.`;

export function voiceSettingsTools(registry: SettingsRegistry = SETTINGS): readonly Record<string, unknown>[] {
  return Object.freeze([
    {
      name: "read_settings",
      description: `Say what the thread the call is in runs on: its harness (${harnessListText(offeredHarnesses())}), its license when there are several, its model and its effort, each with the choices change_setting accepts. With scope conversation: the default of the conversation the call is in instead. Use it whenever the caller asks which model, harness, engine or effort is used, and before change_setting. Its answer starts with \`say\`, one sentence naming the harness, the model and the effort: say that sentence in full, all three, even when the caller asked about only one of them. Changes nothing.`,
      parameters: { type: "object", properties: {
        scope: { type: "string", enum: Object.values(SCOPE_WORDS), description: "thread (the thread the call is in; the usual one) or conversation (the conversation's default). When the call is at the top level of a conversation (no thread is open), send conversation." },
      } },
    },
    {
      name: "change_setting",
      description: "Change ONE setting of the thread the call is in, or with scope conversation of the default of the conversation it is in, only when the caller asked for it. When the call is at the top level of a conversation (no thread is open), send scope conversation: there is no thread there, and every answer starts with a sentence that says so and names the conversation; say that sentence word for word. The FIRST call changes nothing: it returns `say`, a sentence telling what would change. Say it to the caller and wait for their answer. After they said yes, call change_setting AGAIN with the same scope, setting and value: that call makes the change (changed:true). The value `default` removes the thread's own choice so it follows the conversation again (for a conversation: so it follows the gateway default again). To move to another harness and one of its models, change the harness first, then the model.",
      parameters: { type: "object", properties: {
        scope: { type: "string", enum: Object.values(SCOPE_WORDS), description: "thread (the thread the call is in; the usual one) or conversation (the default every thread of the conversation follows unless it has its own choice). When the call is at the top level of a conversation (no thread is open), send conversation." },
        setting: { type: "string", enum: voiceSettingKeys(registry), description: `Which setting: runtime.harness (${harnessListText(offeredHarnesses())}), runtime.license, runtime.model or runtime.effort.` },
        value: { type: "string", description: `The new value as the caller said it or as read_settings lists it (a model or license name, an effort level, ${offeredHarnesses().join(" or ")}), or default.` },
      }, required: ["setting", "value"] },
    },
  ]);
}

const plain = (text: unknown): string => String(text ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
// `none` is not among them: it is an effort level of one harness, and where it is not offered the layer says so.
const DEFAULT_WORDS = new Set(["default", "thedefault", "conversationdefault", "theconversationdefault", "theconversationsdefault"]);
/** What the caller named, as one of the listed choices when it is one; otherwise as it was said (the layer judges it). */
function chosenValue(said: string, options: readonly SettingOption[]): string {
  const wanted = plain(said);
  if (!wanted) return "default";
  // A listed choice is that choice, before any word is read as something else.
  const exact = options.filter((option) => plain(option.value) === wanted || plain(option.label) === wanted);
  if (exact.length) return exact[0].value;
  if (DEFAULT_WORDS.has(wanted)) return "default";
  // A word the layer reads itself (every license of the harness).
  if (wanted === "any") return "any";
  const partial = options.filter((option) => plain(option.value).includes(wanted) || plain(option.label).includes(wanted));
  return partial.length === 1 ? partial[0].value : said.trim();
}

export function createVoiceSettings(options: VoiceSettingsOptions) {
  const settings = options.settings || settingsService;
  const now = options.now || Date.now;
  const waitMs = options.waitMs ?? 1500;
  const sleep = options.sleep || ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); }));

  const targetOf = (bound: VoiceBinding): SettingTarget => ({ channelId: bound.channelId, slug: bound.slug, sessionKey: bound.threadTs });
  function doorOf(call: VoiceSettingsCall, bound: VoiceBinding): DoorContext {
    return {
      door: "voice", source: "voice", surface: "shared", announce: true,
      actor: { accountId: bound.actor.userId, principal: "person", trusted: true },
      admission: async () => {
        // The call itself must still be here: a call that ended or moved proves nothing.
        if (call.ending || call.bound !== bound) throw new Error(NO_ACCESS);
        let admitted: { actor: { userId: string } };
        try { admitted = await options.admit(call, bound); } catch { throw new Error(NO_ACCESS); }
        if (admitted.actor.userId !== bound.actor.userId || call.ending || call.bound !== bound) throw new Error(NO_ACCESS);
      },
    };
  }
  /**
   * The scope a tool call is about: the one it named, else the thread the call is in, else (at
   * the top level of a conversation) the conversation's default. Or why there is none.
   */
  // At the top level a thread named (the model's usual scope, or the caller's "this thread") is
  // not a dead end: there is no thread, so either word means the conversation's default. That
  // default is what is then read back, held and, on the caller's yes, changed.
  function scopeOf(call: VoiceSettingsCall, named: unknown): { scope: VoiceScope } | { missing: string } {
    if (!call.bound) return { missing: NOT_IN_CONVERSATION };
    const word = typeof named === "string" ? plain(named) : "";
    if (word && word !== "thread" && word !== "conversation" && word !== "channel") return { missing: "The scope is thread or conversation." };
    if (!call.bound.threadTs) return { scope: "channel" };
    return { scope: word ? (word === "thread" ? "thread" : "channel") : "thread" };
  }
  /** The binding of a call that is at the top level of a conversation (no thread), else null. */
  const topLevelOf = (call: VoiceSettingsCall): VoiceBinding | null => (call.bound && !call.bound.threadTs ? call.bound : null);
  /**
   * Every answer given while the call has no thread starts with NOT_IN_A_THREAD, whichever scope
   * the model sent and whatever the answer is: the fact belongs to the call, not to the model's
   * choice of words. `top` is the binding the tool call was made in.
   */
  function spokenAt(top: VoiceBinding | null, answer: Answer): Answer {
    if (!top) return answer;
    const sentence = NOT_IN_A_THREAD(top.channelName || "");
    const key = typeof answer.say === "string" || typeof answer.error !== "string" ? "say" : "error";
    const text = String(answer[key] ?? "");
    return { ...answer, [key]: text.startsWith(sentence) ? text : [sentence, text].filter(Boolean).join(" ") };
  }
  /** The conversation the call is in, as a read-back names it. */
  const conversationWords = (bound: VoiceBinding): string => (bound.channelName ? `this conversation (${bound.channelName})` : "this conversation");
  /**
   * What a change of the conversation's default says before the layer's own read-back, from
   * inside a thread. At the top level NOT_IN_A_THREAD already says it, naming the conversation.
   */
  const defaultLead = (bound: VoiceBinding): string => (bound.threadTs ? `This changes the default of ${conversationWords(bound)}, which its threads follow unless they have a choice of their own. ` : "");
  const WHAT: Record<VoiceScope, { here: string; none: string; note: string; changed: string; same: string; applies: string }> = {
    thread: {
      here: "this thread", none: "No setting of this thread can be read by voice.",
      note: "These are the settings of this one thread. To change one, call change_setting with its setting and the value; `default` makes the thread follow the conversation again.",
      changed: "Changed for this thread", same: "this thread already uses that",
      applies: "It applies from the next message in this thread; a request that is running finishes on what it started with.",
    },
    channel: {
      here: "this conversation", none: "No default of this conversation can be read by voice.",
      note: "These are the conversation's defaults: every thread without a choice of its own follows them. To change one, call change_setting with scope conversation, its setting and the value; `default` makes the conversation follow the gateway default again.",
      changed: "Changed for this conversation", same: "this conversation already uses that as its default",
      applies: "It applies from the next message; a request that is running finishes on what it started with. Another thread with a choice of its own keeps it.",
    },
  };
  const choices = (view: SettingView): string[] => (view.options || []).map((option) => (option.label && option.label !== option.value ? `${option.label} (${option.value})` : option.value));

  async function read(call: VoiceSettingsCall, args?: { scope?: unknown } | null): Promise<Answer> {
    const top = topLevelOf(call);
    return spokenAt(top, await readAnswer(call, args));
  }
  async function readAnswer(call: VoiceSettingsCall, args?: { scope?: unknown } | null): Promise<Answer> {
    const at = scopeOf(call, args?.scope);
    if ("missing" in at) return { error: at.missing };
    const bound = call.bound!, scope = at.scope;
    let views: SettingView[];
    try {
      views = await settings.describeSettings(targetOf(bound), doorOf(call, bound), { scope });
    } catch (error) {
      if (error instanceof settingsService.SettingsReadRefused) return { error: error.refusal.text };
      throw error;
    }
    // A setting that lists no choice has nothing to choose here (the license of a harness with one license).
    const shown = views.filter((view) => !(view.options && !view.options.length));
    if (!shown.length) return { error: WHAT[scope].none };
    // The sentence to say: all three, as the Activity page's Settings panel shows them. A model
    // handed only the per-setting lines said the model and dropped a harness given as its id and
    // an effort given as "default" (QA VOICE-SETTINGS-01).
    const say = runtimeSummaryText(views, scope);
    return {
      ...(say ? { say } : {}),
      conversation: bound.channelName || "", ...(scope === "thread" && bound.title ? { title: bound.title } : {}), scope: SCOPE_WORDS[scope],
      settings: shown.map((view) => ({ setting: view.key, now: view.said, ...(choices(view).length ? { choices: choices(view) } : {}), ...(view.editable ? {} : { notChangeable: view.reason }) })),
      note: WHAT[scope].note,
    };
  }

  /**
   * The caller's answer to the read-back: their newest line after the voice spoke again once the
   * plan was prepared. "none" while there is no such line; "unsettled" while that line is still
   * being recognised and is not a yes yet; "lost" when the transcript no longer holds the place.
   */
  function answerSince(call: VoiceSettingsCall, held: HeldSetting): "yes" | "other" | "unsettled" | "none" | "lost" {
    const from = held.after ? call.transcript.indexOf(held.after) : -1;
    if (held.after && from < 0) return "lost";
    const later = call.transcript.slice(from + 1);
    // The voice went on with the line it was on, or began a new one.
    const spokeOn = held.after?.who === "agent" && String(held.after.text || "").length > held.afterLength;
    const spoke = spokeOn ? 0 : later.findIndex((row) => row.who === "agent" && String(row.text || "").trim());
    if (spoke < 0) return "none";
    const newest = later.slice(spoke).filter((row) => row.who === "caller" && String(row.text || "").trim()).at(-1);
    if (!newest) return "none";
    if (newest.partial) return "unsettled";
    return isSpokenYes(newest.text) ? "yes" : newest.open ? "unsettled" : "other";
  }

  async function prepare(call: VoiceSettingsCall, bound: VoiceBinding, scope: VoiceScope, key: string, said: string, asked: string): Promise<Answer> {
    call.heldSetting = null;
    const door = doorOf(call, bound), target = targetOf(bound);
    const answer = (text: string): Answer => ({ changed: false, say: text });
    let listed: SettingOption[] = [];
    try { listed = await settings.settingOptions(key, scope, target, door); } catch (error) {
      if (error instanceof settingsService.SettingsReadRefused) return answer(error.refusal.text);
      throw error;
    }
    const request = { target, scope, changes: [{ key, value: chosenValue(said, listed) }] };
    let prepared = await settings.prepareSettingsChange(request, door);
    // The plan that is held is one made on everything the thread (or the conversation) holds
    // now: whatever moves before the caller's yes makes the layer refuse it as stale.
    // A conversation's default asked for from inside a thread applies to that thread too (the
    // layer's rule): the plan is held also when only the thread's own choice would go.
    const moves = (plan: PreparedChange): boolean => Boolean(plan.outcomes.length || plan.session);
    if (!("refusal" in prepared) && moves(prepared)) prepared = await settings.prepareSettingsChange({ ...request, expected: prepared.expected }, door);
    if ("refusal" in prepared) return answer(prepared.refusal.text);
    if (!moves(prepared)) return answer(`Nothing would change: ${WHAT[scope].same}.`);
    if (call.ending || call.bound !== bound) return { changed: false, say: EXPIRED };
    const last = call.transcript.at(-1) || null;
    call.heldSetting = { plan: prepared, bound, scope, asked, ms: now(), after: last, afterLength: String(last?.text || "").length };
    // A conversation's default is always read back with the conversation named, so a caller's
    // yes is to "this conversation's default", never to a thread they may think they are in.
    const readBack = scope === "channel" ? `${defaultLead(bound)}${prepared.readBack}` : prepared.readBack;
    return { changed: false, awaitingYes: true, say: readBack,
      note: `Nothing was changed yet. Say this to the caller as a question and wait for their answer. Only after they said yes, call change_setting again with the same setting and value${scope === "channel" ? " and scope conversation" : ""}.` };
  }

  async function confirm(call: VoiceSettingsCall, held: HeldSetting): Promise<Answer> {
    const current = () => call.heldSetting === held && !call.ending && call.bound === held.bound && now() - held.ms < SETTING_PLAN_TTL_MS;
    if (!current()) { if (call.heldSetting === held) call.heldSetting = null; return { changed: false, say: EXPIRED }; }
    // The caller's answer may reach the transcript a moment after the voice acted on it, a piece at a time.
    let heard = answerSince(call, held);
    for (let waited = 0; (heard === "none" || heard === "unsettled") && waited < waitMs; waited += 100) {
      await sleep(100);
      if (!current()) { if (call.heldSetting === held) call.heldSetting = null; return { changed: false, say: EXPIRED }; }
      heard = answerSince(call, held);
    }
    if (heard === "none") return { changed: false, awaitingYes: true, say: NOT_HEARD };
    // Used once, whatever comes of it.
    call.heldSetting = null;
    if (heard !== "yes") return { changed: false, say: heard === "lost" ? EXPIRED : NOT_A_YES };
    const result = await held.plan.commit();
    if (!result.ok) return { changed: false, say: `${result.refusal.text} Nothing was changed.` };
    const what = WHAT[held.scope];
    if (!result.changed.length && !result.session) return { changed: false, say: [`Nothing changed: ${what.same}.`, ...result.notes].join(" ") };
    // When the thread was working the layer says so itself, in `notes`; so it does what the
    // change did to the thread it was made from, also when the default itself stayed as it was.
    return { changed: true, say: [result.changed.length ? `${what.changed}: ${result.changed.map((outcome) => outcome.said).join("; ")}.` : `The conversation’s default stays as it was.`, ...result.notes,
      ...(result.working ? [] : [what.applies])].join(" ") };
  }

  async function change(call: VoiceSettingsCall, args: { scope?: unknown; setting?: unknown; value?: unknown } | null | undefined): Promise<Answer> {
    const at = scopeOf(call, args?.scope);
    if ("missing" in at) { call.heldSetting = null; return { changed: false, say: at.missing }; }
    const key = typeof args?.setting === "string" ? args.setting.trim() : "", said = typeof args?.value === "string" ? args.value : "";
    if (!key || !said.trim()) { call.heldSetting = null; return { changed: false, say: "Say which setting to change and to what." }; }
    // A person's own settings are never changed by voice (src/gateway/settings/personal.ts).
    if (key.startsWith("personal.")) { call.heldSetting = null; return { changed: false, say: NOT_BY_VOICE }; }
    // The scope is part of what was asked: a yes to a thread's change never confirms the conversation's.
    // At the top level both words mean the conversation's default (there is no thread), which
    // the read-back named: the second call matches the plan whichever of the two it sends.
    const asked = `${at.scope}\n${key}\n${plain(said)}`;
    const held = call.heldSetting;
    return held && held.asked === asked ? confirm(call, held) : prepare(call, call.bound!, at.scope, key, said, asked);
  }

  return {
    /** True for the two tools of this door. */
    handles: (name: string): boolean => name === "read_settings" || name === "change_setting",
    /** Any other tool call ends a wait for the caller's yes. */
    forget(call: VoiceSettingsCall): void { call.heldSetting = null; },
    read,
    /** One answer per tool call id: a call the voice service delivers twice is answered once. */
    change(call: VoiceSettingsCall, id: unknown, args: { scope?: unknown; setting?: unknown; value?: unknown } | null | undefined): Promise<Answer> {
      if (typeof id !== "string" || !id) return Promise.resolve({ changed: false, say: "A settings change needs its tool call id." });
      const answers = call.settingAnswers || (call.settingAnswers = new Map());
      if (!answers.has(id)) {
        // Only a recent call is ever delivered again: the oldest answer makes room.
        if (answers.size >= MAX_ANSWERS_PER_CALL) answers.delete(answers.keys().next().value as string);
        const top = topLevelOf(call);
        answers.set(id, change(call, args).catch((error: unknown) => ({ changed: false, say: `The setting could not be changed: ${String((error as Error)?.message || "the gateway failed").slice(0, 200)}` }))
          .then((answer) => spokenAt(top, answer)));
      }
      return answers.get(id)!;
    },
  };
}
