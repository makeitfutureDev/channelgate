// The Activity page's thread Settings panel: what one thread runs on (harness, license, model,
// effort) and, behind the "Change" choice at its top, what the conversation the thread is in
// runs on by default. Both are shown and changed through the settings layer's JSON routes as the
// Activity router mounts them (./activity-thread-settings.ts). Self-contained and serialized into the page by
// activity-page.js, like ./skills-page.js: nothing here is imported at runtime in the browser.
//
// The panel decides nothing. Every row is a view the server sent (its value, where an inherited
// value comes from, its choices, and why it cannot be changed when it cannot); a save sends only
// the settings the person moved, with the stored rows the form was filled from, so a form that
// went stale is refused by the server and filled again instead of overwriting somebody's change.

// The row action's label and state, set by the Activity table for each thread it lists. First in
// the file on purpose: `node --check` (npm run check:static) reads a TypeScript file as a module
// only once it meets module syntax, so an export comes before the first type annotation.
export const THREAD_SETTINGS_ACTION = Object.freeze({ label: "Settings", state: "settings", operation: "settings" });

const icon = (svg: string): string => `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
const SLIDERS = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'><g fill='none' stroke='white' stroke-width='2' stroke-linecap='round'><path d='M4 7h8M20 7h-1M4 17h1M12 17h8'/><circle cx='15.5' cy='7' r='2.5'/><circle cx='8.5' cy='17' r='2.5'/></g></svg>";

// After the layout stylesheet: one more 28px action per row needs 32px more in the Actions column.
export const THREAD_SETTINGS_CSS = `
@media(min-width:1101px){:root{--col-actions:224px}}
.toggle[data-state=settings]{--icon:${icon(SLIDERS)}}
.thread-settings{width:min(460px,calc(100% - 32px))}
.thread-settings .thread-settings-thread{margin:0 0 6px;color:var(--ink);font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.thread-settings-form{display:grid;gap:12px;margin:14px 0 4px}
.thread-settings-row{display:grid;gap:4px}
.thread-settings-row label{font-size:12px;font-weight:600;color:var(--ink-2)}
.thread-settings-row select{width:100%;min-height:36px;padding:6px 8px;border:1px solid var(--line-2);border-radius:7px;background:var(--panel-2);color:var(--ink);font:inherit;font-size:13px}
.thread-settings-row select:disabled{opacity:.55}
.thread-settings .thread-settings-hint{margin:0;font-size:12px;line-height:1.45;color:var(--muted)}
.thread-settings .thread-settings-status{min-height:1.6em;margin:8px 0 0;color:var(--ok)}
.thread-settings-scope{margin:10px 0 0}
`;

export const THREAD_SETTINGS_HTML = `<dialog id="thread-settings-dialog" class="order-dialog thread-settings" aria-labelledby="thread-settings-title" aria-describedby="thread-settings-copy"><h2 id="thread-settings-title">Thread settings</h2><p id="thread-settings-thread" class="thread-settings-thread"></p><div class="thread-settings-row thread-settings-scope"><label for="thread-settings-scope">Change</label><select id="thread-settings-scope"><option value="thread">This thread</option><option value="channel">The conversation's default</option></select></div><p id="thread-settings-copy"></p><div id="thread-settings-form" class="thread-settings-form"></div><p id="thread-settings-status" class="thread-settings-status" role="status" aria-live="polite"></p><p id="thread-settings-error" class="order-error" role="alert"></p><div class="order-footer"><button id="thread-settings-cancel" type="button">Close</button><button id="thread-settings-save" class="order-save" type="button" disabled>Save</button></div></dialog>`;

export function threadSettingsBrowser(config: any, browser: any): { open(thread: { channelId: string; threadTs: string; title?: string }): Promise<void> } | null {
  const document = browser.document, el = (id: string) => document.getElementById(id);
  const dialog = el("thread-settings-dialog");
  if (!dialog) return null;
  const form = el("thread-settings-form"), subject = el("thread-settings-thread"), status = el("thread-settings-status"), problem = el("thread-settings-error");
  const save = el("thread-settings-save"), cancel = el("thread-settings-cancel"), scopeSelect = el("thread-settings-scope"), copy = el("thread-settings-copy");
  const HARNESS = "runtime.harness", LICENSE = "runtime.license", MODEL = "runtime.model", EFFORT = "runtime.effort";
  const ORDER = [HARNESS, LICENSE, MODEL, EFFORT];
  // What each setting's choices depend on: choosing one of these loads the choices again.
  const AFTER: Record<string, string[]> = { [HARNESS]: [LICENSE, MODEL, EFFORT], [LICENSE]: [MODEL, EFFORT], [MODEL]: [EFFORT] };
  const FOLLOWS: Record<string, string> = { channel: "the conversation", template: "the conversation's template", gateway: "the gateway default" };
  const GONE = "You no longer have access to this thread. Reload the page, or open a new dashboard link from your chat with the agent.";
  // What the panel says of each of the two things it changes. Who may change either is the server's rule.
  type Scope = "thread" | "channel";
  const WORDS: Record<Scope, { copy: string; follow: string; ownHint: string; lockedHint: string; applies: string; stale: string; failed: string }> = {
    thread: {
      copy: "What this thread runs on. A change applies from the next message in the thread: a request that is running finishes on what it started with. One line is posted in the thread, so everyone there sees the change.",
      follow: "Default (follow the conversation)", ownHint: "This thread's own choice.",
      lockedHint: "Follows the conversation once saved. Choose one for this thread after saving.",
      applies: "It applies from the next message in this thread.",
      stale: "This thread's settings were changed somewhere else while you were choosing. The form now shows the current ones: choose again.",
      failed: "This thread's settings could not be loaded. Try again.",
    },
    channel: {
      copy: "What every thread of this conversation runs on unless it has a choice of its own. A change applies from the next message: a request that is running finishes on what it started with. This thread's own choices are reset so it follows the new default, and one line is posted in the thread.",
      follow: "Default (follow the gateway)", ownHint: "This conversation's own default.",
      lockedHint: "Follows the gateway default once saved. Choose one for this conversation after saving.",
      applies: "It applies from the next message. Another thread with a choice of its own keeps it.",
      stale: "This conversation's default was changed somewhere else while you were choosing. The form now shows the current one: choose again.",
      failed: "This conversation's default could not be loaded. Try again.",
    },
  };

  type View = { key: string; label: string; value: unknown; effective: unknown; inheritedFrom: string | null; options: { value: string; label: string; note?: string }[] | null; editable: boolean; reason: string };
  type Open = {
    channelId: string; threadTs: string; scope: Scope; expected: unknown;
    views: Record<string, View>; initial: Record<string, string>; chosen: Record<string, string>;
    options: Record<string, { value: string; label: string }[]>; selects: Record<string, any>; busy: boolean;
  };
  let open: Open | null = null, generation = 0;

  // A license selection is a list (the license, then the ones to move to); the form holds it as text.
  const held = (key: string, value: unknown): string => (key === LICENSE ? (Array.isArray(value) ? value.join(",") : "") : typeof value === "string" ? value : "");
  const sent = (key: string, value: string): unknown => (key === LICENSE ? (value ? value.split(",") : []) : value);
  const node = (tag: string, className = "", text = "") => { const made = document.createElement(tag); if (className) made.className = className; if (text) made.textContent = text; return made; };
  const address = (state: Open, path: string, query: Record<string, string> = {}): string =>
    `${config.base}/api/conversations/${encodeURIComponent(state.channelId)}/settings${path}?${Object.entries({ thread: state.threadTs, ...query }).map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("&")}`;
  async function ask(state: Open, path: string, query: Record<string, string> = {}, body?: unknown): Promise<{ status: number; data: any }> {
    const response = await browser.fetch(address(state, path, query), body === undefined ? { credentials: "same-origin", cache: "no-store" }
      : { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "Content-Type": "application/json", "X-CG-CSRF": config.csrf }, body: JSON.stringify(body) });
    let data: any = null;
    try { data = await response.json(); } catch { /* an answer without a body is read by its status */ }
    return { status: response.status, data: data || {} };
  }
  const say = (text: string, failed = false) => { status.textContent = failed ? "" : text; problem.textContent = failed ? text : ""; };
  const labelOf = (state: Open, key: string, value: unknown): string => {
    const text = held(key, value);
    if (!text) return "";
    return text.split(",").map((part) => (state.options[key] || []).find((option) => option.value === part)?.label || part).join(", ");
  };
  // The values chosen so far, as the options route reads them.
  const draft = (state: Open): string => JSON.stringify(Object.fromEntries(ORDER.filter((key) => state.chosen[key]).map((key) => [key, sent(key, state.chosen[key])])));
  // A license left unchosen is not a change of its own: the harness that was picked decides it,
  // and a thread taken off its harness has no license at all.
  const moved = (state: Open): string[] => ORDER.filter((key) => state.views[key] && state.chosen[key] !== state.initial[key] && (key !== LICENSE || Boolean(state.chosen[key])));
  // A thread taken off its own harness follows the conversation's (a conversation taken off its
  // own, the gateway's): which that is, and so its models, is known only once the change is saved.
  const unpinning = (state: Open): boolean => Boolean(state.initial[HARNESS]) && !state.chosen[HARNESS];

  function draw(state: Open) {
    form.replaceChildren();
    state.selects = {};
    for (const key of ORDER) {
      const view = state.views[key];
      if (!view) continue;
      const choices = state.options[key] || [];
      // A harness with one license here has no license to choose.
      if (key === LICENSE && !choices.length) continue;
      const row = node("div", "thread-settings-row"), label = node("label", "", view.label), select = node("select");
      select.id = `thread-setting-${key.replace(".", "-")}`;
      label.setAttribute("for", select.id);
      const add = (value: string, text: string) => { const option = node("option", "", text); option.value = value; select.append(option); };
      const inherited = view.inheritedFrom && labelOf(state, key, view.effective) ? `Default: ${labelOf(state, key, view.effective)} (from ${FOLLOWS[view.inheritedFrom] || "the conversation"})` : "";
      // An inherited value is the stored harness's: under another harness chosen in the form it is not what would run.
      const elsewhere = key !== HARNESS && state.chosen[HARNESS] !== state.initial[HARNESS] && Boolean(state.chosen[HARNESS]);
      // A thread on its own license has no "no license": it names another one, or leaves its harness.
      if (key !== LICENSE) add("", elsewhere ? `Default for ${labelOf(state, HARNESS, state.chosen[HARNESS])}` : inherited || WORDS[state.scope].follow);
      else if (!state.initial[key] || state.chosen[HARNESS] !== state.initial[HARNESS]) add("", state.chosen[HARNESS] === state.initial[HARNESS] && inherited ? inherited : "The harness's usual license");
      for (const option of choices) add(option.value, option.label || option.value);
      // What is stored but no longer offered (a model that was removed, a license with a list to move to) stays selectable.
      if (state.chosen[key] && !choices.some((option) => option.value === state.chosen[key])) add(state.chosen[key], `${labelOf(state, key, sent(key, state.chosen[key]))} (current)`);
      select.value = state.chosen[key];
      const locked = key !== HARNESS && unpinning(state);
      select.disabled = state.busy || !view.editable || locked;
      select.addEventListener("change", () => { void choose(state, key, select.value); });
      const hint = !view.editable ? view.reason : locked ? WORDS[state.scope].lockedHint
        : state.initial[key] ? WORDS[state.scope].ownHint : "";
      row.append(label, select);
      if (hint) row.append(node("p", "thread-settings-hint", hint));
      form.append(row);
      state.selects[key] = select;
    }
    save.disabled = state.busy || !moved(state).length;
  }

  async function choose(state: Open, key: string, value: string) {
    if (open !== state || state.busy) return;
    state.chosen[key] = value;
    // Back on the thread's own harness, its own license is the choice again: on that harness the
    // form offers no "no license", so the select would otherwise show nothing.
    const ownLicense = (name: string): boolean => name === LICENSE && Boolean(state.initial[LICENSE]) && state.chosen[HARNESS] === state.initial[HARNESS] && state.chosen[LICENSE] === state.initial[LICENSE];
    if (key === HARNESS && value === state.initial[HARNESS] && state.initial[LICENSE]) state.chosen[LICENSE] = state.initial[LICENSE];
    say("");
    const depend = (AFTER[key] || []).filter((name) => state.views[name]);
    if (unpinning(state)) {
      for (const name of ORDER) if (name !== HARNESS) state.chosen[name] = "";
      return draw(state);
    }
    if (!depend.length) return draw(state);
    const turn = ++generation;
    state.busy = true; draw(state);
    try {
      const query = { scope: state.scope, draft: draft(state) };
      const loaded = await Promise.all(depend.map((name) => ask(state, "/options", { ...query, key: name })));
      if (open !== state || turn !== generation) return;
      const refused = loaded.find((answer) => answer.status !== 200);
      if (refused) return say(refused.status === 401 || refused.status === 403 ? refused.data?.refusal?.text || GONE : "The choices could not be loaded. Try again.", true);
      depend.forEach((name, index) => {
        state.options[name] = Array.isArray(loaded[index].data.options) ? loaded[index].data.options : [];
        // A choice the new list does not offer goes back to the default.
        if (state.chosen[name] && !ownLicense(name) && !state.options[name].some((option) => option.value === state.chosen[name])) state.chosen[name] = "";
      });
    } catch {
      if (open === state && turn === generation) say("The choices could not be loaded. Try again.", true);
    } finally {
      if (open === state && turn === generation) { state.busy = false; draw(state); }
    }
  }

  async function load(state: Open): Promise<boolean> {
    const turn = ++generation;
    state.busy = true; save.disabled = true;
    try {
      // The stored rows first: a change that lands between the two reads makes the save stale, never silent.
      const shown = await ask(state, "/shown", { scope: state.scope });
      const listed = shown.status === 200 ? await ask(state, "", { scope: state.scope }) : shown;
      if (open !== state || turn !== generation) return false;
      if (listed.status !== 200 || !Array.isArray(listed.data.settings)) {
        form.replaceChildren();
        say(listed.status === 401 || listed.status === 403 ? listed.data?.refusal?.text || GONE : WORDS[state.scope].failed, true);
        return false;
      }
      state.expected = shown.data.expected;
      state.views = {}; state.initial = {}; state.chosen = {}; state.options = {};
      for (const view of listed.data.settings as View[]) {
        if (!ORDER.includes(view.key)) continue;
        state.views[view.key] = view;
        state.options[view.key] = Array.isArray(view.options) ? view.options : [];
        state.initial[view.key] = state.chosen[view.key] = held(view.key, view.value);
      }
      return true;
    } catch {
      if (open === state && turn === generation) { form.replaceChildren(); say(WORDS[state.scope].failed, true); }
      return false;
    } finally {
      if (open === state && turn === generation) { state.busy = false; draw(state); }
    }
  }

  async function submit() {
    const state = open;
    if (!state || state.busy) return;
    const changes = moved(state).map((key) => ({ key, value: sent(key, state.chosen[key]) }));
    if (!changes.length) return;
    state.busy = true; draw(state); say("");
    let answer: { status: number; data: any } | null = null;
    try { answer = await ask(state, "", {}, { scope: state.scope, changes, expected: state.expected }); } catch { /* reported below */ }
    if (open !== state) return;
    state.busy = false;
    if (!answer) { draw(state); return say("The settings could not be saved. Try again.", true); }
    const refusal = answer.data?.refusal;
    if (answer.status === 200 && answer.data.ok) {
      const changed = Array.isArray(answer.data.changed) ? answer.data.changed : [];
      const notes = Array.isArray(answer.data.notes) ? answer.data.notes : [];
      // When the thread was working the server says so itself, in `notes`.
      const text = changed.length ? [`Saved. ${changed.map((outcome: { said: string }) => outcome.said).join("; ")}.`, ...notes, ...(answer.data.working ? [] : [WORDS[state.scope].applies])].join(" ") : "Nothing changed.";
      if (await load(state)) say(text);
      return;
    }
    if (refusal?.code === "stale") { if (await load(state)) say(WORDS[state.scope].stale, true); return; }
    draw(state);
    say(refusal?.text || (answer.status === 401 || answer.status === 403 ? GONE : "The settings could not be saved. Try again."), true);
  }

  // The other of the two: the form is filled again from what is stored there, and nothing chosen is carried over.
  async function show(state: Open, scope: Scope) {
    if (open !== state) return;
    state.scope = scope;
    scopeSelect.value = scope;
    copy.textContent = WORDS[scope].copy;
    state.views = {}; state.initial = {}; state.chosen = {}; state.options = {}; state.expected = undefined;
    form.replaceChildren(); say("");
    await load(state);
  }
  scopeSelect.addEventListener("change", () => { if (open) void show(open, scopeSelect.value === "channel" ? "channel" : "thread"); });
  save.addEventListener("click", () => { void submit(); });
  cancel.addEventListener("click", () => { dialog.close(); });
  dialog.addEventListener("close", () => { open = null; generation++; });

  return {
    async open(thread) {
      const state: Open = { channelId: thread.channelId, threadTs: thread.threadTs, scope: "thread", expected: undefined, views: {}, initial: {}, chosen: {}, options: {}, selects: {}, busy: false };
      open = state;
      subject.textContent = thread.title || "";
      if (!dialog.open) dialog.showModal();
      await show(state, "thread");
    },
  };
}
