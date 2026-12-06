// Settings → Chat operating manual: the pages of the manual every conversation receives that an
// admin saved over the shipped ones (the gateway_guide tool's `update`), and whether each is older
// than the shipped page today.
//
// Like License & usage it has its own endpoint (src/web/routes/gateway-guide.ts, contract
// ui/contracts/gateway-guide.ts) and is not part of the settings form: it paints and reads no
// settings field, never marks the page edited, and the global Save neither sends nor repaints it.
// It reads the list on mount and each time the page is shown again. Compare opens a dialog with the
// unified diff (saved page → shipped page, and, when the page's shipped base is known, what the
// shipped page changed since); Keep mine marks the saved page reviewed; Reset to shipped deletes it.
// Both ask first and answer with the fresh list. The stale count shows in the section heading,
// which is where the category navigation reads each category's name.
//
// Nothing here names a chat system: a platform page's label comes from the server's registry.
import type { GatewayGuideChange, GatewayGuideComparison, GatewayGuideStatus, GuideCompareAgainst, GuidePage, GuidePageState } from "../../contracts/gateway-guide.ts";
import { h } from "../../kit/dom.ts";
import { plural } from "../../kit/format.ts";
import type { SettingsContext, SettingsSection } from "./context.ts";
import { byId } from "./fields.ts";

export const STATE_LABEL: Readonly<Record<GuidePageState, string>> = {
  current: "Current",
  stale: "Older than shipped",
  redundant: "Same as shipped",
  "new-page": "New page",
  unknown: "Unknown",
};
const STATES = new Set(Object.keys(STATE_LABEL));

// A date as YYYY-MM-DD in UTC, as the gateway_guide tool writes it ("" when unknown).
export const day = (iso?: unknown) => {
  const time = typeof iso === "string" ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : "";
};

// The answer's pages, each field checked: an older or partial answer renders rather than breaks.
export function guidePages(answer: unknown): GuidePage[] {
  const files = answer && typeof answer === "object" ? (answer as { files?: unknown }).files : null;
  if (!Array.isArray(files)) return [];
  return files.flatMap((entry): GuidePage[] => {
    if (!entry || typeof entry !== "object" || typeof entry.file !== "string" || !entry.file) return [];
    const state = STATES.has(entry.state) ? entry.state as GuidePageState : "unknown";
    return [{ ...entry, state }];
  });
}

// The summary line above the list.
export function guideSummary(pages: readonly GuidePage[]): string {
  if (!pages.length) return "Every page is the shipped default.";
  const stale = pages.filter(page => page.state === "stale").length;
  if (stale) return `${plural(stale, "saved page")} ${stale === 1 ? "is" : "are"} older than the shipped manual.`;
  return `${plural(pages.length, "saved page")}; none is older than the shipped manual.`;
}

// The facts under a page's name: when it was saved and when the shipped page last changed.
export function pageFacts(page: GuidePage): string {
  const facts = [];
  if (day(page.savedAt)) facts.push(`Saved ${day(page.savedAt)}`);
  if (page.state !== "new-page" && day(page.shippedChangedAt)) facts.push(`shipped page changed ${day(page.shippedChangedAt)}`);
  if (page.identicalTo?.commit) facts.push(`identical to the shipped page of ${day(page.identicalTo.date) || page.identicalTo.commit.slice(0, 8)}`);
  if (page.state === "new-page") facts.push("no shipped page has this name");
  return facts.join(" · ");
}

// A diff as lines, each added or removed line marked for its colour.
function diffLines(diff: string) {
  return diff.split("\n").map(line => {
    const kind = line.startsWith("+++") || line.startsWith("---") ? "head" : line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "";
    return h("span", { class: kind ? `diff-${kind}` : undefined }, line + "\n");
  });
}

