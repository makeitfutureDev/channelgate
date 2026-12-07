// The versioned dashboard release: the files under public/ui of the served anchor commit
// (./dashboard-release.ts), validated as one content-addressed release and served at
// /ui/<revision>/<path> with no session. Every byte is committed content of the public repository,
// verified against its anchor; nothing here reads the working tree.
//
// A release is accepted only whole. Its manifest (release.json) names every page, stylesheet and
// file hash; every module import is a relative literal that stays inside the release, so the
// browser's path-scoped CSP (`script-src <origin>/ui/<rev>/`) admits the whole module graph and
// nothing else. A failure refuses that anchor's release (health reports why); the admin, Calls
// and layout surfaces are unaffected.
import type { NextFunction, Request, Response } from "express";
import { createHash } from "node:crypto";
import path from "node:path";
import { readDashboardView, KEEP_ANCHORS, recentUiSources } from "./dashboard-release.ts";
import { ANCHOR_MAX_BYTES } from "./git-objects.ts";
import { isAdminShellPath } from "./admin-paths.ts";
import { PAGE_REQUIREMENTS, reservedPagePath, RESERVED_VIEWS, ROUTED_VIEWS, UI_API_VERSION, type PageRequirement } from "./ui-contract.ts";
import { UI_MANIFEST, UI_SERVED_PATH, uiRevision } from "./ui-release-paths.ts";

export { uiRevision } from "./ui-release-paths.ts";

export const UI_RELEASE_MAX_BYTES = ANCHOR_MAX_BYTES;

export interface UiPage {
  view: string;
  label: string;
  order: number;
  // Paths below the dashboard's base this page answers ("" is the dashboard's home).
  paths: string[];
  // Server feature gates that must all hold for the session.
  requires: PageRequirement[];
  // The page's module and every stylesheet it needs, as release paths.
  entry: string;
  styles: string[];
}

export interface UiManifest {
  schema: 1;
  // Raised by a release that fixes a vulnerability: older revisions are dropped and refused.
  securityEpoch: number;
  activity: { pages: UiPage[] };
  admin: { pages: UiPage[] };
  // Every release file but the manifest, with its sha256.
  files: Record<string, string>;
}

export interface UiFile { bytes: Buffer; type: string }
export interface UiRelease {
  revision: string;
  epoch: number;
  manifest: UiManifest;
  files: ReadonlyMap<string, UiFile>;
}

