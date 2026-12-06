// Settings → Voice calls: how the agent talks to the person on a call, and muting by voice. Two
// forms, so saving one never touches the other (the mute form resends the preferences as stored).
import type { VoiceSettings } from "../../contracts/settings.ts";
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

export const voice: Section = {
  view({ data, state, boot, locked }) {
    const v = voiceOf(data.voice);
    const prefs = card("How the agent talks to you on a call", "Your voice calls only. Saved to your account; your next call uses it. The voice always knows who you are, which conversations you have open and what you did on recent calls.");
    if (!boot.features.voiceCalls) prefs.append(copy("Voice calls are not enabled on this gateway yet; an administrator turns them on under Settings → Calls. Your preferences are kept for when they are."));
    if (v.minutes?.text) prefs.append(copy(`ChatGPT voice on this gateway's plan: ${v.minutes.text}. Minutes used in the ChatGPT apps on the same plan are not counted here.`));
    const providers = v.providers ?? { gemini: true, chatgpt: false, defaultProvider: "gemini" };
    const providerOptions = ["", ...["gemini", "chatgpt"].filter(id => providers[id as "gemini" | "chatgpt"] || v.provider === id)];
    const providerLabels: Record<string, string> = {
      "": `Gateway default (${PROVIDER_NAMES[providers.defaultProvider] ?? "Gemini"})`,
      gemini: "Gemini — works everywhere, including the iPhone app",
      chatgpt: "ChatGPT (GPT-Live) — on the organization's ChatGPT plan; needs a browser with WebRTC",
    };
    const at = (name: string, fallback: string) => drafted(state, "voice", name, fallback);
    prefs.append(form("voice", "prefs", [
      field("Language", input("language", { value: at("language", v.language), max: v.limits.language, placeholder: "e.g. Romanian, English", disabled: locked }), "Leave empty and it follows whatever language you speak."),
      field("Style", select("style", v.styles, at("style", v.style), STYLE_LABELS, { disabled: locked })),
      field("Patience", select("patience", v.patience_options, at("patience", v.patience), PATIENCE_LABELS, { disabled: locked }), "How long it waits after you stop talking before it answers."),
      field("Voice engine", select("provider", providerOptions, at("provider", v.provider || ""), providerLabels, { disabled: locked }), "Which voice answers your calls. With ChatGPT, audio goes straight between your browser and OpenAI; the iPhone app always uses Gemini."),
      field("Task speed", select("taskSpeed", v.task_speeds ?? ["normal", "quick"], at("taskSpeed", v.taskSpeed || "normal"), SPEED_LABELS, { disabled: locked }), "How hard the channel agent thinks on tasks you ask for on a call. Typed messages are unaffected."),
      field("Your instructions", input("instructions", { multiline: true, value: at("instructions", v.instructions), max: v.limits.instructions, placeholder: "e.g. Call me Tibi. Confirm before starting anything that touches production. Keep summaries to one sentence.", disabled: locked }), "Free text the voice reads at the start of every call, after the gateway's own rules."),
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
      field("Mute by voice", select("voiceCommands", ["on", "off"], mute("voiceCommands", v.voiceCommands === false ? "off" : "on"), { on: "On", off: "Off" }, { disabled: locked })),
      field("Your mute phrases", input("muteWords", { value: mute("muteWords", v.muteWords ?? ""), max: limit, placeholder: "e.g. pause listening, silence", disabled: locked }), "Added to the built-in ones, separated by commas."),
      field("Your unmute phrases", input("unmuteWords", { value: mute("unmuteWords", v.unmuteWords ?? ""), max: limit, placeholder: "e.g. I'm back, resume listening", disabled: locked }), "Added to the built-in ones, separated by commas. Short distinct phrases are recognised best."),
    ], "Save", "voice-commands-save", { locked, state }));
    return [prefs, commands];
  },
  actions: {
    "voice-save": (page, action) => page.send({ action: "voice.save", language: value(action, "language"), style: value(action, "style"), patience: value(action, "patience"),
      instructions: value(action, "instructions"), provider: value(action, "provider"), taskSpeed: value(action, "taskSpeed") }, action),
    "voice-commands-save": (page, action) => {
      const v = voiceOf(page.state().settings?.voice);
      return page.send({ action: "voice.save", language: v.language, style: v.style, patience: v.patience, instructions: v.instructions,
        voiceCommands: value(action, "voiceCommands") === "on", muteWords: value(action, "muteWords"), unmuteWords: value(action, "unmuteWords") }, action);
    },
  },
};
