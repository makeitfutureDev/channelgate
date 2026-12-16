// Settings → Apps & integrations, ported from the admin shell (public/index.html markup, the
// Composio policy controls of public/admin-composio-policy.js, and the public/app.js composio mode
// help, Drive sync "Sync all now" and the integration fields of its paint/read code): the Composio
// connection mode and its SDK policy, email accounts, Google Drive sync, Perplexity research and
// public file links.
//
// The Composio SDK key and the Perplexity session token are write-only: sent only when typed, shown
// as their stored state (the SDK key revealed only through the shell's re-check). The Drive
// service-account key is pasted, sent once and never echoed; the card shows whether one is stored
// and the account to share folders with. Which features the product license grants (the SDK mode,
// Drive sync) disables their controls; their saved values stay.
//
// The feature switches, the plain texts, numbers and choices and the two write-only tokens are
// declared fields (./fields.ts declaredField), painted and read from their keys' declarations, the
// schema's once the page has read it. The Composio mode and its SDK policy, the Drive key box and
// the rclone path (blank stands for the default "rclone") stay written out.
import { h } from "../../kit/dom.ts";
import type { Form, Settings, SettingsContext, SettingsSection } from "./context.ts";
import { byId, declaredField, declaredGroup, setting, settingsSection } from "./fields.ts";