const TYPES: Record<string, string> = {
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

// ---------------------------------------------------------------------------------------------
// Module specifiers. The daemon has no JavaScript parser among its dependencies, so this is a
// small tokenizer: strings, templates, comments and regular expressions are skipped, and the
// `import` and `export` keywords are read with the tokens that follow them. It is conservative:
// what it cannot read is refused, never passed.

// `header` marks the `)` that closes an if/while/for/with head, after which a `/` starts a regular
// expression; `start` is the token's offset.
interface Token { kind: "id" | "string" | "template" | "number" | "regex" | "punct"; value: string; start: number; header?: boolean }

// Reserved words after which a `/` starts a regular expression (a module is strict code, so
// `yield` and `await` are never identifiers there).
const REGEX_AFTER = new Set(["return", "typeof", "instanceof", "in", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await", "default", "extends"]);
const HEADERS = new Set(["if", "while", "for", "with"]);
const isIdStart = (c: string) => /[A-Za-z_$\u0080-￿]/.test(c);
const isIdPart = (c: string) => /[A-Za-z0-9_$\u0080-￿]/.test(c);

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  // What each open `{` belongs to: a block or object, or a template's `${`.
  const braces: ("brace" | "template")[] = [];
  // Whether each open `(` is a statement head.
  const parens: boolean[] = [];
  let at = source.startsWith("#!") ? source.indexOf("\n") + 1 || source.length : 0;
  const fail = (what: string): never => { throw new Error(`unreadable module: ${what} at offset ${at}`); };
  const push = (kind: Token["kind"], value: string, start: number, header?: boolean) => {
    tokens.push(header === undefined ? { kind, value, start } : { kind, value, start, header });
  };
  // Whether a `/` here starts a regular expression. Where only a full parser could tell (after a
  // `}`, which ends a block or an object; after `++`/`--`, which may be postfix or the prefix of the
  // next statement; after the contextual word `of`), the module is refused rather than guessed.
  const isDot = (token: Token | undefined) => token?.kind === "punct" && token.value === ".";
  // The word at `index` follows a property dot (`a.if`, `a?.of`), not a spread's `...`.
  const isProperty = (index: number) => isDot(tokens.at(index - 1)) && !isDot(tokens.at(index - 2));
  const regexAllowed = () => {
    const last = tokens.at(-1), before = tokens.at(-2);
    if (!last) return true;
    if (last.kind === "id") {
      if (isProperty(-1)) return false;
      if (last.value === "of") fail("a / after `of` is ambiguous");
      return REGEX_AFTER.has(last.value);
    }
    if (last.kind !== "punct") return false;
    if (last.value === ")") return last.header === true;
    if (last.value === "}") fail("a / after } is ambiguous");
    if ((last.value === "+" || last.value === "-") && before?.kind === "punct" && before.value === last.value && before.start === last.start - 1) {
      fail(`a / after ${last.value}${last.value} is ambiguous`);
    }
    return last.value !== "]";
  };
  // The rest of a template, from just after "`" or a closing "}" of `${`. A `${` is pushed as a
  // punctuator, so an expression inside it reads like one after an operator.
  const templateTail = () => {
    while (at < source.length) {
      const c = source[at];
      if (c === "\\") { at += 2; continue; }
      if (c === "`") { at++; push("template", "", at - 1); return; }
      if (c === "$" && source[at + 1] === "{") { at += 2; braces.push("template"); push("punct", "${", at - 2); return; }
      at++;
    }
    fail("unterminated template");
  };
  while (at < source.length) {
    const c = source[at];
    if (/\s/.test(c)) { at++; continue; }
    if (c === "/" && source[at + 1] === "/") { const end = source.indexOf("\n", at); at = end < 0 ? source.length : end; continue; }
    if (c === "/" && source[at + 1] === "*") { const end = source.indexOf("*/", at + 2); if (end < 0) fail("unterminated comment"); at = end + 2; continue; }
    if (c === "'" || c === '"') {
      let value = "";
      const start = at++;
      for (;;) {
        if (at >= source.length || source[at] === "\n") fail("unterminated string");
        const d = source[at];
        if (d === c) { at++; break; }
        if (d === "\\") { value += source.slice(at, at + 2); at += 2; continue; }
        value += d;
        at++;
      }
      push("string", value, start);
      continue;
    }
    if (c === "`") { at++; templateTail(); continue; }
    if (c === "}" && braces.at(-1) === "template") { at++; braces.pop(); templateTail(); continue; }
    if (isIdStart(c) || c === "\\") {
      const start = at;
      while (at < source.length && (isIdPart(source[at]) || source[at] === "\\")) at++;
      push("id", source.slice(start, at), start);
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(source[at + 1] ?? ""))) {
      const start = at;
      while (at < source.length && /[0-9A-Za-z_.]/.test(source[at])) at++;
      push("number", source.slice(start, at), start);
      continue;
    }
    if (c === "/" && regexAllowed()) {
      let inClass = false;
      const start = at++;
      for (;;) {
        if (at >= source.length || source[at] === "\n") fail("unterminated regular expression");
        const d = source[at];
        if (d === "\\") { at += 2; continue; }
        if (d === "[") inClass = true;
        else if (d === "]") inClass = false;
        else if (d === "/" && !inClass) { at++; break; }
        at++;
      }
      while (at < source.length && isIdPart(source[at])) at++;
      push("regex", "", start);
      continue;
    }
    if (c === "{") braces.push("brace");
    else if (c === "}") braces.pop();
    if (c === "(") {
      // if (…), while (…), for (…), for await (…), with (…), never a property such as `a.if(…)`.
      const word = tokens.at(-1);
      const head = word?.kind === "id" && !isProperty(-1)
        && (HEADERS.has(word.value) || (word.value === "await" && tokens.at(-2)?.kind === "id" && tokens.at(-2)?.value === "for" && !isProperty(-2)));
      parens.push(head);
    }
    push("punct", c, at, c === ")" ? parens.pop() === true : undefined);
    at++;
  }
  if (braces.includes("template")) fail("unterminated template");
  return tokens;
}

// A string literal's value; specifiers with escapes are refused rather than decoded.
function literal(token: Token | undefined) {
  if (token?.kind !== "string") return null;
  if (token.value.includes("\\")) throw new Error("a module specifier may not contain an escape");
  return token.value;
}

// The one release module that may load a computed module: the kit's loader (ui/kit/modules.ts),
// which imports only entries the manifest lists. scripts/static-ui-boundary.mjs grants its source
// the same single exception.
export const UI_MODULE_LOADER = "kit/modules.js";

// Every static and dynamic import specifier and every re-export source of a module. Throws for an
// import() whose argument is not a single string literal (a template literal is not one, with or
// without substitutions), unless `computed` allows it, and for an import it cannot read.
export function moduleSpecifiers(source: string, { computed = false }: { computed?: boolean } = {}): string[] {
  const tokens = tokenize(source);
  const found: string[] = [];
  const is = (token: Token | undefined, kind: Token["kind"], value?: string) => token?.kind === kind && (value === undefined || token.value === value);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i], previous = tokens[i - 1], next = tokens[i + 1];
    if (token.kind !== "id" || (token.value !== "import" && token.value !== "export")) continue;
    // A property (`a.import`) or an object key (`{ import: 1 }`) is not the keyword.
    if (is(previous, "punct", ".") || is(next, "punct", ":")) continue;
    if (token.value === "import") {
      if (is(next, "punct", ".")) continue; // import.meta
      if (is(next, "punct", "(")) {
        const specifier = literal(tokens[i + 2]);
        const after = tokens[i + 3];
        if (specifier === null || !(is(after, "punct", ")") || is(after, "punct", ","))) {
          if (computed) continue;
          throw new Error("import() must name its module with a string literal");
        }
        found.push(specifier);
        continue;
      }
      const direct = literal(next);
      if (direct !== null) { found.push(direct); continue; }
      // import x, { a as b }, * as n from "…" (a binding may itself be called `from`)
      let j = i + 1, depth = 0;
      while (j < tokens.length && !(depth === 0 && is(tokens[j], "id", "from") && is(tokens[j + 1], "string"))) {
        const part = tokens[j];
        if (!(part.kind === "id" || (part.kind === "punct" && ["{", "}", ",", "*"].includes(part.value)) || part.kind === "string")) {
          throw new Error("unreadable import statement");
        }
        if (is(part, "punct", "{")) depth++;
        else if (is(part, "punct", "}")) depth--;
        j++;
      }
      const specifier = literal(tokens[j + 1]);
      if (specifier === null) throw new Error("unreadable import statement");
      found.push(specifier);
      i = j + 1;
      continue;
    }
    // export * [as n] from "…", export { … } [from "…"]; every other export names no module.
    let j = i + 1;
    if (is(next, "punct", "*")) {
      j++;
      if (is(tokens[j], "id", "as")) j += 2;
    } else if (is(next, "punct", "{")) {
      while (j < tokens.length && !is(tokens[j], "punct", "}")) j++;
      j++;
      if (!is(tokens[j], "id", "from")) continue;
    } else continue;
    if (!is(tokens[j], "id", "from")) throw new Error("unreadable export statement");
    const specifier = literal(tokens[j + 1]);
    if (specifier === null) throw new Error("unreadable export statement");
    found.push(specifier);
    i = j + 1;
  }
  return found;
}

