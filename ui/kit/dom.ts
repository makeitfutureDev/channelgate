// The one way a dashboard page builds DOM: h() for HTML and svg() for SVG. There is no HTML string
// path at all: a string child becomes a text node, so markup in data is only ever shown as text.
//
// Elements come from two closed allowlists. The tag parameter is a union of string literals, so a
// computed tag name is a type error, and the same lists are checked at run time for callers the
// compiler cannot see. Everything else is refused, explicitly including script, iframe, frame,
// object, embed, base, meta, link, style, template, slot, portal and, in SVG, a, image, use,
// foreignObject and the animation elements: each can load or run something, or rewrite another
// element's attributes. Stylesheets are added through ./styles.ts (release paths only).
//
// Attributes: every `on*` handler, `style`, `srcdoc`, `srcset`, `ping`, `action`, `formaction`,
// `formmethod`, `method`, `attributeName`, `is` and any namespaced name (`xlink:href`) is refused.
// A URL attribute (href, src, poster, cite) takes only a relative path, a same-origin absolute
// path (never `//`) or an `https:` URL. `target` always comes with rel="noopener noreferrer".
// `form` is allowed for Enter-to-submit and native validation; with action, method and formaction
// refused, ./actions.ts always calling preventDefault on submit, and Activity's
// `form-action 'none'`, it cannot navigate. CSS custom properties go through CSSOM (`vars`), which
// a style-src policy does not govern; inline style attributes are never written.

export const HTML_TAGS = [
  "div", "span", "p", "a", "button", "input", "select", "option", "optgroup", "textarea", "label", "form", "fieldset", "legend",
  "h1", "h2", "h3", "h4", "h5", "ul", "ol", "li", "dl", "dt", "dd", "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption",
  "colgroup", "col", "section", "article", "header", "footer", "nav", "main", "aside", "details", "summary", "dialog", "strong",
  "em", "small", "code", "pre", "kbd", "time", "img", "progress", "meter", "br", "hr", "abbr", "mark", "figure", "figcaption",
  "output",
] as const;
export type HtmlTag = typeof HTML_TAGS[number];

export const SVG_TAGS = [
  "svg", "g", "path", "circle", "ellipse", "rect", "line", "polyline", "polygon", "text", "tspan", "title", "desc", "defs",
  "linearGradient", "radialGradient", "stop", "clipPath", "mask",
] as const;
export type SvgTag = typeof SVG_TAGS[number];

export const SVG_NS = "http://www.w3.org/2000/svg";

const HTML_ALLOWED: ReadonlySet<string> = new Set(HTML_TAGS);
const SVG_ALLOWED: ReadonlySet<string> = new Set(SVG_TAGS);

// Attribute names refused on every element (compared lower-case). `on*` and namespaced names are
// refused by pattern below.
const REFUSED_ATTRIBUTES: ReadonlySet<string> = new Set([
  "style", "srcdoc", "srcset", "ping", "action", "formaction", "formmethod", "method", "attributename", "is",
]);
const URL_ATTRIBUTES: ReadonlySet<string> = new Set(["href", "src", "poster", "cite"]);
const ATTRIBUTE_NAME = /^[a-zA-Z][a-zA-Z0-9_.-]*$/;

export type AttrValue = string | number | boolean | null | undefined;
export type ClassValue = string | readonly (string | false | null | undefined)[] | Readonly<Record<string, boolean | null | undefined>>;

export interface Props {
  class?: ClassValue;
  attrs?: Readonly<Record<string, AttrValue>>;
  // data-* attributes, by their camelCase dataset key (`key` is data-key, the patch identity).
  dataset?: Readonly<Record<string, AttrValue>>;
  // aria-* attributes, by the part after `aria-`.
  aria?: Readonly<Record<string, AttrValue>>;
  // CSS custom properties (`--name`), set through CSSOM.
  vars?: Readonly<Record<string, string | number | null | undefined>>;
}

export type Child = Node | string | number | boolean | null | undefined | readonly Child[];

// Why a URL was refused, or null when it may be used.
function urlProblem(value: string): string | null {
  // URL parsing drops tabs and newlines anywhere and trims control characters and spaces, so
  // "java\tscript:" is a scheme: none of them is accepted at all.
  if (/[\u0000- \u007f]/.test(value.charAt(0)) || /[\t\n\r]/.test(value) || /[\u0000- \u007f]$/.test(value)) return "a URL may not contain control characters or surrounding spaces";
  // A backslash counts as a slash in http(s) URLs, so "/\\host" is another origin.
  if (value.includes("\\")) return "a URL may not contain a backslash";
  if (value.startsWith("//")) return "a URL may not start with //";
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(value);
  if (scheme && scheme[1].toLowerCase() !== "https") return `the ${scheme[1].toLowerCase()}: scheme is not allowed`;
  return null;
}

// A URL a page may link to: a relative path, a same-origin absolute path or an `https:` URL.
// Throws for anything else (javascript:, data:, //host, …).
export function safeUrl(value: string): string {
  const problem = urlProblem(String(value));
  if (problem) throw new TypeError(`Refused URL ${JSON.stringify(String(value).slice(0, 80))}: ${problem}`);
  return String(value);
}

function checkAttribute(name: string): void {
  if (!ATTRIBUTE_NAME.test(name)) throw new TypeError(`Refused attribute ${JSON.stringify(name)}`);
  const lower = name.toLowerCase();
  if (lower.startsWith("on") || REFUSED_ATTRIBUTES.has(lower)) throw new TypeError(`Refused attribute ${JSON.stringify(name)}`);
}

