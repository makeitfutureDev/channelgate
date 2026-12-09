// Settings → Voice calls: how the agent talks to the person on a call, and muting by voice. Two
// forms, so saving one never touches the other (the mute form resends the preferences as stored).
// The text fields carry no browser length limit: a paste over it would be cut without a word and
// the cut text saved over the stored value. The server refuses an over-limit value in words and
// keeps what is stored; each field's hint says its limit.
// The style, patience, provider and task-speed choices, and whether each choice may be changed
// here, are the settings layer's answer (`settings`): a provider the gateway has not set up is not
// offered, and one the person chose before stays shown as their current choice. An answer from an
// older server, without `settings`, is drawn from its closed sets as before.
import type { UserSettings, VoiceSettings } from "../../contracts/settings.ts";
import { heldReason, settingView } from "./general.ts";
import { card, copy, drafted, field, form, input, select, type Section, value } from "./parts.ts";

const STYLE_LABELS: Readonly<Record<string, string>> = {
  brief: "Brief — short answers, gets on with it",
  conversational: "Conversational — a little more, elaborates when asked",
  "thinking-partner": "Thinking partner — listens while you think aloud, asks one question at a time",
};
const PATIENCE_LABELS: Readonly<Record<string, string>> = { quick: "Quick — answers as soon as you stop", normal: "Normal", patient: "Patient — waits through your pauses" };
const PROVIDER_NAMES: Readonly<Record<string, string>> = { gemini: "Gemini", chatgpt: "ChatGPT" };
const SPEED_LABELS: Readonly<Record<string, string>> = {
  normal: "Normal — the agent thinks as hard as it does on typed messages",
  quick: "Quick — the agent answers spoken tasks with low reasoning effort",
};

const DEFAULTS: VoiceSettings = {
  language: "", style: "brief", patience: "normal", instructions: "", provider: "", taskSpeed: "normal",
  styles: ["brief", "conversational", "thinking-partner"], patience_options: ["quick", "normal", "patient"], limits: { language: 60, instructions: 2000 },
};

const voiceOf = (stored: VoiceSettings | undefined): VoiceSettings => ({ ...DEFAULTS, ...(stored ?? {}), limits: { ...DEFAULTS.limits, ...(stored?.limits ?? {}) } });

// The layer's key of each choice on the preferences form, by field name.
const KEYS = { style: "personal.voice.style", patience: "personal.voice.patience", provider: "personal.voice.provider", taskSpeed: "personal.voice.taskSpeed", voiceCommands: "personal.voice.commands" } as const;
type Choice = Exclude<keyof typeof KEYS, "voiceCommands">;

// A choice's values as the layer lists them (the gateway default's "default" is the form's ""), and
// the labels with a stored value the person could not choose again marked as their current one;
// null in an older answer.
function layerChoices(data: UserSettings, name: Choice, labels: Readonly<Record<string, string>>): { values: string[]; labels: Record<string, string> } | null {
  const options = settingView(data, KEYS[name])?.options;
  if (!Array.isArray(options)) return null;
  const values: string[] = [], named: Record<string, string> = { ...labels };
  for (const option of options) {
    if (typeof option?.value !== "string") continue;
    const id = name === "provider" && option.value === "default" ? "" : option.value;
    values.push(id);
    if (option.locked) named[id] = `${Object.hasOwn(labels, id) ? labels[id] : option.label || id} (current, no longer offered)`;
  }
  return { values, labels: named };
}

// What a field sends: as typed, unless the layer holds it, when the stored value goes back unchanged
// (a disabled field is not in the submitted form).
const sentOr = (data: UserSettings | null, name: keyof typeof KEYS, typed: string, stored: string): string => (heldReason(data, KEYS[name]) ? stored : typed);