// ---------------------------------------------------------------------------------------------
// Validation.

const VIEW = /^[a-z][a-z0-9-]*$/;
const PAGE_PATH = /^(?:[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*)?$/;
const SHA256 = /^[0-9a-f]{64}$/;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const decoder = new TextDecoder("utf-8", { fatal: true });

function pageOf(value: unknown, where: string, files: ReadonlyMap<string, Buffer>): UiPage {
  if (!isRecord(value)) throw new Error(`${where} is not an object`);
  const { view, label, order, paths, requires, entry, styles } = value;
  if (typeof view !== "string" || !VIEW.test(view)) throw new Error(`${where} has an invalid view name`);
  if (typeof label !== "string" || !label.trim() || label.length > 80 || /[\u0000-\u001f\u007f]/.test(label)) throw new Error(`${where} has an invalid label`);
  if (typeof order !== "number" || !Number.isFinite(order)) throw new Error(`${where} has an invalid order`);
  if (!Array.isArray(paths) || !paths.length || !paths.every(item => typeof item === "string" && PAGE_PATH.test(item)) || new Set(paths).size !== paths.length) {
    throw new Error(`${where} has invalid paths`);
  }
  if (!Array.isArray(requires) || new Set(requires).size !== requires.length) throw new Error(`${where} has invalid requirements`);
  for (const gate of requires) {
    if (!(PAGE_REQUIREMENTS as readonly unknown[]).includes(gate)) throw new Error(`${where} requires an unknown feature ${JSON.stringify(gate)}`);
  }
  if (typeof entry !== "string" || !entry.endsWith(".js") || !files.has(entry)) throw new Error(`${where} names a missing entry module`);
  if (!Array.isArray(styles) || new Set(styles).size !== styles.length) throw new Error(`${where} has invalid styles`);
  for (const style of styles) {
    if (typeof style !== "string" || !style.endsWith(".css") || !files.has(style)) throw new Error(`${where} names a missing style ${JSON.stringify(style)}`);
  }
  return { view, label, order, paths: [...paths], requires: [...requires] as PageRequirement[], entry, styles: [...styles] };
}

function pagesOf(section: unknown, name: string, files: ReadonlyMap<string, Buffer>) {
  if (!isRecord(section) || !Array.isArray(section.pages)) throw new Error(`release.json ${name}.pages is not a list`);
  const pages = section.pages.map((page, index) => pageOf(page, `release.json ${name}.pages[${index}]`, files));
  const views = new Set<string>(), claimed = new Set<string>();
  for (const page of pages) {
    if (views.has(page.view)) throw new Error(`release.json declares the ${name} view ${page.view} twice`);
    views.add(page.view);
    for (const item of page.paths) {
      if (claimed.has(item)) throw new Error(`release.json claims the ${name} path ${JSON.stringify(item)} twice`);
      claimed.add(item);
    }
  }
  return pages;
}

// Validate one release's files (paths below public/ui) and compute its revision. Throws, naming
// the first reason, for anything the server will not serve.
export function buildUiRelease(input: ReadonlyMap<string, Uint8Array>): UiRelease {
  const files = new Map<string, Buffer>();
  let total = 0;
  for (const [name, bytes] of input) {
    if (!UI_SERVED_PATH.test(name)) throw new Error(`${name} is not a release path`);
    total += bytes.length;
    if (total > UI_RELEASE_MAX_BYTES) throw new Error(`the release exceeds ${UI_RELEASE_MAX_BYTES} bytes`);
    files.set(name, Buffer.from(bytes));
  }
  const text = new Map<string, string>();
  for (const [name, bytes] of files) {
    let value: string;
    try { value = decoder.decode(bytes); } catch { throw new Error(`${name} is not UTF-8`); }
    if (/<\/(?:script|style)/i.test(value)) throw new Error(`${name} contains a closing script or style tag`);
    text.set(name, value);
  }

  const raw = text.get(UI_MANIFEST);
  if (raw === undefined) throw new Error("the release has no release.json");
  let data: unknown;
  try { data = JSON.parse(raw); } catch { throw new Error("release.json is not valid JSON"); }
  if (!isRecord(data) || data.schema !== 1) throw new Error("release.json is not a schema 1 manifest");
  const epoch = data.securityEpoch;
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0) throw new Error("release.json has an invalid securityEpoch");
  if (!isRecord(data.files)) throw new Error("release.json files is not an object");
  const hashes: Record<string, string> = {};
  for (const [name, hash] of Object.entries(data.files)) {
    if (name === UI_MANIFEST || !files.has(name)) throw new Error(`release.json lists a missing file ${name}`);
    if (typeof hash !== "string" || !SHA256.test(hash) || createHash("sha256").update(files.get(name)!).digest("hex") !== hash) {
      throw new Error(`release.json has the wrong hash for ${name}`);
    }
    hashes[name] = hash;
  }
  for (const name of files.keys()) {
    if (name !== UI_MANIFEST && !Object.hasOwn(hashes, name)) throw new Error(`release.json does not list ${name}`);
  }

  const activity = pagesOf(data.activity, "activity", files);
  const admin = pagesOf(data.admin, "admin", files);
  for (const page of activity) {
    if (RESERVED_VIEWS.includes(page.view) || page.view.startsWith("icon")) throw new Error(`the view name ${page.view} is reserved`);
    for (const item of page.paths) if (reservedPagePath(item)) throw new Error(`the path ${JSON.stringify(item)} of ${page.view} is reserved`);
  }
  // An admin page path must be one the server answers with the admin shell (src/web/admin-paths.ts),
  // or a refresh or a deep link would reach another router. "" is the dashboard's home, which stays
  // Overview's (public/admin-routes.js ignores it).
  for (const page of admin) {
    for (const item of page.paths) if (item && !isAdminShellPath(`/${item}`)) throw new Error(`the admin path ${JSON.stringify(item)} of ${page.view} is not served by the admin shell`);
  }
  for (const view of ROUTED_VIEWS) {
    if (!activity.some(page => page.view === view)) throw new Error(`the release does not provide the ${view} view`);
  }

  for (const [name, value] of text) {
    if (!name.endsWith(".js")) continue;
    let specifiers: string[];
    try { specifiers = moduleSpecifiers(value, { computed: name === UI_MODULE_LOADER }); } catch (error) { throw new Error(`${name}: ${(error as Error).message}`); }
    for (const specifier of specifiers) {
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) throw new Error(`${name} imports ${JSON.stringify(specifier)}, which is not a relative path`);
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(name), specifier));
      if (!target.endsWith(".js") || !files.has(target)) throw new Error(`${name} imports ${JSON.stringify(specifier)}, which is not a module of this release`);
    }
  }

  const served = new Map<string, UiFile>();
  for (const [name, bytes] of files) served.set(name, { bytes, type: TYPES[path.posix.extname(name)] });
  return {
    revision: uiRevision(files),
    epoch,
    manifest: { schema: 1, securityEpoch: epoch, activity: { pages: activity }, admin: { pages: admin }, files: hashes },
    files: served,
  };
}

