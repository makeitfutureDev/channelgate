// Settings → Messages, Calls, Appearance and Schedules & reminders: the general sections of the
// admin Settings page (ui/admin-pages/settings.ts), ported from the admin shell's static markup
// (public/index.html) and its paint/read code (public/app.js paintSettings/readSettingsForm).
//
// The Messages section's chat-system wording comes from the shell (SettingsChatCopy): which chat
// systems take activation reactions, and the names in the replies, approval-link and tester copy.
// A release module names no chat system.
import { type Child, h, svg } from "../../kit/dom.ts";
import type { Form, Settings, SettingsContext, SettingsSection } from "./context.ts";
import { byId, clearToggle, fillOptions, isArmed, secretField, tokenState } from "./fields.ts";

const section = (sec: string, group: string, title: string, ...cards: Child[]) =>
  h("section", { class: "setsec", attrs: { id: `set-${sec}` }, dataset: { sec, group }, aria: { labelledby: `set-${sec}-h` } },
    h("header", { class: "setsec-head" }, h("h3", { attrs: { id: `set-${sec}-h` } }, title)),
    ...cards);

const featureHead = (title: Child, id: string, label: string) => h("header", { class: "feature-head" },
  h("h4", null, title),
  h("label", { class: "feature-switch" },
    h("input", { attrs: { type: "checkbox", id }, aria: { label } }),
    h("span", { class: "setcard-state" })));

// "On" is not "installed": name the missing pieces instead of letting the switch look healthy.
export function whisperStatusText(status: Settings | null | undefined, fallback: string): string {
  const missing: string[] = status?.enabled && !status.ready ? (Array.isArray(status.missing) ? status.missing : []) : [];
  return missing.length
    ? `Turned on, but not installed on this server — missing ${missing.join(", ")}. Voice notes fall back to ${fallback} until it is. Run \`npm run whisper:install\` as the account the gateway runs as (ffmpeg needs root: \`apt-get install -y ffmpeg\`), or re-run \`sudo bash scripts/install-systemd.sh --with-whisper\` on a system-service install.`
    : "";
}

export function messagingSection(ctx: SettingsContext): SettingsSection {
  const chat = ctx.host.chat ?? {};
  const reactions = chat.reactions ?? [];
  const element = section("messaging", "Workspace", "Messages",
    reactions.length ? h("article", { class: "setcard" },
      h("h4", null, "Message activation reactions"),
      h("p", { class: "desc" }, "Separate trigger emoji with commas. Leave a list blank to use the platform default."),
      h("div", { class: "setfield-grid" },
        reactions.map(field => h("label", { class: "field" },
          h("span", null, field.label),
          h("input", { attrs: { id: field.id, type: "text", placeholder: field.placeholder ?? "" } }),
          field.hint?.length ? h("em", { class: "state" }, field.hint.map(part => (typeof part === "string" ? part : h("code", null, part.code)))) : null)))) : null,
    h("article", { class: "setcard" },
      h("h4", null, chat.repliesTitle ?? "Replies"),
      h("label", { class: "toggle" },
        h("input", { attrs: { type: "checkbox", id: "set-show-message-cost" } }),
        " ", chat.replyCost ?? "Show cost or estimated API value in reply footers")),
    h("article", { class: "setcard", dataset: { featureToggle: "set-whisper-enabled" } },
      featureHead("Voice notes", "set-whisper-enabled", "Enable local Whisper for voice notes"),
      h("p", { class: "desc" }, "Transcribe voice messages locally with Whisper."),
      h("p", { class: "desc whisper-status warn", attrs: { id: "set-whisper-status", hidden: true } })),
    h("article", { class: "setcard", dataset: { setkey: "approve permissions" } },
      h("h4", null, "Approval links"),
      h("p", { class: "desc" },
        "Send private confirmation links for approvals and busy threads. Requires a reachable Public URL."),
      h("label", { class: "field" },
        h("span", null, "When to add approval links"),
        h("select", { attrs: { id: "set-approval-links" } },
          h("option", { attrs: { value: "auto" } }, chat.approvalAuto ?? "auto — no native buttons, plus selected testers with a public URL"),
          h("option", { attrs: { value: "always" } }, "always — eligible users (falls back to this machine's address)"),
          h("option", { attrs: { value: "off" } }, "off — native controls only")))),
    h("article", { class: "setcard" },
      h("h4", null, "Testing with AI"),
      h("p", { class: "desc" }, chat.testersDescription ?? "Selected testers receive approval links alongside the usual buttons."),
      h("div", { class: "field" },
        h("span", { attrs: { id: "ai-testing-users-label" } }, chat.testersLabel ?? "Testing users"),
        h("div", { class: "user-picker", attrs: { id: "set-ai-testing-users", role: "group" }, aria: { labelledby: "ai-testing-users-label" } }))));

  const inputs = reactions.map(field => ({ field, input: byId(element, field.id) }));
  const cost = byId(element, "set-show-message-cost");
  const whisper = byId(element, "set-whisper-enabled");
  const whisperStatus = byId<HTMLElement>(element, "set-whisper-status");
  const approvalLinks = byId<HTMLSelectElement>(element, "set-approval-links");
  const testers = byId<HTMLElement>(element, "set-ai-testing-users");
  let picker: { getValues(): string[] } | null = null;
  return {
    sec: "messaging",
    element,
    paint(s) {
      for (const { field, input } of inputs) input.value = (Array.isArray(s[field.setting]) ? s[field.setting] : []).join(", ");
      cost.checked = s.showMessageCost !== false;
      whisper.checked = s.whisperEnabled !== false;
      const text = whisperStatusText(s.whisperStatus, chat.voiceNoteFallback ?? "the chat system's own transcript");
      whisperStatus.hidden = !text;
      whisperStatus.textContent = text;
      approvalLinks.value = s.approvalLinks || "auto";
      picker = ctx.host.userPicker?.(testers, { selected: Array.isArray(s.aiTestingUsers) ? s.aiTestingUsers : [], onChange: ctx.markDirty }) ?? null;
    },
    read() {
      const form: Form = {};
      for (const { field, input } of inputs) form[field.setting] = input.value;
      form.approvalLinks = approvalLinks.value;
      form.aiTestingUsers = picker?.getValues() || [];
      form.showMessageCost = cost.checked;
      form.whisperEnabled = whisper.checked;
      return form;
    },
  };
}

