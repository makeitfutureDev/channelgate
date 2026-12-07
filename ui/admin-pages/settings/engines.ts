// Settings → Engine licenses, ported from the admin shell (public/index.html markup and templates,
// public/app.js paintQwenProviders/paintTerminalHarnesses and their parts of the save): the licenses
// the gateway may use, one card per Anthropic-compatible provider license and per terminal-login
// license the settings answer declares, and what each kind of license needs.
//
// The license list itself (switches, add, edit, verify, sign in, remove) is the admin shell's
// license manager (public/admin-licenses.js), mounted into this section's box: its switches are
// saved with the page's Save, everything else is a request of its own. A provider card's API key is
// write-only: has and last four in the answer, sent only when typed, revealed only through the
// shell's re-check.
import { h } from "../../kit/dom.ts";
import type { Form, Settings, SettingsContext, SettingsSection } from "./context.ts";
import { clearToggle, isArmed, secretField, type SecretField, settingsSection, tokenState } from "./fields.ts";

// Copy a command with the clipboard API, or (a self-hosted page over HTTP has none) through a
// hidden text area the user's click selects.
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const buffer = h("textarea", { class: "copy-buffer", attrs: { readonly: true, tabindex: -1 }, aria: { hidden: "true" } });
    buffer.value = text;
    document.body.append(buffer);
    try {
      buffer.select();
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      buffer.remove();
    }
  }
}

interface ProviderCard {
  card: HTMLDetailsElement;
  read(form: Form): void;
}

// The license's card is open while its license is on, unless the admin opened or closed it by hand.
function disclosure(card: HTMLDetailsElement, id: string, on: boolean, manual: ReadonlyMap<string, boolean>) {
  card.querySelector(".setcard-state")!.textContent = on ? "On" : "Off";
  card.open = manual.get(id) ?? on;
}