// ---------------------------------------------------------------------------------------------
// The store.

// Where a store reads releases: the served anchor's files, and those of the anchors served before
// it (most recent first). Tests inject an in-memory source through createWebApp's `uiSource`.
export interface UiAnchorSource {
  current(): { anchor: string; files: ReadonlyMap<string, Uint8Array> };
  previous(): { anchor: string; files: ReadonlyMap<string, Uint8Array> }[];
}

export function anchoredUiSource(root?: string, session?: string): UiAnchorSource {
  return {
    current: () => readDashboardView(view => ({ anchor: view.anchor, files: view.ui() }), root, session),
    previous: () => recentUiSources(root),
  };
}

export type UiStore = ReturnType<typeof createUiAssets>;

// The current release plus those of the persisted anchors, so a tab opened before a release or a
// restart can still import its own revision. A revision whose security epoch is below the current
// release's is dropped and answers 404.
export function createUiAssets({ anchorSource }: { anchorSource: UiAnchorSource }) {
  const built = new WeakMap<object, UiRelease | Error>();
  const releases = new Map<string, UiRelease>();
  const listeners = new Set<(release: UiRelease | null) => void>();
  let floor = 0, loaded = false, last: string | null | undefined;

  // Null when the anchor has no release; throws its refusal.
  function build(files: ReadonlyMap<string, Uint8Array>): UiRelease | null {
    if (!files.size) return null;
    let result = built.get(files);
    if (!result) {
      try { result = buildUiRelease(files); } catch (error) { result = error instanceof Error ? error : new Error(String(error)); }
      built.set(files, result);
    }
    if (result instanceof Error) throw result;
    return result;
  }
  function remember(release: UiRelease) {
    releases.delete(release.revision);
    releases.set(release.revision, release);
    if (releases.size > KEEP_ANCHORS + 1) releases.delete(releases.keys().next().value!);
  }
  function current(): UiRelease | null {
    if (!loaded) {
      loaded = true;
      for (const entry of [...anchorSource.previous()].reverse()) {
        try { const release = build(entry.files); if (release) remember(release); } catch { /* a refused release is not retained */ }
      }
    }
    const release = build(anchorSource.current().files);
    if (release) {
      remember(release);
      // The served release's own epoch, never a higher one seen before: a rollback from an
      // epoch-raising candidate to the previous anchor must keep serving that anchor's files.
      floor = release.epoch;
    }
    for (const [revision, kept] of releases) if (kept.epoch < floor) releases.delete(revision);
    const revision = release?.revision ?? null;
    if (last !== undefined && last !== revision) {
      for (const listener of listeners) {
        try { listener(release); } catch { /* a listener never breaks serving */ }
      }
    }
    last = revision;
    return release;
  }
  function retained(revision: string) {
    try { current(); } catch { /* the current anchor's refusal does not withdraw older releases */ }
    return releases.get(revision);
  }
  return {
    current,
    file(revision: string, name: string): UiFile | undefined {
      return retained(revision)?.files.get(name);
    },
    // The current release's Activity page that answers `pagePath`.
    pageFor(pagePath: string): UiPage | undefined {
      return current()?.manifest.activity.pages.find(page => page.paths.includes(pagePath));
    },
    epochOf(revision: string): number | undefined {
      return retained(revision)?.epoch;
    },
    // Told when the served revision changes, as observed by the next read of the current release.
    onChange(listener: (release: UiRelease | null) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

let store: UiStore | undefined;
export function uiAssets(): UiStore {
  return (store ??= createUiAssets({ anchorSource: anchoredUiSource() }));
}

// What /api/health reports for the release surface. `revision` is null when the served commit has
// no release.
export function uiViewHealth(ui: UiStore, session: string) {
  try {
    const release = ui.current();
    return { session, revision: release?.revision ?? null, api: UI_API_VERSION, epoch: release?.epoch ?? 0 };
  } catch (error) {
    return { session, refused: true as const, error: String((error as Error)?.message ?? error).split("\n", 1)[0].slice(0, 300) };
  }
}

// GET /ui/<revision>/<path>: a retained release's file, or a 404 that ends the request. It never
// redirects (CSP ignores the path after a redirect) and needs no session.
const REQUEST = /^\/([0-9a-f]{64})\/(.+)$/;
export function serveUiRelease(ui: UiStore) {
  return (req: Request, res: Response, _next: NextFunction) => {
    const match = REQUEST.exec(req.path);
    let file: UiFile | undefined;
    if ((req.method === "GET" || req.method === "HEAD") && match && UI_SERVED_PATH.test(match[2])) {
      try { file = ui.file(match[1], match[2]); } catch { file = undefined; }
    }
    if (!file) return res.status(404).end();
    res.setHeader("Content-Type", file.type);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("Content-Length", String(file.bytes.length));
    return req.method === "HEAD" ? res.end() : res.end(file.bytes);
  };
}