export function guideSection(ctx: SettingsContext): SettingsSection & { load(): Promise<void> } {
  const element = h("section", { class: "setsec", attrs: { id: "set-guide" }, dataset: { sec: "guide", group: "Administration" }, aria: { labelledby: "set-guide-h" } },
    h("header", { class: "setsec-head" },
      h("h3", { attrs: { id: "set-guide-h" } }, "Chat operating manual", h("em", { class: "state guide-stale-count", attrs: { id: "guide-stale-count", hidden: true } }))),
    h("article", { class: "setcard", dataset: { setkey: "gateway usage guide manual customized override stale compare reset keep" } },
      h("h4", null, "Admin-saved pages"),
      h("p", { class: "desc" },
        "Every conversation receives the chat operating manual with its first message. An admin can save their own version of any page; ",
        "a saved page replaces the shipped one for good, so it also hides every later change to the shipped page. ",
        "Compare a saved page with the shipped one, keep it once reviewed, or reset it to the shipped page."),
      h("p", { class: "guide-summary", attrs: { id: "guide-summary", role: "status" } }, "Loading…"),
      h("div", { class: "guide-pages", attrs: { id: "guide-pages" } }),
      h("p", { class: "guide-msg", attrs: { id: "guide-msg", role: "status" } })));

  const $ = <T extends Element = HTMLElement>(id: string) => byId<T>(element, id);
  const summary = $("guide-summary"), list = $("guide-pages"), count = $("guide-stale-count"), msg = $("guide-msg");
  let pages: GuidePage[] = [];
  let busy = false;

  function paint(answer: GatewayGuideStatus | GatewayGuideChange) {
    pages = guidePages(answer);
    const stale = pages.filter(page => page.state === "stale").length;
    count.textContent = stale ? ` · ${stale} older than shipped` : "";
    count.hidden = !stale;
    summary.textContent = guideSummary(pages);
    list.replaceChildren(...pages.map(row));
  }

  function row(page: GuidePage) {
    const added = page.state === "new-page";
    const button = (action: string, label: string, look = "ghost") =>
      h("button", { class: look, attrs: { type: "button" }, dataset: { action, file: page.file }, aria: { label: `${label}: ${page.file}` } }, label);
    return h("div", { class: "dz-row guide-row", dataset: { file: page.file, state: page.state } },
      h("div", { class: "t" },
        h("code", null, page.file),
        page.platformLabel ? h("span", { class: "guide-platform" }, ` · ${page.platformLabel}`) : null,
        " ",
        h("em", { class: ["guide-chip", `guide-chip-${page.state}`] }, STATE_LABEL[page.state]),
        h("small", null, pageFacts(page))),
      added ? null : button("compare", "Compare"),
      added || page.state === "current" ? null : button("keep", "Keep mine"),
      button("reset", added ? "Remove…" : "Reset to shipped…", "dz-btn"));
  }

  async function load() {
    try {
      paint(await ctx.api.get<GatewayGuideStatus>("/api/gateway-guide"));
    } catch (error) {
      summary.textContent = `Couldn't read the saved pages: ${(error as Error).message}`;
    }
  }

  // ── Compare: a dialog with the diff, and a second tab for what the shipped page changed since. ─
  function compare(page: GuidePage) {
    const title = `guide-compare-title`;
    const tabs: { against: GuideCompareAgainst; label: string }[] = [{ against: "shipped", label: "Saved page → shipped page" }];
    if (page.base) tabs.push({ against: "base", label: "What shipped changed since" });
    const pre = h("pre", { class: "guide-diff", attrs: { id: "guide-diff", tabindex: "0" } });
    const note = h("p", { class: "guide-diff-note", attrs: { id: "guide-diff-note", role: "status" } });
    const tabButtons = tabs.map(tab => h("button", { class: "ghost", attrs: { type: "button", role: "tab" }, dataset: { against: tab.against }, aria: { selected: "false", controls: "guide-diff" } }, tab.label));
    const close = h("button", { class: "cg-dialog-ok", attrs: { type: "button" } }, "Close");
    const dialog = h("dialog", { class: "modal-card cg-dialog guide-compare", attrs: { id: "guide-compare" }, aria: { labelledby: title } },
      h("h3", { attrs: { id: title } }, "Compare ", h("code", null, page.file)),
      h("div", { class: "guide-tabs", attrs: { role: "tablist" } }, tabButtons),
      note, pre,
      h("div", { class: "modal-foot" }, close));
    let shown: GuideCompareAgainst | "" = "";
    async function show(against: GuideCompareAgainst) {
      shown = against;
      for (const tab of tabButtons) tab.setAttribute("aria-selected", String(tab.dataset.against === against));
      note.textContent = "Loading…";
      pre.replaceChildren();
      try {
        const answer = await ctx.api.get<GatewayGuideComparison>(`/api/gateway-guide/compare?file=${encodeURIComponent(page.file)}&against=${against}`);
        if (shown !== against) return;
        note.textContent = answer.identical ? "The two are the same."
          : answer.truncated ? "The difference is long: only its first part is shown." : "";
        pre.replaceChildren(...diffLines(String(answer.diff ?? "")));
      } catch (error) {
        if (shown === against) note.textContent = (error as Error).message;
      }
    }
    for (const tab of tabButtons) tab.addEventListener("click", () => void show(tab.dataset.against as GuideCompareAgainst));
    close.addEventListener("click", () => dialog.close());
    const previous = document.activeElement as HTMLElement | null;
    dialog.addEventListener("close", () => { dialog.remove(); previous?.focus?.(); }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
    close.focus();
    void show("shipped");
  }

  // ── Keep mine and Reset: asked first, then one request; the answer is the fresh list. ───────
  async function act(page: GuidePage, action: "keep" | "reset") {
    const added = page.state === "new-page";
    const question = action === "keep"
      ? { title: "Keep your saved page?", body: `“${page.file}” stays as saved and is marked reviewed against today's shipped page. It is flagged again only when the shipped page changes.`, confirmLabel: "Keep mine" }
      : added
        ? { title: "Remove the added page?", body: `“${page.file}” is a page an admin added; no shipped page has that name. It is deleted, and every conversation stops receiving it with its next message.`, confirmLabel: "Remove page", danger: true }
        : { title: "Reset to the shipped page?", body: `The saved “${page.file}” is deleted. Every conversation gets the shipped page with its next message.`, confirmLabel: "Reset to shipped", danger: true };
    if (!(await ctx.confirm(question))) return;
    busy = true;
    for (const control of list.querySelectorAll<HTMLButtonElement>("button")) control.disabled = true;
    msg.textContent = action === "keep" ? "Keeping…" : "Resetting…";
    try {
      const answer = await ctx.api.post<GatewayGuideChange>(`/api/gateway-guide/${action}`, { file: page.file });
      paint(answer);
      msg.textContent = action === "keep" ? `✓ Kept “${page.file}”, marked reviewed.`
        : added ? `✓ Removed “${page.file}”.` : `✓ Reset “${page.file}” to the shipped page.`;
    } catch (error) {
      msg.textContent = "✗ " + (error as Error).message;
      await load();
    } finally {
      busy = false;
      for (const control of list.querySelectorAll<HTMLButtonElement>("button")) control.disabled = false;
    }
  }

  list.addEventListener("click", event => {
    const node = event.target instanceof Node && event.target.nodeType === Node.ELEMENT_NODE ? event.target as Element : null;
    const target = node?.closest<HTMLButtonElement>("button[data-action]") ?? null;
    const page = target ? pages.find(entry => entry.file === target.dataset.file) : undefined;
    if (!target || !page || busy) return;
    const action = target.dataset.action;
    if (action === "compare") compare(page);
    else if (action === "keep" || action === "reset") void act(page, action);
  });

  void load();

  return {
    sec: "guide",
    element,
    load,
    shown() { if (!busy) void load(); },
  };
}