function setAttr(element: Element, name: string, value: AttrValue): void {
  checkAttribute(name);
  if (value === null || value === undefined || value === false) return;
  const text = value === true ? "" : String(value);
  if (URL_ATTRIBUTES.has(name.toLowerCase())) safeUrl(text);
  element.setAttribute(name, text);
}

function className(value: ClassValue): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.filter(Boolean).join(" ");
  return Object.entries(value as Record<string, unknown>).filter(([, on]) => on).map(([name]) => name).join(" ");
}

// An element's inline style, read through the prototype's own getter: a <form>'s named controls
// shadow its properties, so on a form holding a field named "style" (the voice preferences form
// does) `form.style` is that field, not the form's declaration. Null for an element with none.
export function inlineStyle(element: Element): CSSStyleDeclaration | null {
  for (const kind of [globalThis.HTMLElement, globalThis.SVGElement, globalThis.MathMLElement]) {
    if (!kind || !(element instanceof kind)) continue;
    const style = Object.getOwnPropertyDescriptor(kind.prototype, "style")?.get?.call(element);
    return style instanceof globalThis.CSSStyleDeclaration ? style : null;
  }
  return null;
}

function applyProps(element: Element, props: Props | null | undefined): void {
  if (!props) return;
  for (const key of Object.keys(props)) {
    if (!["class", "attrs", "dataset", "aria", "vars"].includes(key)) throw new TypeError(`Unknown property ${JSON.stringify(key)}; use attrs, dataset, aria or vars`);
  }
  if (props.class !== undefined) {
    const value = className(props.class).trim();
    if (value) element.setAttribute("class", value);
  }
  for (const [name, value] of Object.entries(props.attrs ?? {})) {
    if (/^(?:class|data-.*|aria-.*)$/i.test(name)) throw new TypeError(`Set ${JSON.stringify(name)} through class, dataset or aria`);
    setAttr(element, name, value);
  }
  for (const [key, value] of Object.entries(props.dataset ?? {})) {
    if (!/^[a-z][a-zA-Z0-9]*$/.test(key)) throw new TypeError(`Refused data key ${JSON.stringify(key)}`);
    setAttr(element, `data-${key.replace(/[A-Z]/g, char => `-${char.toLowerCase()}`)}`, value);
  }
  for (const [key, value] of Object.entries(props.aria ?? {})) {
    if (!/^[a-z]+$/.test(key)) throw new TypeError(`Refused aria key ${JSON.stringify(key)}`);
    // An ARIA state is a token, so false is written as "false" rather than dropped.
    setAttr(element, `aria-${key}`, typeof value === "boolean" ? String(value) : value);
  }
  const vars = props.vars ?? {};
  for (const [name, value] of Object.entries(vars)) {
    if (!/^--[a-zA-Z0-9-]+$/.test(name)) throw new TypeError(`Refused CSS variable ${JSON.stringify(name)}`);
    if (value !== null && value !== undefined) inlineStyle(element)?.setProperty(name, String(value));
  }
  // A link or form that opens another browsing context never hands it this page.
  if (element.hasAttribute("target")) {
    const rel = new Set((element.getAttribute("rel") ?? "").split(/\s+/).filter(Boolean));
    rel.add("noopener");
    rel.add("noreferrer");
    element.setAttribute("rel", [...rel].join(" "));
  }
}

// Checkboxes and radios whose view declared `checked` (true or false): ./patch.ts gives them the
// view's state on every render, as it does a field whose view declared a value. An unchecked box
// carries no attribute, so this is the only record that the view said false.
const declaredChecked = new WeakSet<Element>();
export function declaresChecked(element: Element): boolean { return declaredChecked.has(element); }

function appendChildren(parent: Node, children: readonly Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false || child === true) continue;
    if (Array.isArray(child)) appendChildren(parent, child);
    else if (typeof child === "string" || typeof child === "number") parent.appendChild(document.createTextNode(String(child)));
    else parent.appendChild(child as Node);
  }
}

// An HTML element from the allowlist. String children are text, never markup.
export function h<T extends HtmlTag>(tag: T, props?: Props | null, ...children: Child[]): HTMLElementTagNameMap[T] {
  if (typeof tag !== "string" || !HTML_ALLOWED.has(tag)) throw new TypeError(`Refused element ${JSON.stringify(String(tag))}`);
  const element = document.createElement(tag);
  applyProps(element, props);
  if (tag === "input" && props?.attrs && Object.hasOwn(props.attrs, "checked") && typeof props.attrs.checked === "boolean") declaredChecked.add(element);
  appendChildren(element, children);
  return element;
}

// An SVG element from the allowlist.
export function svg<T extends SvgTag>(tag: T, props?: Props | null, ...children: Child[]): SVGElementTagNameMap[T] {
  if (typeof tag !== "string" || !SVG_ALLOWED.has(tag)) throw new TypeError(`Refused SVG element ${JSON.stringify(String(tag))}`);
  const element = document.createElementNS(SVG_NS, tag) as SVGElementTagNameMap[T];
  applyProps(element, props);
  appendChildren(element, children);
  return element;
}

// A list of children as a fragment (for patch, or to append several nodes at once).
export function fragment(...children: Child[]): DocumentFragment {
  const out = document.createDocumentFragment();
  appendChildren(out, children);
  return out;
}
