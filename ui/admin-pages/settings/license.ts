// Settings → License & usage, ported from the admin shell (public/index.html markup, public/app.js
// loadLicense/paintLicense, the rates tables and the license fields of the settings form).
//
// The License card has its own endpoint (GET /api/license), not a part of /api/settings: its state
// machine has a clock in it and the usage ledger is per-month data. Everything on the card comes
// from the licensing platform's answer and is shown as text. The key itself is write-only: has and
// last four in the listing, its value only through the shell's re-check (POST /api/secrets/reveal).
// The features the license grants also gate controls of the shell's own sections, which the shell
// is told about (licensePainted).
import { type Child, h } from "../../kit/dom.ts";
import type { Form, Settings, SettingsContext, SettingsSection } from "./context.ts";
import { byId, clearToggle, isArmed, secretField, tokenState } from "./fields.ts";

const STATE_LABEL: Readonly<Record<string, string>> = {
  no_key: "· no key — 1 conversation",
  valid: "· verified",
  invalid: "· key rejected",
  revoked: "· key revoked",
  expired: "· license expired",
  grace: "· offline grace",
  expired_grace: "· grace expired",
  payload_rejected: "· offline payload rejected",
};

const limit = (value: unknown) => (value === null || value === undefined ? "unlimited" : String(value));
const time = (value: unknown) => (value ? new Date(value as string).toLocaleString() : "—");

// The facts list of a license answer, as [label, value] where a value is text or a code value.
export function licenseFacts(l: Settings): [string, Child][] {
  const facts: [string, Child][] = [
    ["Tier", l.tier === "none" ? "no key" : String(l.tier ?? "")],
    ["Organization", String(l.organization || "—")],
    ["Key", l.hasLicenseKey ? `…${l.licenseKeyLast4 ?? ""} (from ${l.licenseKeySource ?? ""})` : "none"],
    ["Registered channels", limit(l.limits?.channels)],
    ["Registered users", limit(l.limits?.users)],
    ["Conversation threads / channel / month", l.limits?.conversationsPerChannelPerMonth === undefined ? "not reported" : limit(l.limits.conversationsPerChannelPerMonth)],
    ["AI messages / channel / month", limit(l.limits?.messagesPerConversationPerMonth)],
    ["Last verified", time(l.verifiedAt)],
    ["Next check", time(l.nextCheckAt)],
    ["Expires", l.expiresAt ? time(l.expiresAt) : "—"],
    ["Installation id", h("code", null, String(l.installationId || ""))],
    ["Platform", h("code", null, String(l.platformUrl || ""))],
  ];
  if (l.tier !== "free" && l.limits?.conversations !== null) facts.push(["Active channels / month", limit(l.limits?.conversations)]);
  // A rejected offline payload is named in every state: a key verified online can be running next
  // to a broken CHANNELGATE_LICENSE_PAYLOAD.
  if (l.offlinePayloadRejected) facts.push(["Offline payload", `rejected — ${l.offlinePayloadRejected}`]);
  if (l.placeholderPublicKey) facts.push(["Signing key", "PLACEHOLDER — this build cannot verify a production key"]);
  // When the monthly usage counts last reached the licensing platform.
  const report = l.usageReport;
  if (report?.applies) {
    const last = report.lastSentAt ? `${time(report.lastSentAt)} (${report.lastSentMonth || ""})` : "none yet";
    facts.push(["Last usage report", report.warning ? `${last} — ⚠️ ${report.warning}` : last]);
  }
  return facts;
}

// One usage row's bar: its length relative to the cap (or the busiest conversation without one) and
// its tone near and over the cap.
export function usageBar(runs: number, max: number, cap: number | null) {
  const pct = Math.max(2, Math.min(100, (runs / max) * 100));
  const ratio = cap === null ? 0 : runs / cap;
  return { pct, tone: ratio >= 1 ? "over" : ratio >= 0.8 ? "near" : "" };
}

const RATE_FIELDS = { codex: ["input", "cachedInput", "output"], claude: ["input", "cacheWrite5m", "cacheWrite1h", "cacheRead", "output"] } as const;

