// Shared compact subscription presentation. Self-contained so Activity can embed it under its nonce.
export function createSubscriptionUi() {
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  const stamp = (value) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : "Not yet checked";
  const duration = (minutes) => minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${Math.floor(minutes / 1440)}d ${Math.floor(minutes % 1440 / 60)}h`;
  function reset(value, now = Date.now()) {
    if (!value || !Number.isFinite(Date.parse(value))) return "Reset time unavailable";
    const minutes = Math.ceil((Date.parse(value) - now) / 60_000);
    return minutes <= 0 ? "Reset time passed · awaiting provider update" : `Resets in ${duration(minutes)} · ${stamp(value)}`;
  }
  const valid = (window) => typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100;
  const windows = (row) => (Array.isArray(row.windows) ? row.windows : []).filter((window) => window && valid(window));
  const percent = (value) => value.toLocaleString(undefined, { maximumFractionDigits: 1 });
  const severity = (value) => value >= 90 ? "critical" : value >= 75 ? "warning" : "normal";
  // Older payloads predate kind; connected quota windows are still unambiguous subscription data.
  const isSubscription = (row) => row.kind === "subscription" || (!row.kind && (row.status === "ok" || windows(row).length > 0));
  function meter(window) {
    return `<progress max="100" value="${window.usedPercent}" aria-label="${esc(window.label)} usage">${percent(window.usedPercent)}%</progress><strong>${percent(window.usedPercent)}%</strong>`;
  }
  // One compact meter per subscription, grouped by harness (Claude, Codex, …). Where the header
  // has room each meter is its name, a short line and the percentage; where it does not, the
  // page sets data-fit="compact" on the list and each group becomes its harness label and one
  // ring per subscription. The details live in data-tip (the page's own tooltip) and the
  // aria-label. The ring is SVG attributes (no inline style) so it renders under the page's
  // nonce-only CSP.
  const SHORT_HARNESS = { claude: "Claude", codex: "Codex" };
  function summary(rows) {
    const groups = new Map();
    for (const row of rows.filter(isSubscription)) {
      const key = typeof row.harness === "string" && row.harness ? row.harness : "other";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    const item = (row) => {
      const all = windows(row).sort((a, b) => b.usedPercent - a.usedPercent);
      const strongest = all[0];
      const lines = [row.name, ...(row.stale ? ["Stale data"] : []), ...(all.length ? all.map((window) => `${window.label} ${percent(window.usedPercent)}% · ${reset(window.resetsAt)}`) : ["Usage unavailable"])];
      const ring = `<svg class="subscription-ring" viewBox="0 0 20 20" aria-hidden="true"><circle class="ring-track" cx="10" cy="10" r="7.5" pathLength="100"/>${strongest ? `<circle class="ring-value" cx="10" cy="10" r="7.5" pathLength="100" stroke-dasharray="${Math.max(0, Math.min(100, strongest.usedPercent))} 100"/>` : ""}</svg>`;
      return `<div class="subscription-quick ${strongest ? severity(strongest.usedPercent) : "unavailable"}${row.stale ? " stale" : ""}" tabindex="0" role="img" aria-label="${esc(lines.join(" · "))}" data-tip="${esc(lines.join("\n"))}"><span class="subscription-quick-name">${esc(row.name)}</span>${strongest ? `<progress max="100" value="${strongest.usedPercent}" aria-hidden="true">${percent(strongest.usedPercent)}%</progress>` : ""}${ring}<strong>${strongest ? `${percent(strongest.usedPercent)}%` : "—"}</strong></div>`;
    };
    return [...groups].map(([key, items]) => `<div class="subscription-quick-group" data-harness="${esc(key)}"><span class="subscription-quick-harness" aria-hidden="true">${esc(SHORT_HARNESS[key] || (key === "other" ? "Other" : key))}</span>${items.map(item).join("")}</div>`).join("");
  }
  function expiry(value) {
    const minutes = Math.ceil((Date.parse(value) - Date.now()) / 60_000);
    return minutes > 0 ? `in ${duration(minutes)} · ${stamp(value)}` : `${stamp(value)} · expired`;
  }
  // Administrators only: the default-license badge or button, and where the license is
  // hard-coded (a channel's own license, a pinned thread), listed under a disclosure.
  const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
  function defaults(row) {
    const facts = row.defaults;
    if (!facts || typeof facts !== "object" || typeof row.provider !== "string") return "";
    const channels = (Array.isArray(facts.channels) ? facts.channels : []).filter((item) => item && typeof item === "object");
    const threadChannels = (Array.isArray(facts.threadChannels) ? facts.threadChannels : []).filter((item) => item && typeof item === "object");
    const threads = Number.isSafeInteger(facts.threads) && facts.threads > 0 ? facts.threads : 0;
    const surface = { msteams: "Teams", teams: "Teams", googlechat: "Google Chat", "google-chat": "Google Chat" };
    const label = (item) => `${item.isDM ? "" : "#"}${esc(item.name || item.channelId || "")}${item.platform && item.platform !== "slack" ? ` <span class="subscription-hardcoded-platform">${esc(surface[item.platform] || item.platform)}</span>` : ""}`;
    const action = facts.isDefault ? '<span class="subscription-default-badge">Default license</span>'
      : facts.canBeDefault ? `<button type="button" class="ghost subscription-make-default" data-make-default="${esc(row.provider)}" data-license-name="${esc(row.name || row.provider)}">Make default</button>`
      : facts.why ? `<span class="subscription-default-why">${esc(facts.why)}</span>` : "";
    const summary = channels.length || threads
      ? `Hard-coded in ${plural(channels.length, "channel")}${threads ? ` · ${plural(threads, "pinned thread")}` : ""}` : "";
    const list = [
      ...channels.map((item) => `<li>${label(item)}</li>`),
      ...threadChannels.map((item) => `<li>${label(item)} — ${plural(Number(item.threads) || 0, "pinned thread")}</li>`),
    ].join("");
    const hardcoded = summary
      ? `<details class="subscription-hardcoded" data-hardcoded="${esc(row.provider)}"><summary>${summary}</summary><p>These keep this license when the default changes.</p><ul>${list}</ul></details>`
      : '<p class="subscription-hardcoded-none">Not hard-coded to any channel or thread</p>';
    return `<div class="subscription-defaults">${action ? `<div class="subscription-default-row">${action}</div>` : ""}${hardcoded}</div>`;
  }
  function card(row) {
    const labels = { ok: "Connected", expired: "Login expired", "not-connected": "Not connected", "api-key": "API billing", unavailable: "Usage unavailable", unsupported: "Not supported" };
    const status = Object.hasOwn(labels, row.status) ? row.status : "unavailable";
    const email = typeof row.account?.email === "string" ? row.account.email : "";
    const workspace = typeof row.account?.workspace === "string" ? row.account.workspace : "";
    const account = isSubscription(row) ? `<div class="subscription-account"><span>${email ? esc(email) : "Account unavailable"}</span>${workspace ? `<span class="subscription-workspace">${esc(workspace)}</span>` : ""}</div>` : "";
    const limits = windows(row).map((window) => `<div class="subscription-window ${severity(window.usedPercent)}"><div class="subscription-window-head"><span>${esc(window.label)}</span>${meter(window)}</div><div class="subscription-window-foot">${esc(reset(window.resetsAt))}</div></div>`).join("");
    const credits = row.resetCredits;
    const creditRows = (Array.isArray(credits?.resets) ? credits.resets : []).filter((item) => item && typeof item === "object");
    const banked = creditRows.some((item) => item.paused === true || item.usableNow === false);
    const resetRows = creditRows.map((item) => {
      const count = Number.isSafeInteger(item.remaining) && item.remaining > 1 ? ` (${item.remaining} remaining)` : "";
      const state = item.paused === true ? " (paused)" : item.usableNow === false ? " (when limit reached)" : "";
      const expires = item.expiresAt && Number.isFinite(Date.parse(item.expiresAt)) ? `expires ${esc(expiry(item.expiresAt))}` : "· expiry unavailable";
      return `<p>${esc(item.label || "Reset credit")}${count}${state} ${expires}</p>`;
    }).join("");
    const resets = credits && Number.isSafeInteger(credits.available) && credits.available >= 0
      ? `<div class="subscription-resets"><div><span>Usage limit resets</span><strong>${credits.available} ${banked ? "remaining" : "available"}</strong></div>${resetRows}${credits.available > 0 && creditRows.length === 0 ? "<p>Reset expiry unavailable</p>" : ""}</div>` : "";
    const subscriptionExpiry = row.expiresAt && Number.isFinite(Date.parse(row.expiresAt)) ? `<p class="subscription-expiry">Subscription expires ${esc(expiry(row.expiresAt))}</p>` : "";
    return `<article class="subscription-card${row.stale ? " stale" : ""}"${typeof row.provider === "string" && row.provider ? ` data-license="${esc(row.provider)}"` : ""}><div class="subscription-card-head"><h3>${esc(row.name)}</h3><span class="subscription-plan" title="${esc(row.plan || labels[status])}">${esc(row.plan || labels[status])}</span></div>${account}${row.stale || status !== "ok" ? `<p class="subscription-status ${status}">${row.stale ? "Stale data · " : ""}${labels[status]}</p>` : ""}${row.message ? `<p class="subscription-message">${esc(row.message)}</p>` : ""}${limits || '<p class="subscription-message">No subscription usage data available.</p>'}${resets}${subscriptionExpiry}<p class="subscription-updated">Updated ${esc(stamp(row.updatedAt))}${row.stale ? ` · Last check ${esc(stamp(row.checkedAt))}` : ""}</p>${defaults(row)}</article>`;
  }
  // A license that can never have an account-wide window (a per-channel account, a pay-per-use
  // key) gets one line under the cards instead of an empty card.
  const hasNoQuota = (row) => row.status === "unsupported" || (row.status === "api-key" && windows(row).length === 0);
  function notes(rows) {
    const items = rows.filter(hasNoQuota).map((row) => `<li><strong>${esc(row.name)}</strong> — ${esc(row.message || "No subscription quota.")}</li>`).join("");
    return items ? `<section class="subscription-notes" aria-label="Licenses without a subscription quota"><h3>No subscription quota</h3><ul>${items}</ul></section>` : "";
  }
  // Cards grouped under one heading per harness (Claude Code, Codex, …), in first-seen order.
  const HARNESS_LABELS = { claude: "Claude Code", codex: "Codex" };
  function grouped(rows) {
    const groups = new Map();
    for (const row of rows) {
      const key = typeof row.harness === "string" && row.harness ? row.harness : "other";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    return [...groups].map(([key, items]) => `<section class="subscription-group" aria-label="${esc(HARNESS_LABELS[key] || key)}"><h2 class="subscription-group-title">${esc(HARNESS_LABELS[key] || (key === "other" ? "Other" : key))} <span>${items.length}</span></h2><div class="subscription-grid">${items.map(card).join("")}</div></section>`).join("");
  }
  const cards = (rows) => grouped(rows.filter((row) => !hasNoQuota(row)));
  return { card, cards, grouped, notes, summary, reset, isSubscription, defaults };
}

export const SUBSCRIPTION_CSS = `
.subscription-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,310px),1fr));gap:14px;margin:20px 0;align-items:start}
.subscription-group{grid-column:1/-1;min-width:0}.subscription-group .subscription-grid{margin:10px 0 22px}.subscription-group-title{font-size:15px;margin:0;font-weight:600}.subscription-group-title span{color:var(--muted);font-weight:500;font-size:13px}
.subscription-card{min-width:0;padding:16px 18px;background:var(--panel);border:1px solid var(--line);border-radius:10px}
.subscription-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:12px}.subscription-card h3{font-size:18px;line-height:1.4;margin:0;font-weight:600;min-width:0;overflow-wrap:anywhere}
.subscription-account{display:flex;flex-direction:column;gap:2px;margin:-5px 0 12px;color:var(--muted);font-size:14px;overflow-wrap:anywhere}.subscription-workspace{font-size:13px;opacity:1}
.subscription-plan{color:var(--muted);font-size:13px;border:1px solid var(--line);border-radius:20px;padding:2px 8px;max-width:60%;flex:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-transform:capitalize}
.subscription-notes{margin:4px 0 20px;color:var(--muted);font-size:14px}.subscription-notes h3{font-size:15px;font-weight:600;margin:0 0 6px;color:var(--ink)}.subscription-notes ul{margin:0;padding-left:18px}.subscription-notes li{margin:4px 0;overflow-wrap:anywhere}.subscription-notes strong{color:var(--ink);font-weight:600}
.subscription-status,.subscription-message{color:var(--muted);font-size:14px;margin:8px 0}.subscription-status.expired{color:var(--danger)}
.subscription-window{margin-top:12px}.subscription-window-head{display:grid;grid-template-columns:minmax(80px,1fr) minmax(55px,1fr) auto;align-items:center;gap:10px;font-size:15px;color:var(--muted)}
.subscription-window-head strong,.subscription-quick strong{font-size:22px;font-variant-numeric:tabular-nums;color:var(--ink);font-weight:600;white-space:nowrap}.subscription-window-foot{font-size:13px;color:var(--muted);margin-top:4px;overflow-wrap:anywhere}
.subscription-grid progress,.subscription-quick progress{display:block;width:100%;height:9px;margin:0;border:0;border-radius:10px;overflow:hidden;background:var(--panel-2);accent-color:var(--muted)}
.subscription-grid progress::-webkit-progress-bar,.subscription-quick progress::-webkit-progress-bar{background:var(--panel-2);border-radius:10px}.subscription-grid progress::-webkit-progress-value,.subscription-quick progress::-webkit-progress-value{background:var(--muted);border-radius:10px}.subscription-grid progress::-moz-progress-bar,.subscription-quick progress::-moz-progress-bar{background:var(--muted);border-radius:10px}
.subscription-grid .warning progress,.subscription-quick.warning progress{accent-color:var(--warn)}.subscription-grid .warning progress::-webkit-progress-value,.subscription-quick.warning progress::-webkit-progress-value{background:var(--warn)}.subscription-grid .warning progress::-moz-progress-bar,.subscription-quick.warning progress::-moz-progress-bar{background:var(--warn)}
.subscription-grid .critical progress,.subscription-quick.critical progress{accent-color:var(--danger)}.subscription-grid .critical progress::-webkit-progress-value,.subscription-quick.critical progress::-webkit-progress-value{background:var(--danger)}.subscription-grid .critical progress::-moz-progress-bar,.subscription-quick.critical progress::-moz-progress-bar{background:var(--danger)}
.subscription-updated{color:var(--muted);font-size:13px;margin:12px 0 0;opacity:1}.subscription-resets{margin-top:12px;border-top:1px solid var(--line);padding-top:10px;font-size:14px;color:var(--muted)}.subscription-resets>div{display:flex;justify-content:space-between;gap:10px}.subscription-resets p,.subscription-expiry{font-size:13px;color:var(--muted);margin:5px 0 0}
.subscription-quick-list{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:12px;margin:20px 0}.subscription-quick{display:grid;grid-template-columns:minmax(70px,1fr) minmax(50px,1fr) auto;align-items:center;gap:4px 10px;padding:12px 14px;background:var(--panel);border:1px solid var(--line);border-radius:8px}.subscription-quick-name{font-size:15px;overflow-wrap:anywhere}.subscription-quick small{grid-column:1/-1;color:var(--muted);font-size:13px}.subscription-unavailable{grid-column:2/-1;font-size:14px;color:var(--muted)}.subscription-quick.stale{border-style:dashed}
#subscriptions-notice{color:var(--muted);font-size:15px;margin:12px 0}.subscriptions-head{display:flex;align-items:center;justify-content:space-between;gap:16px;margin:24px 0 10px}.subscriptions-head h1{font-size:24px}.subscriptions-head h1::after{display:none}.subscriptions-copy{color:var(--muted);font-size:15px;margin:0}
.subscription-defaults{margin-top:12px;padding-top:10px;border-top:1px solid var(--line);font-size:13px;color:var(--muted);display:flex;flex-direction:column;gap:6px}.subscription-default-row{display:flex;align-items:center;gap:8px}.subscription-default-badge{color:var(--ink);font-weight:600;border:1px solid var(--line);border-radius:20px;padding:2px 10px;background:var(--panel-2)}.subscription-make-default{font:inherit;font-size:13px;padding:4px 10px;border:1px solid var(--line);border-radius:7px;background:var(--panel);color:var(--ink);cursor:pointer}.subscription-make-default:disabled{opacity:.6;cursor:default}
.subscription-hardcoded summary{cursor:pointer;color:var(--ink)}.subscription-hardcoded p,.subscription-hardcoded-none{margin:4px 0 0;font-size:13px;color:var(--muted)}.subscription-hardcoded ul{margin:4px 0 0;padding-left:18px;max-height:220px;overflow:auto}.subscription-hardcoded li{overflow-wrap:anywhere;margin:2px 0}.subscription-hardcoded-platform{font-size:11px;border:1px solid var(--line);border-radius:10px;padding:0 6px}
@media(max-width:420px){.subscription-card{padding:14px}.subscription-window-head{gap:8px}}
`;
