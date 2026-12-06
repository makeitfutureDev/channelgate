// Re-render by morphing: patch(root, view) makes root's children match a freshly built tree while
// keeping every element that can stay. An element keeps its identity when its tag matches and its
// `data-key` (if any) is the same, so focus, the caret and selection, an open <details> or
// <dialog>, scroll positions and anything else that lives on the element survive a re-render.
//
// Lists whose children all carry `data-key` take a keyed fast path: elements are matched by key,
// an unchanged row (isEqualNode, native and deep) is not visited at all, and moves touch only the
// rows that are out of place, so a 1,000-row table re-renders within a frame.
//
// What the user owns is never overwritten by an unchanged render: a focused field's caret, an open
// dialog's `open` (set by show()/showModal()), a <details> the user opened when the view does not
// say, and the kit's own nodes (`data-cg-kit`, such as the reload notice) and busy markers.
import type { Child } from "./dom.ts";

const KIT_NODE = "data-cg-kit";
const BUSY = "data-cg-busy";
const BUSY_ATTRIBUTES = new Set([BUSY, "data-cg-enabled", "aria-busy", "disabled"]);

function flatten(children: readonly Child[], out: Node[] = []): Node[] {
  for (const child of children) {
    if (child === null || child === undefined || child === false || child === true) continue;
    if (Array.isArray(child)) flatten(child, out);
    else if (typeof child === "string" || typeof child === "number") out.push(document.createTextNode(String(child)));
    else if ((child as Node).nodeType === Node.DOCUMENT_FRAGMENT_NODE) out.push(...Array.from((child as Node).childNodes));
    else out.push(child as Node);
  }
  return out;
}

const keyOf = (node: Node) => (node.nodeType === Node.ELEMENT_NODE ? (node as Element).getAttribute("data-key") : null);
const isKitNode = (node: Node) => node.nodeType === Node.ELEMENT_NODE && (node as Element).hasAttribute(KIT_NODE);

function sameKind(a: Node, b: Node): boolean {
  if (a.nodeType !== b.nodeType) return false;
  if (a.nodeType !== Node.ELEMENT_NODE) return true;
  const x = a as Element, y = b as Element;
  return x.localName === y.localName && x.namespaceURI === y.namespaceURI && keyOf(x) === keyOf(y)
    && (x.localName !== "input" || (x as HTMLInputElement).type === (y as HTMLInputElement).type);
}

// The custom properties of an element's inline style (the only inline style the kit ever writes).
function syncVars(from: Element, to: Element): void {
  const source = (from as HTMLElement).style, target = (to as HTMLElement).style;
  if (!source || !target) return;
  const wanted = new Map<string, string>();
  for (let i = 0; i < source.length; i++) wanted.set(source[i], source.getPropertyValue(source[i]));
  for (let i = target.length - 1; i >= 0; i--) {
    const name = target[i];
    if (!wanted.has(name)) target.removeProperty(name);
  }
  for (const [name, value] of wanted) if (target.getPropertyValue(name) !== value) target.setProperty(name, value);
}

function syncAttributes(from: Element, to: Element): void {
  const busy = to.hasAttribute(BUSY);
  const userOwned = (name: string) => (busy && BUSY_ATTRIBUTES.has(name))
    || (name === "open" && to.localName === "dialog")
    || (name === "open" && to.localName === "details" && !from.hasAttribute("open"));
  for (const attribute of Array.from(to.attributes)) {
    if (attribute.name === "style" || userOwned(attribute.name)) continue;
    if (!from.hasAttribute(attribute.name)) to.removeAttribute(attribute.name);
  }
  for (const attribute of Array.from(from.attributes)) {
    if (attribute.name === "style" || userOwned(attribute.name)) continue;
    if (to.getAttribute(attribute.name) !== attribute.value) to.setAttribute(attribute.name, attribute.value);
  }
  syncVars(from, to);
}

