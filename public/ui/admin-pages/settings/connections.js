// Generated from ui/admin-pages/settings/connections.ts by npm run build:ui.
// Settings → Chat connections, ported from the admin shell (public/index.html markup and the
// public/app.js status banners, connect/disconnect handlers and the connection fields of its
// paint/read code). A release module names no chat system, so the admin shell declares each chat
// system's card (SettingsChatCopy.connections): its copy, its fields (where each is stored and how it
// is sent), its connection banner, its buttons and its doctor. This module draws, paints and reads
// whatever cards it is given, the same way for each.
//
// Write-only fields (tokens, secrets, a service-account key) arrive as has and last four only, are
// sent only when typed, and are revealed only through the shell's re-check. Where their has and last
// four sit, whether they may be revealed and their clear flag come from the schema's declaration of
// the field's `write` key unless the shell names them (secretFacts). Connect, disconnect and
// reconnect are requests of their own (POST, no body) and apply at once; the fields are saved with
// the page's one Save.
import { h } from "../../kit/dom.js";
import { doctorBlock } from "./doctor.js";
import { clearToggle, isArmed, liveParts, readPath, rich, secretField, settingsSection, tokenState, writePath } from "./fields.js";
const lines = (value) => value.split(/[\s,]+/).filter(Boolean);
const text = (value) => (value === null || value === undefined ? "" : String(value));
// A write-only field's stored-state paths, the settings field its reveal fetches and its clear
// flag: what the shell names, else the schema's declaration of the field's `write` key (its listing
// paths, its own name when it is revealable, its clear flag). Without either there is no state,
// no reveal and no clear.
export function secretFacts(field, declared) {
    const own = declared?.name === field.write ? declared : null;
    const listing = own && own.listing !== "omitted" && "has" in own.listing ? own.listing : null;
    return {
        has: field.has ?? listing?.has,
        last4: field.last4 ?? listing?.last4,
        reveal: field.reveal ?? (own?.secret === "revealable" ? field.write : undefined),
        clear: field.clear?.write ?? own?.write.clear,
    };
}
// One control, its label and how it paints and reads.
function fieldControl(field, ctx) {
    const read = field.read ?? field.write;
    const label = rich(field.label);
    if (field.type === "check") {
        const input = h("input", { attrs: { id: field.id, type: "checkbox" } });
        return {
            element: h("label", { class: "check" }, input, " ", label),
            painted: {
                paint: s => { input.checked = Boolean(readPath(s, read)); },
                read: form => writePath(form, field.write, input.checked),
            },
        };
    }
    const attrs = { id: field.id, placeholder: field.placeholder, maxlength: field.maxlength, autocomplete: field.autocomplete };
    const state = field.type === "secret" || field.type === "key" ? h("em", { class: "state", attrs: { id: `state-${field.id.replace(/^set-/, "")}` } }) : null;
    const clear = field.clear ? h("button", { class: "clear-tok", attrs: { type: "button", id: field.clear.id } }, "clear") : null;
    if (clear)
        clearToggle(clear, ctx.markDirty);
    let control;
    if (field.type === "select") {
        control = h("select", { attrs: { id: field.id } }, (field.options ?? []).map(option => h("option", { attrs: { value: option.value } }, option.label)));
    }
    else if (field.type === "key" || field.type === "textarea" || field.type === "lines") {
        control = h("textarea", { attrs: { ...attrs, rows: field.rows ?? 3 } });
    }
    else {
        control = h("input", { attrs: { ...attrs, type: field.type === "secret" ? "password" : field.type === "number" ? "number" : "text", min: field.min, max: field.max, step: field.step } });
    }
    const element = h("label", { class: "field" }, h("span", null, label, state && field.stateInLabel ? [" ", state] : null), control, state && !field.stateInLabel ? state : null, clear ? h("div", { class: "tok-foot" }, clear) : null);
    let secret = null;
    if (field.type === "secret")
        secret = secretField(control, ctx);
    // Resolved at each paint: the schema is read before the first one.
    let facts = {};
    const stateText = (s) => field.stateText ? field.stateText(s) : tokenState(facts.has ? readPath(s, facts.has) : false, facts.last4 ? readPath(s, facts.last4) : "");
    const painted = {
        paint(s) {
            if (state || clear)
                facts = secretFacts(field, ctx.declared(field.write));
            if (clear)
                clear.hidden = !facts.clear;
            if (state)
                state.textContent = stateText(s);
            if (secret) {
                secret.set({ has: Boolean(facts.has && readPath(s, facts.has)), last4: facts.last4 ? text(readPath(s, facts.last4)) : "", fetch: facts.reveal ? ctx.reveal(facts.reveal) : null });
                return;
            }
            if (field.type === "key") {
                control.value = "";
                return;
            }
            const stored = readPath(s, read);
            if (field.type === "lines") {
                control.value = (Array.isArray(stored) ? stored : []).join("\n");
                return;
            }
            if (field.type === "select") {
                const value = text(stored);
                control.value = (field.options ?? []).some(option => option.value === value) ? value : text(field.fallback);
                return;
            }
            control.value = text(stored) || text(field.fallback);
        },
        read(form) {
            if (clear && facts.clear && isArmed(clear))
                writePath(form, facts.clear, true);
            if (secret) {
                const typed = secret.value();
                if (typed)
                    writePath(form, field.write, typed);
                return;
            }
            if (field.type === "key") {
                if (control.value.trim())
                    writePath(form, field.write, control.value);
                return;
            }
            if (field.type === "lines")
                return writePath(form, field.write, lines(control.value));
            if (field.type === "number")
                return writePath(form, field.write, Number(control.value) || field.fallback);
            writePath(form, field.write, field.trim ? control.value.trim() : control.value);
        },
    };
    return { element, painted };
}
// The connection banner and the card's summary badge, in one vocabulary for every chat system.
function statusPainter(card, banner, badge) {
    return (connection) => {
        badge.textContent = connection?.connected ? "Connected" : {
            connecting: "Connecting…", disconnecting: "Disconnecting…", error: "Connection error",
        }[connection?.status] || "Not connected";
        badge.dataset.tone = connection?.connected ? "ok" : connection?.status === "error" ? "error" : "";
        if (connection?.connected) {
            banner.className = "status-banner ok";
            banner.textContent = card.status.connected(connection);
        }
        else if (connection?.status === "connecting" || connection?.status === "disconnecting") {
            banner.className = "status-banner";
            banner.textContent = connection.status === "connecting" ? "○ Connecting…" : "○ Disconnecting…";
        }
        else if (connection?.status === "error") {
            banner.className = "status-banner bad";
            banner.textContent = `● Connection error: ${connection.error || "unknown"}`;
        }
        else {
            banner.className = "status-banner";
            banner.textContent = card.status.idle;
        }
    };
}
function actionButton(action, ctx, show, banner, savedLine) {
    const button = h("button", { class: action.look, attrs: { type: "button", id: action.id } }, action.label);
    button.addEventListener("click", async (event) => {
        event.preventDefault();
        button.disabled = true;
        if (action.pending)
            show({ status: action.pending });
        try {
            const connection = action.connection(await ctx.api.post(action.path));
            show(connection);
            if (action.saved && connection)
                savedLine(action.saved(connection));
            await action.then?.();
        }
        catch (error) {
            const message = error?.message || String(error);
            if (action.pending) {
                show({ status: "error" });
                banner.className = "status-banner bad";
                banner.textContent = `● ${message}`;
            }
            else
                savedLine(`✗ ${message}`);
        }
        finally {
            button.disabled = false;
        }
    });
    return button;
}
function connectionCard(card, ctx, savedLine) {
    const badge = h("span", { class: "setcard-state" });
    const banner = h("div", { class: "status-banner", attrs: { id: card.status.id } }, card.status.initial);
    const show = statusPainter(card, banner, badge);
    const painted = [];
    const live = [];
    const control = (field) => {
        const made = fieldControl(field, ctx);
        painted.push(made.painted);
        live.push(...liveParts(field.label));
        return made.element;
    };
    const block = (part) => {
        if ("desc" in part) {
            live.push(...liveParts(part.desc));
            return h("p", { class: "desc" }, rich(part.desc));
        }
        if ("steps" in part) {
            live.push(...part.steps.flatMap(liveParts));
            return h("ol", { class: "desc" }, part.steps.map(step => h("li", null, rich(step))));
        }
        if ("field" in part)
            return control(part.field);
        if ("grid" in part)
            return h("div", { class: "setfield-grid" }, part.grid.map(control));
        if ("requires" in part)
            return h("div", { attrs: { hidden: true }, dataset: { requiresSetting: part.requires } }, part.fields.map(control));
        if ("node" in part)
            return part.node();
        if ("actions" in part)
            return h("div", { class: part.layout }, part.actions.map(action => actionButton(action, ctx, show, banner, savedLine)));
        return doctorBlock(part.doctor, ctx);
    };
    const element = h("details", { class: "setcard", dataset: { setkey: card.keywords } }, h("summary", null, h("h4", null, card.title), h("span", { class: "setcard-hint" }, card.hint), badge), banner, card.blocks.map(block));
    return {
        element,
        painted: {
            paint(s) {
                show(card.status.connection(s));
                for (const part of painted)
                    part.paint(s);
                for (const part of live) {
                    const target = element.querySelector(`#${part.id}`);
                    if (target)
                        target.textContent = part.live(s);
                }
            },
            read(form) {
                for (const part of painted)
                    part.read(form);
            },
        },
    };
}
export function connectionsSection(ctx, savedLine) {
    const cards = (ctx.host.chat?.connections ?? []).map(card => connectionCard(card, ctx, savedLine));
    const element = settingsSection("connection", "Workspace", "Chat connections", cards.map(card => card.element));
    return {
        sec: "connection",
        element,
        paint(s) {
            for (const card of cards)
                card.painted.paint(s);
        },
        read() {
            const form = {};
            for (const card of cards)
                card.painted.read(form);
            return form;
        },
    };
}