export function enginesSection(ctx: SettingsContext): SettingsSection {
  const engines = ctx.host.engines;
  const box = h("div", { class: "lic-groups", attrs: { id: "engine-enabled-box" } });
  const help = h("details", { class: "setcard" },
    h("summary", null, h("h4", null, "What each kind needs")),
    h("ul", { class: "lic-kinds-help" },
      h("li", null, h("strong", null, "Sign-in"), " — a name and a plan type. Codex signs in here with a ChatGPT device code; Claude Code gives you one command to run on the gateway host."),
      h("li", null, h("strong", null, "API key or custom server"), " — the server address and a key, plus the model ids it serves. For Claude Code the server must speak the Anthropic Messages API; for Codex it must speak the OpenAI ", h("em", null, "Responses"), " API (a server that only offers chat completions will not work)."),
      h("li", null, h("strong", null, "Amazon Bedrock"), " — the region and a Bedrock API key (not an AWS access key or SSO login)."),
      h("li", null, h("strong", null, "Google Vertex AI"), " — the project, the location and a service-account key file. The gateway keeps the key and hands runs short-lived tokens."),
      h("li", null, h("strong", null, "Microsoft Azure"), " — your resource’s endpoint and its key, and for Codex the deployment names.")),
    h("p", { class: "desc" }, "In a container a run never holds the real key: it holds a placeholder the gateway swaps in on that license’s own server only."));
  const element = settingsSection("engine-licenses", "Agents", "Engine licenses",
    h("details", { class: "setcard", attrs: { open: true } },
      h("summary", null, h("h4", null, "Licenses the gateway may use"), h("span", { class: "setcard-hint" }, "Enabled licenses and sign-ins")),
      h("p", { class: "desc" },
        "A harness is the coding agent CLI that runs a turn; each one below lists its licenses. A license is one way a harness reaches a model: a sign-in (a subscription, business or enterprise plan), an API key, a custom server, or a cloud account on Amazon Bedrock, Google Vertex AI or Microsoft Azure. Add as many as you need with ",
        h("strong", null, "Add license"), "; each one then shows a ", h("strong", null, "Sign in"), " button or command, or is checked against its server with ", h("strong", null, "Verify"), "."),
      h("div", { class: "lic-manager" }, box),
      h("p", { class: "desc" },
        "Switch off a license you don't have set up: it disappears from every picker (here, per channel, and the ", h("code", null, "/model"), " wizard), is never used as a failover target, and any channel or thread still pointing at it runs on one that is on instead. At least one must stay on. Where a harness has a single license, pickers show the harness alone. The switches are saved with ",
        h("strong", null, "Save"), "; adding, editing, verifying and removing a license take effect at once.")),
    help);

  let cards: ProviderCard[] = [];

  // One card per terminal-login license: its command, and its default model and effort.
  function terminalCard(harness: Settings, s: Settings): ProviderCard {
    const model = h("select", { dataset: { role: "default-model" } });
    const effort = h("select", { dataset: { role: "default-effort" } });
    const copied = h("span", { class: "state", attrs: { role: "status" }, aria: { live: "polite" }, dataset: { role: "copy-state" } });
    const copy = h("button", { class: "ghost", attrs: { type: "button" }, aria: { label: `Copy ${harness.label} terminal command` }, dataset: { role: "copy-command" } }, "Copy command");
    copy.addEventListener("click", async () => {
      copied.textContent = "Copying…";
      copied.textContent = await copyText(harness.command) ? "Copied" : "Could not copy — select the command and copy it manually.";
      copy.focus();
    });
    const card = h("details", { class: "setcard terminal-harness-card", dataset: { engineId: harness.id } },
      h("summary", null, h("h4", { dataset: { role: "label" } }, harness.label), h("span", { class: "setcard-state" })),
      h("p", { class: "desc", dataset: { role: "description" } }, harness.description),
      h("p", { class: "desc" }, "Optional: switch this license on under ", h("em", null, "Engine licenses"), ", save, then configure its dedicated login in a terminal on the gateway server."),
      h("div", { class: "field" },
        h("span", null, "Terminal command"),
        h("pre", null, h("code", { dataset: { role: "command" } }, harness.command)),
        h("div", { class: "row-actions" }, copy, copied)),
      h("label", { class: "field" }, h("span", null, "Default model"), model, h("em", { class: "state" }, "Blank uses the isolated login's provider default.")),
      h("label", { class: "field" }, h("span", null, "Default effort"), effort));
    engines?.models(model, harness.id, s[harness.modelField] || "", "provider default");
    engines?.efforts(model, effort, harness.id, s[harness.effortField]);
    return {
      card,
      read(form) {
        form[harness.modelField] = model.value;
        form[harness.effortField] = effort.value;
      },
    };
  }

  // One card per Anthropic-compatible provider license: its write-only key, endpoint and defaults.
  function providerCard(p: Settings, manifests: readonly Settings[]): ProviderCard {
    const keyInput = h("input", { attrs: { type: "password", placeholder: "leave blank to keep current", autocomplete: "new-password" }, dataset: { role: "api-key" } });
    const clear = h("button", { class: "clear-tok", attrs: { type: "button" }, dataset: { role: "clear-key" } }, "clear");
    // An endpoint the provider ships is a placeholder (blank keeps it); one only the operator can
    // know is not, so the box says so instead of implying a default exists.
    const url = h("input", { attrs: { type: "text", placeholder: p.defaultBaseUrl || "required — paste your account's endpoint" }, dataset: { role: "base-url" } });
    url.value = p.baseUrl || "";
    const model = h("select", { dataset: { role: "default-model" } });
    const effort = h("select", { dataset: { role: "default-effort" } });
    // Say WHERE the list came from: a stale shipped list and a live account list look identical in
    // a picker, and the difference decides whether a missing model is a typo or a missing key.
    const catalog = manifests.find(m => m.id === p.id)?.modelCatalog;
    const catalogNote = catalog?.source === "live"
      ? `Read from the account itself${catalog.refreshedAt ? ` · refreshed ${new Date(catalog.refreshedAt).toLocaleString()}` : ""}.`
      : (p.hasApiKey
        ? "Built-in list — the account's own list could not be read. Check the key and endpoint, then reload."
        : "Built-in list. Save an API key to read the account's own models.");
    const card = h("details", { class: "setcard qwen-provider-card", dataset: { engineId: p.id } },
      h("summary", null, h("h4", { dataset: { role: "label" } }, p.label), h("span", { class: "setcard-state" })),
      h("p", { class: "desc" },
        h("span", { dataset: { role: "description" } }, p.description || ""),
        " An optional license of the Claude Code harness: the same CLI pointed at this provider, so it keeps the CLI’s tool loop, approval cards, connectors and skills. It is ",
        h("strong", null, "off until you switch it on"), " under ", h("em", null, "Settings → Engine licenses"),
        ". Your Anthropic login is never sent to this provider, a turn moves to or from this license only in a conversation whose selection names it beside other Claude Code licenses (",
        h("em", null, "Any license"), " or ", h("em", null, "If it fails, also use"),
        ") — never through the automatic failover between Claude Code and Codex — and because the provider reports no usable dollar cost its turns are recorded with tokens only."),
      h("label", { class: "field" },
        h("span", null, "API key ", h("em", { class: "state", dataset: { role: "key-state" } }, tokenState(p.hasApiKey, p.apiKeyLast4))),
        keyInput,
        h("div", { class: "tok-foot" }, clear),
        h("em", { class: "state" }, "Gateway-wide and write-only — a channel cannot set or read it. Without a key the harness fails closed instead of falling back to your Anthropic account.")),
      h("label", { class: "field" },
        h("span", null, "Anthropic-compatible base URL"),
        url,
        h("em", { class: "state", dataset: { role: "endpoint-hint" } }, p.endpointHint || "")),
      h("label", { class: "field" },
        h("span", null, "Default model"),
        model,
        h("em", { class: "state", dataset: { role: "catalog-note" } }, catalogNote)),
      h("label", { class: "field" }, h("span", null, "Default effort"), effort));
    const key: SecretField = secretField(keyInput, ctx);
    key.set({ has: Boolean(p.hasApiKey), last4: p.apiKeyLast4 || "", fetch: ctx.reveal(p.apiKeyField) });
    clearToggle(clear, ctx.markDirty);
    engines?.models(model, p.id, p.defaultModel || "", "provider default");
    engines?.efforts(model, effort, p.id, p.defaultEffort);
    return {
      card,
      read(form) {
        form[p.baseUrlField] = url.value;
        form[p.defaultModelField] = model.value;
        form[p.defaultEffortField] = effort.value;
        const typed = key.value();
        if (typed) form[p.apiKeyField] = typed;
        if (isArmed(clear)) form[`clear${p.apiKeyField[0].toUpperCase()}${p.apiKeyField.slice(1)}`] = true;
      },
    };
  }

  return {
    sec: "engine-licenses",
    element,
    paint(s) {
      // Keep a card the admin opened or closed by hand across a save or repaint.
      const manual = new Map<string, boolean>();
      for (const { card } of cards) {
        const id = card.dataset.engineId ?? "";
        if (card.open !== (engines?.enabled()[id] !== false)) manual.set(id, card.open);
        card.remove();
      }
      const manifests: Settings[] = Array.isArray(s.engines) ? s.engines : [];
      cards = [
        ...(Array.isArray(s.terminalHarnesses) ? s.terminalHarnesses : []).map(harness => terminalCard(harness, s)),
        ...(Array.isArray(s.qwenProviders) ? s.qwenProviders : []).map(p => providerCard(p, manifests)),
      ];
      // Siblings of the other cards, before the help, so search and navigation treat them alike.
      for (const { card } of cards) {
        disclosure(card, card.dataset.engineId ?? "", engines?.enabled()[card.dataset.engineId ?? ""] !== false, manual);
        element.insertBefore(card, help);
      }
      engines?.licenses(box);
    },
    read() {
      const form: Form = {};
      for (const card of cards) card.read(form);
      return form;
    },
  };
}
