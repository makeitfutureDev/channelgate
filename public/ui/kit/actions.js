// Generated from ui/kit/actions.ts by npm run build:ui.
// Events by delegation: one listener per page root for click, change, input, submit and keydown,
// dispatching on the `data-action` of the element the event came from (or its nearest ancestor
// inside the root). Views never attach listeners, so a re-render never loses or doubles one.
//
// Each element answers its natural event: a form its submit (always prevented: a dashboard form
// never navigates), a text field or textarea its input, a select, checkbox or radio its change,
// anything else its click. `data-event="keydown"` (or another of the five) chooses explicitly.
//
// While the handler's promise runs the element is busy: `aria-busy`, disabled when it can be, and
// further triggers of it are ignored. A form that took input is dirty until its submit handler
// succeeds; a dirty form keeps ./release.ts from reloading the tab under it.
import { markClean, markDirty } from "./release.js";
const EVENTS = ["click", "change", "input", "submit", "keydown"];
const TEXT_TYPES = new Set(["text", "search", "email", "url", "tel", "password", "number", "date", "time", "datetime-local", "month", "week", "color", "range"]);
// A handler's failure the page did not handle itself. A refusal ./api.ts already acted on (the
// release was revoked) is not repeated.
function unhandled(error) {
    if (error?.code === "ui_reload_required" || error?.name === "AbortError")
        return;
    console.error(error);
}
// The event an element answers by default.
function naturalEvent(element) {
    if (element.localName === "form")
        return "submit";
    if (element.localName === "textarea")
        return "input";
    if (element.localName === "select")
        return "change";
    if (element.localName === "input") {
        const type = element.type;
        if (type === "checkbox" || type === "radio")
            return "change";
        if (TEXT_TYPES.has(type))
            return "input";
    }
    return "click";
}
function formValues(form) {
    const out = {};
    for (const [name, value] of new FormData(form)) {
        if (typeof value !== "string")
            continue;
        const previous = out[name];
        out[name] = previous === undefined ? value : Array.isArray(previous) ? [...previous, value] : [previous, value];
    }
    return out;
}
function setBusy(element, on) {
    const disableable = "disabled" in element && element.localName !== "form";
    if (on) {
        element.setAttribute("data-cg-busy", "");
        element.setAttribute("aria-busy", "true");
        if (disableable && !element.disabled) {
            element.setAttribute("data-cg-enabled", "");
            element.disabled = true;
        }
    }
    else {
        element.removeAttribute("data-cg-busy");
        element.removeAttribute("aria-busy");
        if (element.hasAttribute("data-cg-enabled")) {
            element.removeAttribute("data-cg-enabled");
            element.disabled = false;
        }
    }
}
// Delegate the root's events to `dispatch`. Returns the function that removes the listeners.
export function delegate(root, dispatch) {
    const running = new WeakSet();
    const listener = (event) => {
        const type = event.type;
        // The element an event came from (a text node's parent for a click on text).
        const node = event.target;
        const target = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement ?? null;
        const form = target?.closest("form") ?? null;
        if ((type === "input" || type === "change") && form && root.contains(form))
            markDirty(form);
        if (type === "submit")
            event.preventDefault();
        const element = target?.closest("[data-action]") ?? null;
        if (!element || !root.contains(element))
            return;
        const wanted = element.getAttribute("data-event") ?? naturalEvent(element);
        if (wanted !== type)
            return;
        if (type === "click" && element.localName === "a")
            event.preventDefault();
        if (running.has(element))
            return;
        const name = element.getAttribute("data-action") ?? "";
        const field = element;
        const checked = element.localName === "input" && (field.type === "checkbox" || field.type === "radio") ? field.checked : undefined;
        const action = {
            name, type, event, element,
            data: { ...element.dataset },
            value: checked !== undefined ? String(checked) : "value" in element ? String(element.value ?? "") : "",
            checked,
            values: element.localName === "form" ? formValues(element) : undefined,
            key: event instanceof KeyboardEvent ? event.key : undefined,
        };
        let result;
        try {
            result = dispatch(name, action);
        }
        catch (error) {
            unhandled(error);
            return;
        }
        if (!(result instanceof Promise)) {
            if (type === "submit")
                markClean(element);
            return;
        }
        // Text input is never marked busy: the person keeps typing while the handler runs.
        if (type === "input") {
            result.catch(unhandled);
            return;
        }
        running.add(element);
        setBusy(element, true);
        result.then(() => { if (type === "submit")
            markClean(element); }, unhandled).finally(() => {
            running.delete(element);
            setBusy(element, false);
        });
    };
    for (const type of EVENTS)
        root.addEventListener(type, listener);
    return () => { for (const type of EVENTS)
        root.removeEventListener(type, listener); };
}