export const voice: Section = {
  view({ data, state, boot, locked }) {
    const v = voiceOf(data.voice);
    const prefs = card("How the agent talks to you on a call", "Your voice calls only. Saved to your account; your next call uses it. The voice always knows who you are, which conversations you have open and what you did on recent calls.");
    if (!boot.features.voiceCalls) prefs.append(copy("Voice calls are not enabled on this gateway yet; an administrator turns them on under Settings → Calls. Your preferences are kept for when they are."));
    if (v.minutes?.text) prefs.append(copy(`ChatGPT voice on this gateway's plan: ${v.minutes.text}. Minutes used in the ChatGPT apps on the same plan are not counted here.`));
    const providers = v.providers ?? { gemini: true, chatgpt: false, defaultProvider: "gemini" };
    const providerLabels: Record<string, string> = {
      "": `Gateway default (${PROVIDER_NAMES[providers.defaultProvider] ?? "Gemini"})`,
      gemini: "Gemini — works everywhere, including the iPhone app",
      chatgpt: "ChatGPT (GPT-Live) — on the organization's ChatGPT plan; needs a browser with WebRTC",
    };
    // The layer's choices; an older answer's closed sets (and, for the provider, those turned on).
    const styles = layerChoices(data, "style", STYLE_LABELS) ?? { values: v.styles, labels: STYLE_LABELS };
    const patience = layerChoices(data, "patience", PATIENCE_LABELS) ?? { values: v.patience_options, labels: PATIENCE_LABELS };
    const provider = layerChoices(data, "provider", providerLabels)
      ?? { values: ["", ...["gemini", "chatgpt"].filter(id => providers[id as "gemini" | "chatgpt"] || v.provider === id)], labels: providerLabels };
    const speeds = layerChoices(data, "taskSpeed", SPEED_LABELS) ?? { values: v.task_speeds ?? ["normal", "quick"], labels: SPEED_LABELS };
    // A choice the layer holds is disabled, with its words in place of the field's own hint.
    const held = (name: keyof typeof KEYS) => heldReason(data, KEYS[name]);
    const hint = (name: keyof typeof KEYS, own = "") => held(name) || own;
    const at = (name: string, fallback: string) => drafted(state, "voice", name, fallback);
    prefs.append(form("voice", "prefs", [
      field("Language", input("language", { value: at("language", v.language), max: null, placeholder: "e.g. Romanian, English", disabled: locked }), `Leave empty and it follows whatever language you speak. Up to ${v.limits.language} characters.`),
      field("Style", select("style", styles.values, at("style", v.style), styles.labels, { disabled: locked || Boolean(held("style")) }), hint("style")),
      field("Patience", select("patience", patience.values, at("patience", v.patience), patience.labels, { disabled: locked || Boolean(held("patience")) }), hint("patience", "How long it waits after you stop talking before it answers.")),
      field("Voice engine", select("provider", provider.values, at("provider", v.provider || ""), provider.labels, { disabled: locked || Boolean(held("provider")) }), hint("provider", "Which voice answers your calls. With ChatGPT, audio goes straight between your browser and OpenAI; the iPhone app always uses Gemini.")),
      field("Task speed", select("taskSpeed", speeds.values, at("taskSpeed", v.taskSpeed || "normal"), speeds.labels, { disabled: locked || Boolean(held("taskSpeed")) }), hint("taskSpeed", "How hard the channel agent thinks on tasks you ask for on a call. Typed messages are unaffected.")),
      field("Your instructions", input("instructions", { multiline: true, value: at("instructions", v.instructions), max: null, placeholder: "e.g. Call me Tibi. Confirm before starting anything that touches production. Keep summaries to one sentence.", disabled: locked }), `Free text the voice reads at the start of every call, after the gateway's own rules. Up to ${v.limits.instructions.toLocaleString("en-US")} characters.`),
    ], "Save", "voice-save", { locked, state }));

    // Mute and unmute by saying so: a separate card and form.
    const defaults = v.defaultPhrases ?? { mute: ["mute"], unmute: ["unmute"] };
    const commands = card("Mute by voice", `Say only “mute” on a call and your microphone mutes; say “unmute” and it opens again. The phrase must be all you say, so “mute the alerts in sales” is still a request. Built in: ${defaults.mute.join(", ")} · ${defaults.unmute.join(", ")}.`,
      v.unmuteListener === false
        ? copy("Unmute by voice needs the gateway's local speech listener, which is not installed (an administrator runs npm run whisper:install). Until then a voice mute is lifted with the Unmute button.")
        : copy("While you are muted by voice the voice service hears nothing: your audio goes only to this gateway, which checks short phrases on its own server for the unmute words and discards the audio. The Mute button stays a full mute — nothing leaves your device and only the button unmutes."));
    const limit = v.limits.phrases ?? 400;
    const mute = (name: string, fallback: string) => drafted(state, "voice-commands", name, fallback);
    commands.append(form("voice-commands", "commands", [
      field("Mute by voice", select("voiceCommands", ["on", "off"], mute("voiceCommands", v.voiceCommands === false ? "off" : "on"), { on: "On", off: "Off" }, { disabled: locked || Boolean(held("voiceCommands")) }), hint("voiceCommands")),
      field("Your mute phrases", input("muteWords", { value: mute("muteWords", v.muteWords ?? ""), max: null, placeholder: "e.g. pause listening, silence", disabled: locked }), `Added to the built-in ones, separated by commas. Up to ${limit} characters.`),
      field("Your unmute phrases", input("unmuteWords", { value: mute("unmuteWords", v.unmuteWords ?? ""), max: null, placeholder: "e.g. I'm back, resume listening", disabled: locked }), `Added to the built-in ones, separated by commas. Short distinct phrases are recognised best. Up to ${limit} characters.`),
    ], "Save", "voice-commands-save", { locked, state }));
    return [prefs, commands];
  },
  actions: {
    "voice-save": (page, action) => {
      const data = page.state().settings, v = voiceOf(data?.voice);
      const choice = (name: Choice, stored: string) => sentOr(data, name, value(action, name), stored);
      return page.send({ action: "voice.save", language: value(action, "language"), style: choice("style", v.style), patience: choice("patience", v.patience),
        instructions: value(action, "instructions"), provider: choice("provider", v.provider || ""), taskSpeed: choice("taskSpeed", v.taskSpeed || "normal") }, action);
    },
    "voice-commands-save": (page, action) => {
      const data = page.state().settings, v = voiceOf(data?.voice);
      return page.send({ action: "voice.save", language: v.language, style: v.style, patience: v.patience, instructions: v.instructions,
        voiceCommands: sentOr(data, "voiceCommands", value(action, "voiceCommands"), v.voiceCommands === false ? "off" : "on") === "on", muteWords: value(action, "muteWords"), unmuteWords: value(action, "unmuteWords") }, action);
    },
  },
};
