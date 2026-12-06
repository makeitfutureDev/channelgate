// Settings → Apps & integrations, ported from the admin shell (public/index.html markup, the
// Composio policy controls of public/admin-composio-policy.js, and the public/app.js composio mode
// help, Drive sync "Sync all now" and the integration fields of its paint/read code): the Composio
// connection mode and its SDK policy, email accounts, Google Drive sync, Perplexity research and
// public file links.
//
// The Composio SDK key and the Perplexity session token are write-only: sent only when typed, never
// read back. The Drive service-account key is pasted, sent once and never echoed; the card shows
// whether one is stored and the account to share folders with. Which features the product license
// grants (the SDK mode, Drive sync) disables their controls; their saved values stay.
import { h } from "../../kit/dom.ts";
import type { Form, Settings, SettingsContext, SettingsSection } from "./context.ts";
import { byId, clearToggle, featureHead, isArmed, secretField, settingsSection, tokenState } from "./fields.ts";

const words = (value: string) => value.split(/[\s,]+/).filter(Boolean);
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export function integrationsSection(ctx: SettingsContext): SettingsSection {
  const chat = ctx.host.chat ?? {};
  const field = (span: Parameters<typeof h>[2], ...controls: Parameters<typeof h>[2][]) => h("label", { class: "field" }, h("span", null, span), ...controls);
  const element = settingsSection("integrations", "Workspace", "Apps & integrations",
    h("article", { class: "setcard" },
      h("h4", null, "Composio connection mode"),
      h("p", { class: "desc" }, "Switching modes never deletes saved personal or channel tokens."),
      h("div", { class: "setfield-grid" },
        h("label", { class: "field" },
          h("span", null, "Mode"),
          h("select", { attrs: { id: "set-composio-mode" } },
            h("option", { attrs: { value: "personal" } }, "Personal tokens — existing behavior"),
            h("option", { attrs: { value: "sdk" } }, "SDK — Enterprise · Beta")),
          h("em", { class: "state", attrs: { id: "composio-mode-help" } })),
        h("label", { class: "field", attrs: { id: "composio-personal-url-field" }, dataset: { modeControl: "set-composio-mode" } },
          h("span", null, "Personal-mode Composio MCP URL"),
          h("input", { attrs: { id: "set-composio", type: "text", placeholder: "https://connect.composio.dev/mcp" } })),
        h("label", { class: "field", attrs: { id: "composio-sdk-key-field" }, dataset: { modeControl: "set-composio-mode" } },
          h("span", null, "Composio SDK API key · Enterprise · Beta ", h("em", { class: "state", attrs: { id: "composio-sdk-key-state" } })),
          h("input", { attrs: { id: "set-composio-sdk-key", type: "password", placeholder: "leave blank to keep current", autocomplete: "new-password" } }),
          h("div", { class: "tok-foot" }, h("button", { class: "clear-tok", attrs: { type: "button", id: "clear-composio-sdk-key" } }, "clear")))),
      h("div", { attrs: { id: "composio-sdk-policy", hidden: true }, dataset: { modeControl: "set-composio-mode" } },
        h("label", { class: "toggle" }, h("input", { class: "csdk-multi", attrs: { type: "checkbox", checked: true } }), " Allow multiple accounts per app"),
        h("p", { class: "desc" }, "Use account aliases to select between multiple connections."),
        h("div", { class: "setfield-grid" },
          field("Maximum accounts per app", h("input", { class: "csdk-max", attrs: { type: "number", min: 2, max: 10, step: 1, value: 5 } })),
          field("Available apps", h("select", { class: "csdk-app-mode", attrs: { id: "set-composio-app-mode" } },
            h("option", { attrs: { value: "all" } }, "All apps"),
            h("option", { attrs: { value: "selected" } }, "Only selected apps"))),
          h("label", { class: "field csdk-app-list", attrs: { hidden: true }, dataset: { modeControl: "set-composio-app-mode" } },
            h("span", null, "Allowed app slugs"),
            h("textarea", { class: "csdk-apps", attrs: { rows: 3, placeholder: chat.composioAppsPlaceholder ?? "gmail, custom_aioutreach" } }),
            h("em", { class: "state" }, "Separate toolkit slugs with commas or spaces. An empty selection blocks every app."))),
        h("p", { class: "desc" }, "Changes apply to new SDK sessions. Existing connections are kept."))),
    h("article", { class: "setcard", dataset: { featureToggle: "set-email-accounts-enabled" } },
      featureHead("Email accounts (IMAP/SMTP)", "set-email-accounts-enabled", "Enable Email accounts (IMAP/SMTP)"),
      h("p", { class: "desc" }, "Connect personal or conversation mailboxes. Switching off email keeps saved accounts.")),
    h("article", { class: "setcard", dataset: { featureToggle: "set-drivesync-enabled", setkey: "gdrive rclone sync" } },
      featureHead(["Google Drive sync ", h("small", null, "Enterprise")], "set-drivesync-enabled", "Enable Google Drive sync"),
      h("p", { class: "desc" }, "Sync linked conversation folders with Google Drive using rclone."),
      h("div", { class: "feature-fields", attrs: { hidden: true } },
        h("div", { class: "setfield-grid" },
          h("div", null,
            field(["Service-account key (JSON) ", h("span", { class: "state", attrs: { id: "drivesync-key-state" } }), " — share each linked folder with this account."],
              h("textarea", { attrs: { id: "set-drivesync-keyjson", rows: 4, placeholder: '{ "type": "service_account", "project_id": "…", "private_key": "…", "client_email": "…@….iam.gserviceaccount.com" }' } })),
            h("label", { class: "toggle" }, h("input", { attrs: { type: "checkbox", id: "clear-drivesync-keyjson" } }), " Remove the stored key")),
          h("div", null,
            field("Or a host key-file path", h("input", { attrs: { id: "set-drivesync-keyfile", type: "text", placeholder: "/etc/channelgate/drive-sa.json" } })),
            field("Impersonate subject (optional) — a Workspace user email for domain-wide delegation",
              h("input", { attrs: { id: "set-drivesync-subject", type: "text", placeholder: "drive-bot@yourdomain.com" } })))),
        h("div", { class: "setfield-grid" },
          field("Sync interval (minutes)", h("input", { attrs: { id: "set-drivesync-interval", type: "number", min: 1, step: 1, placeholder: "15" } })),
          field("Conflict resolution — when the same file changed on both sides since the last sync",
            h("select", { attrs: { id: "set-drivesync-conflict" } },
              h("option", { attrs: { value: "newer" } }, "newer wins"),
              h("option", { attrs: { value: "older" } }, "older wins"),
              h("option", { attrs: { value: "larger" } }, "larger wins"),
              h("option", { attrs: { value: "path1" } }, "local wins"),
              h("option", { attrs: { value: "path2" } }, "Drive wins"))),
          field("rclone binary path (blank = find on PATH; set an absolute path if the daemon runs as a systemd service with a minimal PATH)",
            h("input", { attrs: { id: "set-drivesync-rclone", type: "text", placeholder: "rclone" } }))),
        h("div", { class: "row drivesync-actions" },
          h("button", { class: "ghost", attrs: { type: "button", id: "drivesync-sync-all", title: "Run one sync pass for every channel with a Drive folder linked, now (uses the saved settings)" } }, "Sync all now"),
          h("span", { class: "hint", attrs: { id: "drivesync-sync-all-result" } })))),
    h("article", { class: "setcard", attrs: { id: "perplexity-research-card" }, dataset: { featureToggle: "set-perplexity-research-enabled" } },
      featureHead("Perplexity research", "set-perplexity-research-enabled", "Enable Perplexity research"),
      h("p", { class: "desc" }, "Use a shared Perplexity subscription for research through the unofficial web bridge."),
      h("div", { class: "feature-fields", attrs: { hidden: true } },
        h("label", { class: "field" },
          h("span", null, "Subscription session token ", h("em", { class: "state", attrs: { id: "perplexity-session-state" } })),
          h("input", { attrs: { id: "set-perplexity-session-token", type: "password", placeholder: "leave blank to keep current", autocomplete: "new-password", maxlength: 16384 } }),
          h("div", { class: "tok-foot" }, h("button", { class: "clear-tok", attrs: { type: "button", id: "clear-perplexity-session-token" } }, "clear")),
          h("em", { class: "state" },
            "Run ", h("code", null, "pwm login"), " on your computer and paste the token from ", h("code", null, "~/.config/perplexity-web-mcp/token"),
            ", or copy the value of the ", h("code", null, "__Secure-next-auth.session-token"),
            " cookie from your signed-in Perplexity browser. Paste only the value. The token is write-only; replace it here if the session expires.")))),
    h("article", { class: "setcard", dataset: { featureToggle: "set-public-file-links-enabled" } },
      featureHead("Public file links", "set-public-file-links-enabled", "Enable Public file links"),
      h("p", { class: "desc" }, "Anyone with a link can download its file for up to 48 hours. Switching this off invalidates outstanding links. Requires a Public URL.")));

  const $ = <T extends Element = HTMLInputElement>(id: string) => byId<T>(element, id);
  // ── Composio ───────────────────────────────────────────────────────────────────────────────
  const mode = $<HTMLSelectElement>("set-composio-mode");
  const sdkOption = mode.querySelector<HTMLOptionElement>('option[value="sdk"]')!;
  const personalUrl = $("set-composio");
  const sdkKeyInput = $("set-composio-sdk-key");
  const sdkKey = secretField(sdkKeyInput, ctx);
  const sdkKeyClear = $<HTMLButtonElement>("clear-composio-sdk-key");
  clearToggle(sdkKeyClear, ctx.markDirty);
  const policy = $<HTMLElement>("composio-sdk-policy");
  const multi = policy.querySelector<HTMLInputElement>(".csdk-multi")!;
  const max = policy.querySelector<HTMLInputElement>(".csdk-max")!;
  const appMode = policy.querySelector<HTMLSelectElement>(".csdk-app-mode")!;
  const appList = policy.querySelector<HTMLElement>(".csdk-app-list")!;
  const apps = policy.querySelector<HTMLTextAreaElement>(".csdk-apps")!;
  let sdkEntitled = false;
  function syncComposio() {
    const sdk = mode.value === "sdk";
    $<HTMLElement>("composio-personal-url-field").hidden = sdk;
    $<HTMLElement>("composio-sdk-key-field").hidden = !sdk;
    policy.hidden = !sdk;
    for (const input of policy.querySelectorAll<HTMLInputElement>("input, select, textarea")) input.disabled = !sdkEntitled;
    max.disabled = !sdkEntitled || !multi.checked;
    appList.hidden = appMode.value === "all";
    $<HTMLElement>("composio-mode-help").textContent = sdk
      ? (sdkEntitled
        ? `Enterprise · Beta. ${chat.composioSdkHelp ?? "Stable identity per chat user and conversation; separate sessions per thread."} Only channel managers manage shared connections.`
        : "Enterprise · Beta. An active Enterprise license is required. Save Personal tokens mode or activate an Enterprise license to restore integrations.")
      : "Uses the saved token on each user (composio-user) and on each channel (composio-agent). There is no organization-wide fallback.";
  }
  function entitleComposio(entitled: boolean) {
    sdkEntitled = entitled;
    sdkOption.disabled = !entitled;
    sdkKeyInput.disabled = !entitled;
    syncComposio();
  }
  mode.addEventListener("change", syncComposio);
  policy.addEventListener("change", syncComposio);

  // ── Drive sync ─────────────────────────────────────────────────────────────────────────────
  const drive = {
    enabled: $("set-drivesync-enabled"), keyJson: $<HTMLTextAreaElement>("set-drivesync-keyjson"), clearKey: $("clear-drivesync-keyjson"),
    keyState: $<HTMLElement>("drivesync-key-state"), keyFile: $("set-drivesync-keyfile"), subject: $("set-drivesync-subject"),
    interval: $("set-drivesync-interval"), conflict: $<HTMLSelectElement>("set-drivesync-conflict"), rclone: $("set-drivesync-rclone"),
  };
  const syncAll = $<HTMLButtonElement>("drivesync-sync-all");
  const syncResult = $<HTMLElement>("drivesync-sync-all-result");
  // One pass over every linked conversation with the saved settings, then its outcome per channel.
  syncAll.addEventListener("click", async () => {
    if (ctx.dirty()) { syncResult.textContent = "Save your changes first — Sync all now uses the saved settings."; return; }
    syncAll.disabled = true;
    syncResult.textContent = "Starting…";
    try {
      const started = await ctx.api.post<Settings>("/api/drive-sync/sync-all", {});
      if (!started.ok) { syncResult.textContent = `✗ ${started.error || "sync not started"}`; return; }
      const from = Date.now();
      for (;;) {
        await wait(3000);
        const status = await ctx.api.get<Settings>("/api/drive-sync/status");
        const channels: Settings[] = Array.isArray(status.channels) ? status.channels : [];
        if (status.sweeping || channels.some(channel => channel.running)) {
          syncResult.textContent = `⏳ Syncing ${channels.length} channel(s)… ${Math.round((Date.now() - from) / 1000)}s`;
          continue;
        }
        const failed = channels.filter(channel => channel.last && !channel.last.ok);
        syncResult.textContent = failed.length
          ? `✗ ${failed.length} of ${channels.length} failed: ${failed.map(channel => `${channel.name || channel.slug} — ${channel.last.summary || "unknown error"}`).join("; ")}`
          : `✓ Synced ${channels.length} channel(s) at ${new Date().toLocaleTimeString()}.`;
        return;
      }
    } catch (error) {
      syncResult.textContent = "✗ " + (error as Error).message;
    } finally {
      syncAll.disabled = false;
    }
  });

  // ── Perplexity, email, public links ────────────────────────────────────────────────────────
  const perplexity = $("set-perplexity-research-enabled");
  const perplexityToken = $("set-perplexity-session-token");
  const perplexityClear = $<HTMLButtonElement>("clear-perplexity-session-token");
  clearToggle(perplexityClear, ctx.markDirty);
  const email = $("set-email-accounts-enabled");
  const publicLinks = $("set-public-file-links-enabled");

  return {
    sec: "integrations",
    element,
    paint(s) {
      mode.value = s.composioMode === "sdk" ? "sdk" : "personal";
      const stored: Settings = s.composioSdkPolicy || {};
      multi.checked = stored.multiAccount !== false;
      max.value = String(stored.maxAccountsPerToolkit ?? 5);
      appMode.value = stored.allowedApps == null ? "all" : "selected";
      apps.value = (stored.allowedApps || []).join(", ");
      $<HTMLElement>("composio-sdk-key-state").textContent = tokenState(s.hasComposioSdkApiKey, s.composioSdkApiKeyLast4);
      sdkKey.set({ has: false, last4: "", fetch: null });
      entitleComposio(s.composioSdk?.entitled === true);
      personalUrl.value = s.composioMcpUrl || "";

      email.checked = s.emailAccountsEnabled === true;
      drive.enabled.checked = s.driveSyncEnabled === true;
      drive.keyJson.value = "";
      drive.clearKey.checked = false;
      drive.keyState.textContent = s.hasDriveSyncKeyJson
        ? `· key set${s.driveSyncKeyEmail ? " · share folders with " + s.driveSyncKeyEmail : ""}`
        : "· no key";
      drive.keyFile.value = s.driveSyncKeyFile || "";
      drive.subject.value = s.driveSyncSubject || "";
      drive.interval.value = String(s.driveSyncIntervalMinutes ?? 15);
      drive.conflict.value = s.driveSyncConflict || "newer";
      drive.rclone.value = s.driveSyncRclonePath && s.driveSyncRclonePath !== "rclone" ? s.driveSyncRclonePath : "";

      perplexity.checked = s.perplexityResearch?.enabled === true;
      perplexityToken.value = "";
      $<HTMLElement>("perplexity-session-state").textContent = s.perplexityResearch?.hasSessionToken ? "configured" : "not configured";
      publicLinks.checked = s.publicFileLinksEnabled === true;
    },
    read() {
      const form: Form = {
        composioMode: mode.value,
        composioSdkPolicy: {
          multiAccount: multi.checked,
          maxAccountsPerToolkit: Number(max.value),
          allowedApps: appMode.value === "all" ? null : words(apps.value),
        },
        composioMcpUrl: personalUrl.value,
        perplexityResearchEnabled: perplexity.checked,
        publicFileLinksEnabled: publicLinks.checked,
        emailAccountsEnabled: email.checked,
        driveSyncEnabled: drive.enabled.checked,
        driveSyncKeyFile: drive.keyFile.value,
        driveSyncSubject: drive.subject.value,
        driveSyncIntervalMinutes: Number(drive.interval.value) || undefined,
        driveSyncConflict: drive.conflict.value,
        driveSyncRclonePath: drive.rclone.value,
      };
      if (sdkKey.value()) form.composioSdkApiKey = sdkKey.value();
      if (isArmed(sdkKeyClear)) form.clearComposioSdkApiKey = true;
      if (perplexityToken.value) form.perplexitySessionToken = perplexityToken.value;
      if (isArmed(perplexityClear)) form.clearPerplexitySessionToken = true;
      if (drive.keyJson.value.trim()) form.driveSyncKeyJson = drive.keyJson.value;
      if (drive.clearKey.checked) form.clearDriveSyncKeyJson = true;
      return form;
    },
    licensed(l) {
      entitleComposio(l.features?.composioSdk === true);
      const driveSync = l.features?.driveSync === true;
      for (const control of element.querySelectorAll<HTMLInputElement>('[id^="set-drivesync-"]')) {
        if (!("disabled" in control)) continue;
        control.disabled = !driveSync;
        control.title = control.disabled ? "Google Drive sync requires Enterprise" : "";
      }
    },
  };
}