const words = (value: string) => value.split(/[\s,]+/).filter(Boolean);
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export function integrationsSection(ctx: SettingsContext): SettingsSection {
  const chat = ctx.host.chat ?? {};
  const field = (span: Parameters<typeof h>[2], ...controls: Parameters<typeof h>[2][]) => h("label", { class: "field" }, h("span", null, span), ...controls);
  const personalUrlField = declaredField(setting("composioMcpUrl", { kind: "string" }),
    { id: "set-composio", label: "Personal-mode Composio MCP URL", placeholder: "https://connect.composio.dev/mcp", clearable: true });
  const sdkKeyField = declaredField(setting("composioSdkApiKey", { kind: "secret", clear: "clearComposioSdkApiKey" }, { has: "hasComposioSdkApiKey", last4: "composioSdkApiKeyLast4" }, "revealable"),
    { id: "set-composio-sdk-key", label: "Composio SDK API key · Enterprise · Beta", stateId: "composio-sdk-key-state", clearId: "clear-composio-sdk-key", ctx });
  // The two fields the mode shows one at a time.
  personalUrlField.element.id = "composio-personal-url-field";
  sdkKeyField.element.id = "composio-sdk-key-field";
  for (const part of [personalUrlField, sdkKeyField]) part.element.dataset.modeControl = "set-composio-mode";
  const googleClient = declaredField(setting("googleWorkspaceOAuthClientId", { kind: "string" }),
    { id: "set-google-workspace-client-id", label: "Google OAuth client ID", placeholder: "…apps.googleusercontent.com", clearable: true });
  const googleSecret = declaredField(setting("googleWorkspaceOAuthClientSecret", { kind: "secret", clear: "clearGoogleWorkspaceOAuthClientSecret" }, { has: "hasGoogleWorkspaceOAuthClientSecret" }, "write-only"),
    { id: "set-google-workspace-client-secret", label: "Google OAuth client secret", stateId: "google-workspace-secret-state", clearId: "clear-google-workspace-secret", ctx,
      stateText: has => has ? "configured" : "not configured" });
  const email = declaredField(setting("emailAccountsEnabled", { kind: "boolean" }),
    { id: "set-email-accounts-enabled", look: "switch", title: "Email accounts (IMAP/SMTP)", label: "Enable Email accounts (IMAP/SMTP)" });
  const driveEnabled = declaredField(setting("driveSyncEnabled", { kind: "boolean" }),
    { id: "set-drivesync-enabled", look: "switch", title: ["Google Drive sync ", h("small", null, "Enterprise")], label: "Enable Google Drive sync" });
  const driveKeyFile = declaredField(setting("driveSyncKeyFile", { kind: "string" }),
    { id: "set-drivesync-keyfile", label: "Or a host key-file path", placeholder: "/etc/channelgate/drive-sa.json", clearable: true });
  const driveSubject = declaredField(setting("driveSyncSubject", { kind: "string" }),
    { id: "set-drivesync-subject", label: "Impersonate subject (optional) — a Workspace user email for domain-wide delegation", placeholder: "drive-bot@yourdomain.com", clearable: true });
  const driveInterval = declaredField(setting("driveSyncIntervalMinutes", { kind: "number", min: 1, integer: true }),
    { id: "set-drivesync-interval", label: "Sync interval (minutes)", placeholder: "15", fallback: 15 });
  const driveConflict = declaredField(setting("driveSyncConflict", { kind: "choice", values: ["newer", "older", "larger", "path1", "path2"] }), {
    id: "set-drivesync-conflict",
    label: "Conflict resolution — when the same file changed on both sides since the last sync",
    options: [
      { value: "newer", label: "newer wins" },
      { value: "older", label: "older wins" },
      { value: "larger", label: "larger wins" },
      { value: "path1", label: "local wins" },
      { value: "path2", label: "Drive wins" },
    ],
    fallback: "newer",
  });
  const perplexityEnabled = declaredField(setting("perplexityResearchEnabled", { kind: "boolean" }, { path: "perplexityResearch.enabled" }),
    { id: "set-perplexity-research-enabled", look: "switch", title: "Perplexity research", label: "Enable Perplexity research" });
  const perplexityToken = declaredField(setting("perplexitySessionToken", { kind: "secret", clear: "clearPerplexitySessionToken" }, { has: "perplexityResearch.hasSessionToken" }, "write-only"), {
    id: "set-perplexity-session-token",
    label: "Subscription session token",
    stateId: "perplexity-session-state",
    clearId: "clear-perplexity-session-token",
    maxlength: 16384,
    stateText: has => (has ? "configured" : "not configured"),
    hint: ["Run ", h("code", null, "pwm login"), " on your computer and paste the token from ", h("code", null, "~/.config/perplexity-web-mcp/token"),
      ", or copy the value of the ", h("code", null, "__Secure-next-auth.session-token"),
      " cookie from your signed-in Perplexity browser. Paste only the value. The token is write-only; replace it here if the session expires."],
    ctx,
  });
  const publicLinks = declaredField(setting("publicFileLinksEnabled", { kind: "boolean" }),
    { id: "set-public-file-links-enabled", look: "switch", title: "Public file links", label: "Enable Public file links" });
  const group = declaredGroup(ctx, [personalUrlField, sdkKeyField, googleClient, googleSecret, perplexityEnabled, perplexityToken, publicLinks, email, driveEnabled, driveKeyFile, driveSubject, driveInterval, driveConflict]);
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
        personalUrlField.element,
        sdkKeyField.element),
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
    h("article", { class: "setcard", dataset: { setkey: "gmail google oauth direct connections" } },
      h("h4", null, "Google Workspace · direct connections"),
      h("p", { class: "desc" }, "Configure a Google Web application OAuth client with Use this client for an AI-powered agent enabled. Enable Gmail API and Gmail MCP API in its Cloud project. Each person connects their own Gmail account in Activity → Settings → Connections."),
      h("div", { class: "setfield-grid" }, googleClient.element, googleSecret.element),
      h("p", { class: "desc", attrs: { id: "google-workspace-callback" } })),
    h("article", { class: "setcard", dataset: { featureToggle: "set-email-accounts-enabled" } },
      email.element,
      h("p", { class: "desc" }, "Connect personal or conversation mailboxes. Switching off email keeps saved accounts.")),
    h("article", { class: "setcard", dataset: { featureToggle: "set-drivesync-enabled", setkey: "gdrive rclone sync" } },
      driveEnabled.element,
      h("p", { class: "desc" }, "Sync linked conversation folders with Google Drive using rclone."),
      h("div", { class: "feature-fields", attrs: { hidden: true } },
        h("div", { class: "setfield-grid" },
          h("div", null,
            field(["Service-account key (JSON) ", h("span", { class: "state", attrs: { id: "drivesync-key-state" } }), " — share each linked folder with this account."],
              h("textarea", { attrs: { id: "set-drivesync-keyjson", rows: 4, placeholder: '{ "type": "service_account", "project_id": "…", "private_key": "…", "client_email": "…@….iam.gserviceaccount.com" }' } })),
            h("label", { class: "toggle" }, h("input", { attrs: { type: "checkbox", id: "clear-drivesync-keyjson" } }), " Remove the stored key")),
          h("div", null, driveKeyFile.element, driveSubject.element)),
        h("div", { class: "setfield-grid" },
          driveInterval.element,
          driveConflict.element,
          field("rclone binary path (blank = find on PATH; set an absolute path if the daemon runs as a systemd service with a minimal PATH)",
            h("input", { attrs: { id: "set-drivesync-rclone", type: "text", placeholder: "rclone" } }))),
        h("div", { class: "row drivesync-actions" },
          h("button", { class: "ghost", attrs: { type: "button", id: "drivesync-sync-all", title: "Run one sync pass for every channel with a Drive folder linked, now (uses the saved settings)" } }, "Sync all now"),
          h("span", { class: "hint", attrs: { id: "drivesync-sync-all-result" } })))),
    h("article", { class: "setcard", attrs: { id: "perplexity-research-card" }, dataset: { featureToggle: "set-perplexity-research-enabled" } },
      perplexityEnabled.element,
      h("p", { class: "desc" }, "Use a shared Perplexity subscription for research through the unofficial web bridge."),
      h("div", { class: "feature-fields", attrs: { hidden: true } }, perplexityToken.element)),
    h("article", { class: "setcard", dataset: { featureToggle: "set-public-file-links-enabled" } },
      publicLinks.element,
      h("p", { class: "desc" }, "Anyone with a link can download its file for up to 48 hours. Switching this off invalidates outstanding links. Requires a Public URL.")));

  const $ = <T extends Element = HTMLInputElement>(id: string) => byId<T>(element, id);
  // ── Composio ───────────────────────────────────────────────────────────────────────────────
  const mode = $<HTMLSelectElement>("set-composio-mode");
  const sdkOption = mode.querySelector<HTMLOptionElement>('option[value="sdk"]')!;
  const sdkKeyInput = $("set-composio-sdk-key");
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
    keyJson: $<HTMLTextAreaElement>("set-drivesync-keyjson"), clearKey: $("clear-drivesync-keyjson"),
    keyState: $<HTMLElement>("drivesync-key-state"), rclone: $("set-drivesync-rclone"),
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

  return {
    sec: "integrations",
    element,
    declared: group.fields,
    paint(s) {
      group.paint(s);
      let publicUrl = "";
      try { if (typeof s.publicUrl === "string" && s.publicUrl) publicUrl = new URL(s.publicUrl).origin; } catch { /* The public URL setting explains an invalid URL. */ }
      const callback = publicUrl ? `${publicUrl}/activity/direct-connections/callback` : "<your gateway public URL>/activity/direct-connections/callback";
      $<HTMLElement>("google-workspace-callback").textContent = `Register this authorized redirect URI in Google: ${callback}`;
      mode.value = s.composioMode === "sdk" ? "sdk" : "personal";
      const stored: Settings = s.composioSdkPolicy || {};
      multi.checked = stored.multiAccount !== false;
      max.value = String(stored.maxAccountsPerToolkit ?? 5);
      appMode.value = stored.allowedApps == null ? "all" : "selected";
      apps.value = (stored.allowedApps || []).join(", ");
      entitleComposio(s.composioSdk?.entitled === true);

      drive.keyJson.value = "";
      drive.clearKey.checked = false;
      drive.keyState.textContent = s.hasDriveSyncKeyJson
        ? `· key set${s.driveSyncKeyEmail ? " · share folders with " + s.driveSyncKeyEmail : ""}`
        : "· no key";
      drive.rclone.value = s.driveSyncRclonePath && s.driveSyncRclonePath !== "rclone" ? s.driveSyncRclonePath : "";
    },
    read() {
      const form: Form = {
        ...group.read(),
        composioMode: mode.value,
        composioSdkPolicy: {
          multiAccount: multi.checked,
          maxAccountsPerToolkit: Number(max.value),
          allowedApps: appMode.value === "all" ? null : words(apps.value),
        },
        driveSyncRclonePath: drive.rclone.value,
      };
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