export function callsSection(ctx: SettingsContext): SettingsSection {
  const element = section("calls", "Workspace", "Calls",
    h("article", { class: "setcard", attrs: { id: "voice-calls-card" }, dataset: { featureToggle: "set-voice-calls-enabled" } },
      featureHead(["Voice calls ", h("small", null, "Beta")], "set-voice-calls-enabled", "Enable Voice calls"),
      h("p", { class: "desc" },
        "Call an agent from Activity or a chat thread. Gemini bills voice minutes to your API key; ChatGPT voice uses a ChatGPT plan's voice allowance. Each person picks either in their Activity settings."),
      h("div", { class: "feature-fields", attrs: { hidden: true } },
        h("label", { class: "field" },
          h("span", null, "Gemini API key ", h("em", { class: "state", attrs: { id: "gemini-api-key-state" } })),
          h("input", { attrs: { id: "set-gemini-api-key", type: "password", placeholder: "leave blank to keep current", autocomplete: "new-password", maxlength: "256" } }),
          h("div", { class: "tok-foot" },
            h("button", { class: "clear-tok", attrs: { type: "button", id: "clear-gemini-api-key" } }, "clear")),
          h("em", { class: "state" }, "Create the key in Google AI Studio.")),
        h("div", { class: "setfield-grid" },
          h("label", { class: "field" }, h("span", null, "Voice model"), h("select", { attrs: { id: "set-voice-call-model" } })),
          h("label", { class: "field" }, h("span", null, "Voice"), h("select", { attrs: { id: "set-voice-call-voice" } }))),
        h("label", { class: "check" },
          h("input", { attrs: { id: "set-voice-chatgpt-enabled", type: "checkbox" } }),
          " Also offer ChatGPT voice (GPT-Live) on a ChatGPT sign-in"),
        h("em", { class: "state" },
          "Uses a ChatGPT sign-in the gateway already holds for Codex: minutes come from that plan's voice allowance, not an API bill. Audio goes straight between the caller's browser and OpenAI (WebRTC); the iPhone app and browsers without WebRTC use Gemini. This is the Codex CLI's own voice endpoint and can change without notice."),
        h("div", { class: "setfield-grid" },
          h("label", { class: "field" },
            h("span", null, "ChatGPT sign-in"),
            h("select", { attrs: { id: "set-voice-chatgpt-login" } })),
          h("label", { class: "field" },
            h("span", null, "ChatGPT voice model"),
            h("select", { attrs: { id: "set-voice-chatgpt-model" } })),
          h("label", { class: "field" },
            h("span", null, "Default for callers"),
            h("select", { attrs: { id: "set-voice-default-provider" } },
              h("option", { attrs: { value: "gemini" } }, "Gemini"),
              h("option", { attrs: { value: "chatgpt" } }, "ChatGPT"))),
          h("label", { class: "field" },
            h("span", null, "Plan voice allowance (min per 5 h)"),
            h("input", { attrs: { id: "set-voice-chatgpt-allowance", type: "number", min: "0", max: "1440", step: "1", placeholder: "0 = unknown" } }))),
        h("em", { class: "state", attrs: { id: "voice-chatgpt-minutes" } }))),
    h("article", { class: "setcard", attrs: { id: "iphone-calls-card" }, dataset: { featureToggle: "set-ios-calls-enabled", setkey: "ios push notifications voip apns" } },
      featureHead(["Incoming iPhone calls ", h("small", null, "Beta")], "set-ios-calls-enabled", "Enable Incoming iPhone calls"),
      h("p", { class: "desc" },
        "Agents can request a call in the current thread. Requires voice calls, user approval and an Apple VoIP key."),
      h("div", { class: "feature-fields", attrs: { hidden: true } },
        h("div", { class: "setfield-grid" },
          h("label", { class: "field" },
            h("span", null, "Apple team ID"),
            h("input", { attrs: { id: "set-apns-team-id", maxlength: "10", placeholder: "3J929KZ29B" } })),
          h("label", { class: "field" },
            h("span", null, "APNs key ID"),
            h("input", { attrs: { id: "set-apns-key-id", maxlength: "10" } })),
          h("label", { class: "field" },
            h("span", null, "iPhone bundle ID"),
            h("input", { attrs: { id: "set-apns-bundle-id", maxlength: "200" } }))),
        h("label", { class: "field" },
          h("span", null, "APNs .p8 private key ", h("em", { class: "state", attrs: { id: "apns-key-state" } })),
          h("textarea", { attrs: { id: "set-apns-private-key", rows: "4", autocomplete: "off", placeholder: "Paste the .p8 contents; leave blank to keep the stored key" } })),
        h("label", { class: "toggle" },
          h("input", { attrs: { type: "checkbox", id: "clear-apns-private-key" } }),
          " Remove the stored APNs key"))));

  const $ = <T extends Element = HTMLInputElement>(id: string) => byId<T>(element, id);
  const iosEnabled = $("set-ios-calls-enabled"), teamId = $("set-apns-team-id"), keyId = $("set-apns-key-id"), bundleId = $("set-apns-bundle-id");
  const privateKey = $<HTMLTextAreaElement>("set-apns-private-key"), clearPrivateKey = $("clear-apns-private-key"), keyState = $<HTMLElement>("apns-key-state");
  const voiceEnabled = $("set-voice-calls-enabled"), geminiState = $<HTMLElement>("gemini-api-key-state");
  const geminiClear = $<HTMLButtonElement>("clear-gemini-api-key");
  const voiceModel = $<HTMLSelectElement>("set-voice-call-model"), voiceVoice = $<HTMLSelectElement>("set-voice-call-voice");
  const chatgptEnabled = $("set-voice-chatgpt-enabled"), chatgptLogin = $<HTMLSelectElement>("set-voice-chatgpt-login");
  const chatgptModel = $<HTMLSelectElement>("set-voice-chatgpt-model"), defaultProvider = $<HTMLSelectElement>("set-voice-default-provider");
  const allowance = $("set-voice-chatgpt-allowance"), minutes = $<HTMLElement>("voice-chatgpt-minutes");
  const gemini = secretField($("set-gemini-api-key"), ctx);
  clearToggle(geminiClear, ctx.markDirty);
  const plain = (values: unknown) => (Array.isArray(values) ? values : []).map(value => ({ value: String(value), label: String(value) }));
  return {
    sec: "calls",
    element,
    paint(s) {
      const iphone = s.iosCalls || {};
      iosEnabled.checked = iphone.enabled === true;
      teamId.value = iphone.teamId || "";
      keyId.value = iphone.keyId || "";
      bundleId.value = iphone.bundleId || "com.makeitfuture.channelgate";
      privateKey.value = "";
      clearPrivateKey.checked = false;
      keyState.textContent = iphone.hasPrivateKey ? "stored" : "not configured";
      const voice = s.voiceCalls || {};
      voiceEnabled.checked = voice.enabled === true;
      geminiState.textContent = tokenState(voice.hasApiKey, voice.apiKeyLast4);
      gemini.set({ has: Boolean(voice.hasApiKey), last4: voice.apiKeyLast4 || "", fetch: ctx.reveal("geminiApiKey") });
      fillOptions(voiceModel, plain(voice.models), voice.model || "");
      fillOptions(voiceVoice, plain(voice.voices), voice.voice || "");
      const chatgpt = voice.chatgpt || {};
      chatgptEnabled.checked = chatgpt.enabled === true;
      fillOptions(chatgptLogin, (Array.isArray(chatgpt.logins) ? chatgpt.logins : []).map((login: Settings) => ({ value: String(login.id), label: String(login.label || login.id) })), chatgpt.login || "codex");
      fillOptions(chatgptModel, plain(chatgpt.models), chatgpt.model || "");
      defaultProvider.value = voice.defaultProvider || "gemini";
      allowance.value = chatgpt.allowanceMinutes ? String(chatgpt.allowanceMinutes) : "";
      // OpenAI does not expose the plan's voice allowance: this counts this gateway's own ChatGPT calls.
      minutes.textContent = chatgpt.meter?.text
        ? `This gateway's ChatGPT voice: ${chatgpt.meter.text}; ${Math.round((chatgpt.meter.weekMs || 0) / 60000)} min in the last 7 days. Use in the ChatGPT apps on the same plan is not counted.`
        : "";
    },
    read() {
      const typed = gemini.value();
      return {
        iosCallsEnabled: iosEnabled.checked,
        ...(teamId.value.trim() ? { apnsTeamId: teamId.value.trim() } : {}),
        ...(keyId.value.trim() ? { apnsKeyId: keyId.value.trim() } : {}),
        apnsBundleId: bundleId.value.trim() || "com.makeitfuture.channelgate",
        ...(privateKey.value.trim() ? { apnsPrivateKey: privateKey.value.trim() } : {}),
        clearApnsPrivateKey: clearPrivateKey.checked,
        voiceCallsEnabled: voiceEnabled.checked,
        ...(typed ? { geminiApiKey: typed } : {}),
        ...(isArmed(geminiClear) ? { clearGeminiApiKey: true } : {}),
        ...(voiceModel.value ? { voiceCallModel: voiceModel.value } : {}),
        ...(voiceVoice.value ? { voiceCallVoice: voiceVoice.value } : {}),
        voiceChatgptEnabled: chatgptEnabled.checked,
        ...(chatgptLogin.value ? { voiceChatgptLogin: chatgptLogin.value } : {}),
        ...(chatgptModel.value ? { voiceChatgptModel: chatgptModel.value } : {}),
        voiceDefaultProvider: defaultProvider.value || "gemini",
        voiceChatgptAllowanceMinutes: Math.max(0, Math.min(1440, Math.round(Number(allowance.value) || 0))),
      };
    },
  };
}

