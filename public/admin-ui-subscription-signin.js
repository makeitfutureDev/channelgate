// Generated from ui/admin/admin-ui-subscription-signin.ts by npm run build:admin.
// Administrator actions on the Subscriptions page: renew a login's access token, or sign the
// account in again — Claude by pasting the code its sign-in page shows, Codex by a ChatGPT
// device code — with the gateway-host terminal command as the fallback. The page repaints its
// cards every refresh; open panels and messages live here and are re-attached to the new cards.
const POLL_MS = 2000;
const loginUrl = (engine) => `/api/subscriptions/${encodeURIComponent(engine)}/login`;
export const SUBSCRIPTION_SIGNIN_CSS = `
.subscription-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:12px;padding-top:10px;border-top:1px solid var(--line)}
.subscription-actions button{font-size:13px;padding:4px 10px}.subscription-action-state{font-size:13px;color:var(--muted)}.subscription-action-state.bad{color:var(--danger)}
.subscription-signin{margin-top:10px;padding:12px;border:1px solid var(--line);border-radius:8px;background:var(--panel-2);font-size:14px;display:flex;flex-direction:column;gap:8px}
.subscription-signin p{margin:0;color:var(--muted)}.subscription-signin .signin-state{color:var(--ink)}.subscription-signin .signin-state.bad{color:var(--danger)}
.subscription-signin .signin-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.subscription-signin input{flex:1 1 180px;min-width:0;font:inherit;padding:5px 8px}
.subscription-signin pre{margin:0;white-space:pre-wrap;word-break:break-all;font-size:12px;padding:8px;border-radius:6px;background:var(--panel);border:1px solid var(--line)}
.subscription-signin .signin-code{font-family:ui-monospace,monospace;font-size:16px;letter-spacing:.08em}
.subscription-signin details summary{cursor:pointer;color:var(--muted);font-size:13px}
`;
export function mountSubscriptionActions({ api, copyText, onChanged }) {
    const panels = new Map();
    const notes = new Map();
    const busy = new Set();
    let rows = new Map();
    let lastRoot = null;
    const make = (tag, className = "", text) => {
        const element = document.createElement(tag);
        if (className)
            element.className = className;
        if (text != null)
            element.textContent = text;
        return element;
    };
    const button = (label, className, onClick) => {
        const element = make("button", className, label);
        element.type = "button";
        element.addEventListener("click", onClick);
        return element;
    };
    const say = (engine, text, bad = false) => {
        if (text)
            notes.set(engine, { text, bad });
        else
            notes.delete(engine);
        repaint();
    };
    const close = (engine) => {
        panels.delete(engine);
        repaint();
    };
    const errorText = (error) => error instanceof Error && error.message ? error.message : "The request failed.";
    async function renew(engine) {
        if (busy.has(engine))
            return;
        busy.add(engine);
        say(engine, "Renewing… this runs one short turn on the license and can take a minute.");
        try {
            const result = await api(`/api/subscriptions/${encodeURIComponent(engine)}/renew`, { method: "POST", body: "{}" });
            busy.delete(engine);
            say(engine, String(result?.message || ""), !result?.renewed);
            if (result?.renewed)
                onChanged();
        }
        catch (error) {
            busy.delete(engine);
            say(engine, errorText(error), true);
        }
    }
    function commandBlock(facts, open) {
        const pre = make("pre");
        pre.append(make("code", "", facts.command));
        const state = make("span", "subscription-action-state");
        state.setAttribute("role", "status");
        const copy = button("Copy command", "ghost", async () => {
            state.textContent = (await copyText(facts.command)) ? "Copied" : "Could not copy — select the command and copy it manually.";
        });
        const row = make("div", "signin-row");
        row.append(copy, state);
        const hint = make("p", "", "Run it on the gateway host as the user the gateway runs as, finish the sign-in it starts, then press Refresh.");
        if (open) {
            const wrap = make("div");
            wrap.append(hint, pre, row);
            return wrap;
        }
        const details = make("details");
        details.append(make("summary", "", "Or use a terminal on the gateway host"), hint, pre, row);
        return details;
    }
    function openSignIn(row) {
        const engine = String(row.provider || "");
        const facts = row.signIn;
        if (!engine || !facts)
            return;
        if (panels.has(engine)) {
            close(engine);
            return;
        }
        const panel = make("div", "subscription-signin");
        panel.dataset.engine = engine;
        panel.append(make("strong", "", `Sign in ${row.name || engine}`), make("p", "", facts.note));
        panels.set(engine, panel);
        notes.delete(engine);
        if (facts.flow === "command") {
            panel.append(commandBlock(facts, true), button("Close", "ghost", () => close(engine)));
            repaint();
            return;
        }
        const state = make("p", "signin-state", "Starting the sign-in…");
        state.setAttribute("role", "status");
        state.setAttribute("aria-live", "polite");
        const body = make("div");
        const controls = make("div", "signin-row");
        const cancel = button("Cancel", "ghost", async () => {
            try {
                await api(loginUrl(engine), { method: "DELETE" });
            }
            catch { /* closing anyway */ }
            close(engine);
        });
        controls.append(cancel);
        panel.append(state, body, controls);
        if (facts.command)
            panel.append(commandBlock(facts, false));
        let poll = null;
        let painted = "";
        let started = false;
        const stop = () => { if (poll)
            clearTimeout(poll); poll = null; };
        const schedule = () => {
            stop();
            poll = setTimeout(() => {
                if (!panel.isConnected && panels.get(engine) !== panel)
                    return;
                void api(loginUrl(engine)).then(paint).catch(() => { state.textContent = "Could not check the sign-in. Retrying…"; schedule(); });
            }, POLL_MS);
        };
        const restart = button("Start again", "ghost", () => void begin());
        function paint(status) {
            if (panels.get(engine) !== panel) {
                stop();
                return;
            }
            const phase = status.phase || "idle";
            state.classList.toggle("bad", phase === "failed");
            if (phase === "complete") {
                stop();
                panels.delete(engine);
                say(engine, "Signed in. Reading the account's usage…");
                onChanged();
                return;
            }
            const key = `${phase}|${status.url || ""}|${status.code || ""}|${status.awaitingCode ? 1 : 0}|${status.error || ""}`;
            if (key !== painted) {
                painted = key;
                body.replaceChildren();
                if (phase === "failed") {
                    state.textContent = status.error || "The sign-in did not complete.";
                    body.append(restart);
                }
                else if (phase === "idle") {
                    state.textContent = status.authenticated ? "Signed in. Start a new sign-in to switch the account." : "Not signed in.";
                    body.append(restart);
                }
                else if (facts.flow === "claude-code") {
                    if (phase === "verifying")
                        state.textContent = "Checking the code…";
                    else if (!status.url)
                        state.textContent = "Starting Claude Code on the gateway host…";
                    else {
                        state.textContent = "1. Open the Claude sign-in page and approve. 2. Paste the code it shows here.";
                        const link = make("a", "", "Open Claude sign-in");
                        link.href = status.url;
                        link.target = "_blank";
                        link.rel = "noopener noreferrer";
                        const input = make("input");
                        input.type = "text";
                        input.autocomplete = "off";
                        input.spellcheck = false;
                        input.placeholder = "Paste the code";
                        input.setAttribute("aria-label", "Claude sign-in code");
                        const submit = async () => {
                            const code = input.value.trim();
                            if (!code) {
                                input.focus();
                                return;
                            }
                            input.value = "";
                            state.textContent = "Checking the code…";
                            try {
                                paint(await api(loginUrl(engine), { method: "POST", body: JSON.stringify({ code }) }));
                            }
                            catch (error) {
                                state.textContent = errorText(error);
                                state.classList.add("bad");
                            }
                        };
                        input.addEventListener("keydown", (event) => { if (event.key === "Enter") {
                            event.preventDefault();
                            void submit();
                        } });
                        const row1 = make("div", "signin-row");
                        row1.append(link);
                        const row2 = make("div", "signin-row");
                        row2.append(input, button("Finish sign-in", "btn", () => void submit()));
                        body.append(row1, row2);
                    }
                }
                else if (status.code && status.url) {
                    state.textContent = "Open the ChatGPT sign-in page and enter this code:";
                    const link = make("a", "", "Open ChatGPT sign-in");
                    link.href = status.url;
                    link.target = "_blank";
                    link.rel = "noopener noreferrer";
                    const code = make("span", "signin-code", status.code);
                    const copied = make("span", "subscription-action-state");
                    const row1 = make("div", "signin-row");
                    row1.append(link);
                    const row2 = make("div", "signin-row");
                    row2.append(code, button("Copy code", "ghost", async () => { copied.textContent = (await copyText(status.code || "")) ? "Copied" : "Could not copy"; }), copied);
                    body.append(row1, row2);
                }
                else {
                    state.textContent = "Requesting a ChatGPT sign-in code…";
                }
            }
            if (phase === "pending" || phase === "verifying")
                schedule();
            else
                stop();
        }
        async function begin() {
            painted = "";
            state.textContent = "Starting the sign-in…";
            state.classList.remove("bad");
            try {
                paint(await api(loginUrl(engine), { method: "POST", body: "{}" }));
            }
            catch (error) {
                state.textContent = errorText(error);
                state.classList.add("bad");
                body.replaceChildren(restart);
            }
        }
        repaint();
        // A sign-in already running (another tab, a reload) is shown rather than replaced.
        void api(loginUrl(engine)).then((status) => {
            if (status?.phase === "pending" || status?.phase === "verifying")
                paint(status);
            else if (!started) {
                started = true;
                void begin();
            }
        }).catch(() => { started = true; void begin(); });
    }
    function actionBar(row) {
        const engine = String(row.provider || "");
        const facts = row.signIn;
        const bar = make("div", "subscription-actions");
        if (!facts)
            return null;
        const attention = row.status === "expired" || row.status === "not-connected";
        if (facts.renewable && row.status !== "not-connected") {
            const renewButton = button(busy.has(engine) ? "Renewing…" : "Renew", attention ? "btn" : "ghost", () => void renew(engine));
            renewButton.disabled = busy.has(engine);
            renewButton.title = "Refresh the access token the way a turn would, without a new sign-in";
            bar.append(renewButton);
        }
        const signIn = button(panels.has(engine) ? "Close sign-in" : attention && !facts.renewable ? "Sign in" : "Sign in again", attention && !facts.renewable ? "btn" : "ghost", () => openSignIn(row));
        bar.append(signIn);
        const note = notes.get(engine);
        if (note) {
            const state = make("span", `subscription-action-state${note.bad ? " bad" : ""}`, note.text);
            state.setAttribute("role", "status");
            bar.append(state);
        }
        return bar;
    }
    function repaint() {
        if (!lastRoot)
            return;
        for (const card of lastRoot.querySelectorAll(".subscription-card[data-license]")) {
            card.querySelector(".subscription-actions")?.remove();
            const engine = card.dataset.license || "";
            for (const stale of card.querySelectorAll(".subscription-signin"))
                if (stale !== panels.get(engine))
                    stale.remove();
            const row = rows.get(engine);
            if (!row)
                continue;
            const bar = actionBar(row);
            if (!bar)
                continue;
            card.append(bar);
            const panel = panels.get(engine);
            if (panel)
                card.append(panel);
        }
    }
    return {
        // Called after every paint of the cards with the rows that produced them.
        decorate(root, list) {
            lastRoot = root;
            rows = new Map(list.filter((row) => typeof row?.provider === "string").map((row) => [String(row.provider), row]));
            for (const engine of [...panels.keys()])
                if (!rows.get(engine)?.signIn)
                    panels.delete(engine);
            repaint();
        },
    };
}