export function licenseSection(ctx: SettingsContext): SettingsSection & { load(): Promise<void> } {
  const element = h("section", { class: "setsec", attrs: { id: "set-license" }, dataset: { sec: "license", group: "Administration" }, aria: { labelledby: "set-license-h" } },
    h("header", { class: "setsec-head" }, h("h3", { attrs: { id: "set-license-h" } }, "License & usage")),
    h("article", { class: "setcard" },
      h("h4", null, "License ", h("em", { class: "state", attrs: { id: "license-state-chip" } })),
      h("div", { class: "license-banner", attrs: { id: "license-banner", hidden: true } }),
      h("dl", { class: "license-facts", attrs: { id: "license-facts" } }),
      h("label", { class: "field" },
        h("span", null, "License key ", h("em", { class: "state", attrs: { id: "license-key-state" } })),
        h("input", { attrs: { id: "set-license-key", type: "password", placeholder: "leave blank to keep current", autocomplete: "new-password" } }),
        h("em", { class: "state" },
          "Issued to the organization that operates this deployment. Never shared, pooled, or transferred across organizations (LICENSE.md §3.2)."),
        h("div", { class: "tok-foot" },
          h("button", { class: "clear-tok", attrs: { type: "button", id: "clear-license-key" } }, "clear"))),
      h("label", { class: "field" },
        h("span", null, "ChannelGate platform URL"),
        h("input", { attrs: { id: "set-platform-url", type: "text", placeholder: "https://channelgate.dev" } }),
        h("em", { class: "state" }, "Leave blank for the default. Only change this for a staging platform.")),
      h("div", { class: "card-foot" },
        h("button", { class: "ghost", attrs: { type: "button", id: "license-verify" } }, "Verify now"),
        h("em", { class: "state", attrs: { id: "license-verify-msg" } }))),
    h("article", { class: "setcard" },
      h("h4", null, "Usage this month ", h("em", { class: "state", attrs: { id: "license-usage-month" } })),
      h("p", { class: "desc" }, "Messages per conversation in the current UTC month, excluding memory reviews."),
      h("div", { attrs: { id: "license-usage" } })),
    h("details", { class: "setcard", dataset: { setkey: "cost pricing token rates billing" } },
      h("summary", null, h("h4", null, "Model rates & usage estimates")),
      h("div", { class: "field full" },
        h("span", null,
          "Codex standard API-equivalent value — $ per 1M tokens by model, verified 2026-08-16 against ",
          h("a", { attrs: { href: "https://developers.openai.com/api/docs/pricing", target: "_blank", rel: "noopener noreferrer" } },
            "OpenAI pricing"),
          ". \"Cached\" prices cache re-reads; cache writes use 1.25× input and eligible requests above 272K input use OpenAI's long-context multipliers. This is attribution value, not billed ChatGPT spend."),
        h("table", { class: "rates-table", attrs: { id: "codex-rates" } },
          h("thead", null,
            h("tr", null, h("th", null, "Model"), h("th", null, "Input"), h("th", null, "Cached"), h("th", null, "Output"))),
          h("tbody", null))),
      h("div", { class: "field full" },
        h("span", null,
          "Claude $ per 1M tokens by model, verified 2026-09-23 against ",
          h("a", { attrs: { href: "https://platform.claude.com/docs/en/about-claude/pricing", target: "_blank", rel: "noopener noreferrer" } },
            "Anthropic pricing"),
          ". These are used ",
          h("strong", null, "only"),
          " to value Claude sessions the gateway did not launch (Overview → \"Outside the gateway\") — a run that goes through a conversation reports its real cost and is never estimated. \"5m\"/\"1h\" are the two cache-write TTLs and \"Cache read\" the hit rate; the 1M context window carries no premium."),
        h("table", { class: "rates-table", attrs: { id: "claude-rates" } },
          h("thead", null,
            h("tr", null,
              h("th", null, "Model"),
              h("th", null, "Input"),
              h("th", null, "Write 5m"),
              h("th", null, "Write 1h"),
              h("th", null, "Cache read"),
              h("th", null, "Output"))),
          h("tbody", null))),
      h("label", { class: "field" },
        h("span", null,
          "Assume this Claude model when a run recorded none — older runs predate the gateway resolving the model that answered, and would otherwise sit in one \"model unknown\" band on Overview. This changes only which band an already-recorded figure is charted under; it never prices anything, and the Models card says how many runs were filled in this way. Leave blank to keep them unknown."),
        h("input", { attrs: { id: "set-assumed-claude", type: "text", placeholder: "claude-opus-5" } })),
      h("label", { class: "field" },
        h("span", null, "…and the same for Codex."),
        h("input", { attrs: { id: "set-assumed-codex", type: "text", placeholder: "gpt-5.6-sol" } }))));

  const $ = <T extends Element = HTMLElement>(id: string) => byId<T>(element, id);
  const key = secretField($<HTMLInputElement>("set-license-key"), ctx);
  const keyClear = $<HTMLButtonElement>("clear-license-key");
  clearToggle(keyClear, ctx.markDirty);
  const keyState = $("license-key-state"), platformUrl = $<HTMLInputElement>("set-platform-url");
  const assumedClaude = $<HTMLInputElement>("set-assumed-claude"), assumedCodex = $<HTMLInputElement>("set-assumed-codex");
  const tables = { codex: $<HTMLTableElement>("codex-rates"), claude: $<HTMLTableElement>("claude-rates") };
  const usage = $("license-usage");

  function paintLicense(l: Settings) {
    $("license-state-chip").textContent = STATE_LABEL[l.state] || `· ${l.state}`;
    ctx.host.licensePainted?.(l);
    const banner = $("license-banner");
    banner.className = `license-banner ${l.banner?.level || ""}`.trim();
    banner.textContent = l.banner?.text || "";
    banner.hidden = !l.banner;
    $("license-facts").replaceChildren(...licenseFacts(l).flatMap(([label, value]) => [h("dt", null, label), h("dd", null, value)]));

    const ledger = l.usage || { conversations: [], runs: 0, month: "" };
    $("license-usage-month").textContent = ledger.month ? `· ${ledger.month} (UTC)` : "";
    const cap: number | null = l.limits?.messagesPerConversationPerMonth ?? null;
    const rows: Settings[] = Array.isArray(ledger.conversations) ? ledger.conversations : [];
    if (!rows.length) {
      usage.replaceChildren(h("p", { class: "license-usage-empty" }, "No AI messages yet this month."));
      return;
    }
    // Scaled to the cap when there is one, so "how close am I?" reads at a glance.
    const max = cap === null ? Math.max(1, ...rows.map(row => Number(row.runs) || 0)) : cap;
    const limitLine = cap === null
      ? "Unlimited AI messages per channel on this tier — bars are relative to the busiest channel."
      : `Limit: ${cap} AI messages per channel this month. A channel is warned once at 80% and refused at the limit.`;
    usage.replaceChildren(h("p", { class: "license-usage-limit" }, limitLine), ...rows.map(row => {
      const runs = Number(row.runs) || 0;
      const { pct, tone } = usageBar(runs, max, cap);
      const name = `${row.conversationId} · ${row.activeConversations ?? 0} active threads` + (row.admitted ? "" : " (not in this month's allowed set)");
      return h("div", { class: "bar-row" },
        h("span", { class: "bar-name", attrs: { title: name } }, name),
        h("span", { class: "bar-track" }, h("span", { class: ["bar-fill", tone || "plain"], vars: { "--license-bar": `${pct}%` } })),
        h("span", { class: "bar-val" }, `${runs}${cap === null ? "" : ` / ${cap}`}`));
    }));
  }

  async function load() {
    try {
      paintLicense(await ctx.api.get<Settings>("/api/license"));
    } catch (error) {
      usage.replaceChildren(h("p", { class: "license-usage-empty" }, `Couldn't load the license state: ${(error as Error).message}`));
    }
  }

  // "Verify now": one bounded round trip to the platform. It may be slow but it always says what
  // happened.
  const verify = $<HTMLButtonElement>("license-verify"), verifyMsg = $("license-verify-msg");
  verify.addEventListener("click", async () => {
    verify.disabled = true;
    verifyMsg.textContent = "Checking with the ChannelGate platform…";
    try {
      const result = await ctx.api.post<Settings>("/api/license/verify");
      verifyMsg.textContent = result.outcome === "verified"
        ? "Verified."
        : `Check finished: ${result.outcome}${result.detail ? ` (${result.detail})` : ""}`;
      const fresh = await ctx.api.get<Settings>("/api/license");
      paintLicense({ ...result, usage: fresh.usage, usageReport: fresh.usageReport });
    } catch (error) {
      verifyMsg.textContent = `Couldn't verify: ${(error as Error).message}`;
    } finally {
      verify.disabled = false;
    }
  });

  // A per-model rates table: one row per model the server merged, one number per rate field.
  function paintRates(table: HTMLTableElement, rates: unknown, fields: readonly string[]) {
    const body = table.tBodies[0];
    body.replaceChildren(...Object.entries(rates && typeof rates === "object" ? rates as Settings : {}).map(([model, rate]) =>
      h("tr", { dataset: { model } },
        h("td", null, h("code", null, model)),
        fields.map(field => h("td", null, h("input", { attrs: { type: "number", min: "0", step: "0.001", value: Number(rate?.[field] ?? 0) }, dataset: { f: field } }))))));
  }
  function readRates(table: HTMLTableElement) {
    const out: Record<string, Record<string, number>> = {};
    for (const row of table.querySelectorAll<HTMLTableRowElement>("tbody tr[data-model]")) {
      const rate: Record<string, number> = {};
      for (const input of row.querySelectorAll<HTMLInputElement>("input[data-f]")) rate[input.dataset.f!] = Number(input.value || 0);
      out[row.dataset.model!] = rate;
    }
    return out;
  }

  return {
    sec: "license",
    element,
    load,
    paint(s) {
      key.set({ has: Boolean(s.hasLicenseKey), last4: s.licenseKeyLast4 || "", fetch: ctx.reveal("licenseKey") });
      keyState.textContent = tokenState(s.hasLicenseKey, s.licenseKeyLast4);
      platformUrl.value = s.platformUrl || "";
      paintRates(tables.codex, s.codexModelRates, RATE_FIELDS.codex);
      paintRates(tables.claude, s.claudeModelRates, RATE_FIELDS.claude);
      const assumed = s.assumedModels || {};
      assumedClaude.value = assumed.claude ?? "";
      assumedCodex.value = assumed.codex ?? "";
    },
    read(): Form {
      const typed = key.value();
      return {
        ...(typed ? { licenseKey: typed } : {}),
        ...(isArmed(keyClear) ? { clearLicenseKey: true } : {}),
        platformUrl: platformUrl.value,
        codexModelRates: readRates(tables.codex),
        claudeModelRates: readRates(tables.claude),
        assumedModels: { claude: assumedClaude.value.trim(), codex: assumedCodex.value.trim() },
      };
    },
  };
}