export const DEFAULT_LOGO_COLOR = "#ff642f";

export function appearanceSection(ctx: SettingsContext): SettingsSection {
  const element = section("appearance", "Workspace", "Appearance",
    h("article", { class: "setcard", dataset: { setkey: "logo color icon dock chrome app branding" } },
      h("h4", null, "ChannelGate logo color"),
      h("p", { class: "desc" }, "Used in Activity, the browser tab and installed apps."),
      h("div", { class: "logo-color-editor" },
        svg("svg", { attrs: { id: "set-logo-preview", viewBox: "0 0 48 48", width: "64", height: "64", role: "img" }, aria: { label: "ChannelGate app icon preview" } },
          svg("rect", { attrs: { width: "48", height: "48", rx: "12", fill: DEFAULT_LOGO_COLOR } }),
          svg("g", { attrs: { transform: "translate(6 6)", fill: "#18382b" } },
            svg("path", { attrs: { d: "M3 30V15a15 15 0 0 1 30 0v15h-7V15a8 8 0 0 0-16 0v15Z" } }),
            svg("path", { attrs: { d: "M14 30V15a4 4 0 0 1 8 0v15Z" } }))),
        h("label", { class: "field" },
          "Logo color",
          h("input", { attrs: { id: "set-logo-color", type: "color", value: DEFAULT_LOGO_COLOR } })),
        h("label", { class: "field" },
          "Hex color",
          h("input", { attrs: { id: "set-logo-hex", type: "text", value: DEFAULT_LOGO_COLOR, maxlength: "7", pattern: "#[0-9a-fA-F]{6}", spellcheck: "false", placeholder: DEFAULT_LOGO_COLOR } })),
        h("button", { class: "btn", attrs: { id: "reset-logo-color", type: "button" } }, "Reset to orange")),
      h("p", { class: "hint" },
        "Save, then reopen Activity. Chrome controls when an installed app updates its Dock icon; you may need to reinstall the app to refresh it.")));

  const picker = byId(element, "set-logo-color"), hex = byId(element, "set-logo-hex");
  const preview = byId<SVGSVGElement>(element, "set-logo-preview");
  function paintColor(color: string) {
    if (!/^#[0-9a-f]{6}$/i.test(color)) return;
    picker.value = color;
    hex.value = color;
    preview.querySelector("rect")!.setAttribute("fill", color);
    const luminance = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16) / 255)
      .map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    preview.querySelector("g")!.setAttribute("fill", luminance > 0.179 ? "#18382b" : "#ffffff");
  }
  for (const input of [picker, hex]) input.addEventListener("input", () => paintColor(input.value));
  byId(element, "reset-logo-color").addEventListener("click", () => { paintColor(DEFAULT_LOGO_COLOR); ctx.markDirty(); });
  return {
    sec: "appearance",
    element,
    paint(s) { paintColor(s.logoColor || DEFAULT_LOGO_COLOR); },
    read() {
      if (!hex.checkValidity()) throw new Error("Logo color must be a six-digit hex color, such as #ff642f.");
      return { logoColor: hex.value };
    },
  };
}

