// Generated from ui/kit/patch.ts by npm run build:ui.
// Re-render by morphing: patch(root, view) makes root's children match a freshly built tree while
// keeping every element that can stay. An element keeps its identity when its tag matches and its
// `data-key` (if any) is the same, so focus, the caret and selection, an open <details> or
// <dialog>, scroll positions and anything else that lives on the element survive a re-render.
//
// Lists whose children all carry `data-key` take a keyed fast path: elements are matched by key,
// an unchanged row (isEqualNode, native and deep) is not visited at all, and moves touch only the
// rows that are out of place (all but one longest run already in order), so a 1,000-row table
// re-renders within a frame.
//
// What the user owns is never overwritten by an unchanged render: a focused field's caret, an open
// dialog's `open` (set by show()/showModal()), a <details> the user opened when the view does not
// say, and the kit's own nodes (`data-cg-kit`, such as the reload notice) and busy markers.
import { declaresChecked, inlineStyle } from "./dom.js";
const KIT_NODE = "data-cg-kit";
const BUSY = "data-cg-busy";
const BUSY_ATTRIBUTES = new Set([BUSY, "data-cg-enabled", "aria-busy", "disabled"]);
function flatten(children, out = []) {
    for (const child of children) {
        if (child === null || child === undefined || child === false || child === true)
            continue;
        if (Array.isArray(child))
            flatten(child, out);
        else if (typeof child === "string" || typeof child === "number")
            out.push(document.createTextNode(String(child)));
        else if (child.nodeType === Node.DOCUMENT_FRAGMENT_NODE)
            out.push(...Array.from(child.childNodes));
        else
            out.push(child);
    }
    return out;
}
const keyOf = (node) => (node.nodeType === Node.ELEMENT_NODE ? node.getAttribute("data-key") : null);
const isKitNode = (node) => node.nodeType === Node.ELEMENT_NODE && node.hasAttribute(KIT_NODE);
function sameKind(a, b) {
    if (a.nodeType !== b.nodeType)
        return false;
    if (a.nodeType !== Node.ELEMENT_NODE)
        return true;
    const x = a, y = b;
    return x.localName === y.localName && x.namespaceURI === y.namespaceURI && keyOf(x) === keyOf(y)
        && (x.localName !== "input" || x.type === y.type);
}
// The custom properties of an element's inline style (the only inline style the kit ever writes),
// read through inlineStyle: on a form with a field named "style", `form.style` is that field.
function syncVars(from, to) {
    const source = inlineStyle(from), target = inlineStyle(to);
    if (!source || !target)
        return;
    const wanted = new Map();
    for (let i = 0; i < source.length; i++)
        wanted.set(source[i], source.getPropertyValue(source[i]));
    for (let i = target.length - 1; i >= 0; i--) {
        const name = target[i];
        if (!wanted.has(name))
            target.removeProperty(name);
    }
    for (const [name, value] of wanted)
        if (target.getPropertyValue(name) !== value)
            target.setProperty(name, value);
}
function syncAttributes(from, to) {
    const busy = to.hasAttribute(BUSY);
    const userOwned = (name) => (busy && BUSY_ATTRIBUTES.has(name))
        || (name === "open" && to.localName === "dialog")
        || (name === "open" && to.localName === "details" && !from.hasAttribute("open"));
    for (const attribute of Array.from(to.attributes)) {
        if (attribute.name === "style" || userOwned(attribute.name))
            continue;
        if (!from.hasAttribute(attribute.name))
            to.removeAttribute(attribute.name);
    }
    for (const attribute of Array.from(from.attributes)) {
        if (attribute.name === "style" || userOwned(attribute.name))
            continue;
        if (to.getAttribute(attribute.name) !== attribute.value)
            to.setAttribute(attribute.name, attribute.value);
    }
    syncVars(from, to);
}
// Form state lives in properties, not attributes. A field the view controls (it declares a value,
// a checked state — `checked: false` included — or a selected option, now or in the previous
// render) gets the view's state; a field it does not control keeps what the person entered. Read
// before the attributes are synced.
function formState(from, to) {
    if (to.localName === "input") {
        const field = to;
        if (field.type === "file")
            return null;
        if (field.type === "checkbox" || field.type === "radio") {
            if (!declaresChecked(from) && !from.hasAttribute("checked") && !to.hasAttribute("checked"))
                return null;
            const checked = from.hasAttribute("checked");
            return () => { if (field.checked !== checked)
                field.checked = checked; };
        }
        if (!from.hasAttribute("value") && !to.hasAttribute("value"))
            return null;
        const value = from.getAttribute("value") ?? "";
        return () => setValue(field, value);
    }
    if (to.localName === "textarea") {
        if (!from.textContent && !to.textContent)
            return null;
        const value = from.textContent ?? "";
        return () => setValue(to, value);
    }
    if (to.localName === "select") {
        const wanted = Array.from(from.options).filter(option => option.defaultSelected).map(option => option.value);
        if (!wanted.length)
            return null;
        return () => { for (const option of Array.from(to.options))
            option.selected = wanted.includes(option.value); };
    }
    return null;
}
function setValue(field, value) {
    if (field.value === value)
        return;
    const focused = field.ownerDocument.activeElement === field;
    let start = null, end = null;
    try {
        start = field.selectionStart;
        end = field.selectionEnd;
    }
    catch { /* a type without a selection */ }
    field.value = value;
    if (focused && start !== null && end !== null) {
        try {
            field.setSelectionRange(Math.min(start, value.length), Math.min(end, value.length));
        }
        catch { /* no selection */ }
    }
}
function morph(from, to) {
    if (to.nodeType === Node.TEXT_NODE || to.nodeType === Node.COMMENT_NODE) {
        if (to.nodeValue !== from.nodeValue)
            to.nodeValue = from.nodeValue;
        return;
    }
    const element = to;
    const state = formState(from, element);
    syncAttributes(from, element);
    patchChildren(element, Array.from(from.childNodes));
    state?.();
}
function keyedPatch(parent, current, next) {
    const byKey = new Map();
    for (const node of current)
        byKey.set(node.getAttribute("data-key"), node);
    const used = new Set();
    const order = [];
    for (const node of next) {
        const old = byKey.get(node.getAttribute("data-key"));
        if (old && !used.has(old) && sameKind(node, old)) {
            used.add(old);
            if (!node.isEqualNode(old))
                morph(node, old);
            order.push(old);
        }
        else
            order.push(node);
    }
    for (const node of current)
        if (!used.has(node))
            node.remove();
    placeInOrder(parent, order);
}
function indexedPatch(parent, current, next) {
    const order = [];
    const kept = new Set();
    for (let i = 0; i < next.length; i++) {
        const old = current[i];
        if (old && sameKind(next[i], old)) {
            morph(next[i], old);
            order.push(old);
            kept.add(old);
        }
        else
            order.push(next[i]);
    }
    for (const node of current)
        if (!kept.has(node))
            parent.removeChild(node);
    placeInOrder(parent, order);
}
// The positions in `values` of one longest strictly increasing subsequence (-1 entries skipped).
function longestIncreasing(values) {
    const tails = []; // tails[k]: the position of the smallest tail of a run of length k + 1
    const previous = new Array(values.length).fill(-1);
    for (let i = 0; i < values.length; i++) {
        if (values[i] < 0)
            continue;
        let low = 0, high = tails.length;
        while (low < high) {
            const middle = (low + high) >> 1;
            if (values[tails[middle]] < values[i])
                low = middle + 1;
            else
                high = middle;
        }
        if (low > 0)
            previous[i] = tails[low - 1];
        tails[low] = i;
    }
    const out = new Set();
    for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = previous[i])
        out.add(i);
    return out;
}
// Moves a child the parent already holds without detaching it where the browser can
// (Element.moveBefore keeps focus, selection and running state), else inserts it.
function place(parent, node, before) {
    const move = parent.moveBefore;
    if (typeof move === "function" && node.parentNode === parent) {
        try {
            move.call(parent, node, before);
            return;
        }
        catch { /* a node moveBefore cannot move */ }
    }
    parent.insertBefore(node, before);
}
// Puts `order` in place among the parent's children. The children that are already in the right
// relative order (one longest increasing run of their current positions) stay where they are; only
// the others move, so a row that moves past others is the only row touched, and a focused field in
// a row that stays keeps its focus. The kit's own nodes stay where they are.
function placeInOrder(parent, order) {
    const position = new Map();
    let index = 0;
    for (let child = parent.firstChild; child; child = child.nextSibling)
        position.set(child, index++);
    const stays = longestIncreasing(order.map(node => position.get(node) ?? -1));
    let before = null;
    for (let i = order.length - 1; i >= 0; i--) {
        const node = order[i];
        if (!stays.has(i))
            place(parent, node, before);
        before = node;
    }
}
function patchChildren(parent, next) {
    const current = Array.from(parent.childNodes).filter(node => !isKitNode(node));
    const keyed = next.length > 0 && current.length > 0
        && next.every(node => keyOf(node) !== null) && current.every(node => keyOf(node) !== null);
    if (keyed)
        keyedPatch(parent, current, next);
    else
        indexedPatch(parent, current, next);
}
// Make `root`'s children match `view` (a node, a string, or a list of them).
export function patch(root, view) {
    patchChildren(root, flatten([view]));
}