// Form state lives in properties, not attributes. A field the view controls (it declares a value,
// a checked state or a selected option, now or in the previous render) gets the view's state; a
// field it does not control keeps what the person entered. Read before the attributes are synced.
function formState(from: Element, to: Element): (() => void) | null {
  if (to.localName === "input") {
    const field = to as HTMLInputElement;
    if (field.type === "file") return null;
    if (field.type === "checkbox" || field.type === "radio") {
      if (!from.hasAttribute("checked") && !to.hasAttribute("checked")) return null;
      const checked = from.hasAttribute("checked");
      return () => { if (field.checked !== checked) field.checked = checked; };
    }
    if (!from.hasAttribute("value") && !to.hasAttribute("value")) return null;
    const value = from.getAttribute("value") ?? "";
    return () => setValue(field, value);
  }
  if (to.localName === "textarea") {
    if (!from.textContent && !to.textContent) return null;
    const value = from.textContent ?? "";
    return () => setValue(to as HTMLTextAreaElement, value);
  }
  if (to.localName === "select") {
    const wanted = Array.from((from as HTMLSelectElement).options).filter(option => option.defaultSelected).map(option => option.value);
    if (!wanted.length) return null;
    return () => { for (const option of Array.from((to as HTMLSelectElement).options)) option.selected = wanted.includes(option.value); };
  }
  return null;
}

function setValue(field: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  if (field.value === value) return;
  const focused = field.ownerDocument.activeElement === field;
  let start: number | null = null, end: number | null = null;
  try { start = field.selectionStart; end = field.selectionEnd; } catch { /* a type without a selection */ }
  field.value = value;
  if (focused && start !== null && end !== null) {
    try { field.setSelectionRange(Math.min(start, value.length), Math.min(end, value.length)); } catch { /* no selection */ }
  }
}

function morph(from: Node, to: Node): void {
  if (to.nodeType === Node.TEXT_NODE || to.nodeType === Node.COMMENT_NODE) {
    if (to.nodeValue !== from.nodeValue) to.nodeValue = from.nodeValue;
    return;
  }
  const element = to as Element;
  const state = formState(from as Element, element);
  syncAttributes(from as Element, element);
  patchChildren(element, Array.from(from.childNodes));
  state?.();
}

function keyedPatch(parent: Element, current: Element[], next: Node[]): void {
  const byKey = new Map<string, Element>();
  for (const node of current) byKey.set(node.getAttribute("data-key")!, node);
  const used = new Set<Element>();
  const order: Node[] = [];
  for (const node of next) {
    const old = byKey.get((node as Element).getAttribute("data-key")!);
    if (old && !used.has(old) && sameKind(node, old)) {
      used.add(old);
      if (!node.isEqualNode(old)) morph(node, old);
      order.push(old);
    } else order.push(node);
  }
  for (const node of current) if (!used.has(node)) node.remove();
  placeInOrder(parent, order);
}

function indexedPatch(parent: Element, current: Node[], next: Node[]): void {
  const order: Node[] = [];
  const kept = new Set<Node>();
  for (let i = 0; i < next.length; i++) {
    const old = current[i];
    if (old && sameKind(next[i], old)) {
      morph(next[i], old);
      order.push(old);
      kept.add(old);
    } else order.push(next[i]);
  }
  for (const node of current) if (!kept.has(node)) parent.removeChild(node);
  placeInOrder(parent, order);
}

// Puts `order` in place among the parent's children, moving only what is out of place and leaving
// the kit's own nodes where they are.
function placeInOrder(parent: Element, order: Node[]): void {
  let cursor: Node | null = parent.firstChild;
  const skipKit = () => { while (cursor && isKitNode(cursor)) cursor = cursor.nextSibling; };
  for (const node of order) {
    skipKit();
    if (cursor === node) { cursor = node.nextSibling; continue; }
    parent.insertBefore(node, cursor);
  }
}

function patchChildren(parent: Element, next: Node[]): void {
  const current = Array.from(parent.childNodes).filter(node => !isKitNode(node));
  const keyed = next.length > 0 && current.length > 0
    && next.every(node => keyOf(node) !== null) && current.every(node => keyOf(node) !== null);
  if (keyed) keyedPatch(parent, current as Element[], next);
  else indexedPatch(parent, current, next);
}

// Make `root`'s children match `view` (a node, a string, or a list of them).
export function patch(root: Element, view: Child): void {
  patchChildren(root, flatten([view]));
}