export function automationSection(ctx: SettingsContext): SettingsSection {
  const element = section("automation", "Agents", "Schedules & reminders",
    h("article", { class: "setcard" },
      h("h4", null, "Schedules & nudges"),
      h("div", { class: "setfield-grid" },
        h("label", { class: "field" },
          h("span", null, "Minimum schedule interval (minutes)"),
          h("input", { attrs: { id: "set-sched-min", type: "number", min: "1", step: "1", placeholder: "60" } })),
        h("label", { class: "field" },
          h("span", null, "Max enabled schedules per channel"),
          h("input", { attrs: { id: "set-sched-max", type: "number", min: "1", step: "1", placeholder: "20" } })),
        h("label", { class: "field" },
          h("span", null, "No-response reminder (hours)"),
          h("input", { attrs: { id: "set-nudge-hours", type: "number", min: "1", step: "1", placeholder: "24" } }))),
      h("label", { class: "toggle" },
        h("input", { attrs: { type: "checkbox", id: "set-default-nudges" } }),
        " Enable quiet-thread reminders for new users"),
      h("div", { class: "dz-row" },
        h("span", { class: "t" },
          "Apply the default to all existing users",
          h("small", null,
            "Overwrites every user's quiet-thread reminder preference with the default above. Personal choices are lost. Can't be undone.")),
        h("button", { class: "dz-btn", attrs: { type: "button", id: "reset-nudges" } }, "Apply to all…"),
        h("span", { class: "saved", attrs: { id: "reset-nudges-saved" } }))));

  const min = byId(element, "set-sched-min"), max = byId(element, "set-sched-max"), hours = byId(element, "set-nudge-hours");
  const nudges = byId(element, "set-default-nudges");
  const resetSaved = byId<HTMLElement>(element, "reset-nudges-saved");
  byId(element, "reset-nudges").addEventListener("click", async () => {
    const on = nudges.checked;
    const ok = await ctx.confirm({
      title: `Turn no-response reminders ${on ? "ON" : "OFF"} for every user?`,
      body: `Every existing user will be set to the current default (${on ? "on" : "off"}). Personal choices are lost. Save the setting first if you just changed it. This can't be undone.`,
      confirmLabel: on ? "Enable on all" : "Disable on all",
      danger: true,
    });
    if (!ok) return;
    resetSaved.textContent = "applying…";
    try {
      const r = await ctx.api.post<Settings>("/api/users/reset-nudges", {});
      resetSaved.textContent = `✓ applied to ${r.count} user(s)`;
      await ctx.host.usersChanged?.();
      await ctx.info({ title: "Reminders applied", body: `Set no-response reminders ${r.nudges ? "on" : "off"} for ${r.count} user(s).` });
      setTimeout(() => (resetSaved.textContent = ""), 4000);
    } catch (error) {
      resetSaved.textContent = "✗ " + (error as Error).message;
    }
  });
  return {
    sec: "automation",
    element,
    paint(s) {
      min.value = String(s.scheduleMinIntervalMinutes ?? 60);
      max.value = String(s.scheduleMaxPerChannel ?? 20);
      hours.value = String(s.noResponseReminderHours ?? 24);
      nudges.checked = s.defaultNudges === true;
    },
    read: () => ({
      scheduleMinIntervalMinutes: Number(min.value) || undefined,
      scheduleMaxPerChannel: Number(max.value) || undefined,
      noResponseReminderHours: Number(hours.value) || undefined,
      defaultNudges: nudges.checked,
    }),
  };
}
