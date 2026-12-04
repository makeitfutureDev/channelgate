// Static rule: no plain filesystem call on a path under a container-writable artifact directory.
//
// Why: a channel's artifact dir (`target.artifactDir`, `channelArtifactDir`, the SSH files and the
// carry staging dir under it) is bind-mounted read-write into the channel's container, and under
// rootless Podman the agent there is the daemon's own uid. Any name below it can be a symlink to
// anywhere on the host by the time the daemon touches it, and `node:fs` follows links: a plain
// `writeFileSync` there once wrote an authorized_keys file into the operator's ~/.ssh, and a
// plain `readFile` returned a host file as a turn's answer. Daemon-side access goes through
// `src/gateway/shared-files.ts`, which opens every component below the base without following a
// link; this rule keeps a refactor from quietly going back to a path.
//
// Like its sibling static-secret-writes.mjs it is a deliberately SIMPLE, explainable pass over
// src/, not a data-flow analysis:
//   1. a name is "artifact-derived" when it is declared or assigned from a path expression — a
//      `path.join`/`path.resolve` call, a template string, a plain alias, or a call to one of the
//      ROOT helpers — that mentions a ROOT or a name already artifact-derived (repeated to a
//      fixpoint; by name, within the function that declares it and the functions inside it);
//   2. a call to one of the `node:fs` functions in FS_CALLS — the ones that read or change
//      CONTENT, or remove a tree — is flagged when one of its PATH arguments mentions a root or an
//      artifact-derived name. Probes that return no content (stat, lstat, access, readdir,
//      readlink) are not part of the rule.
// A call that is deliberate and reviewed carries `static-check: allow-shared-path <why>` in a
// comment on one of the three lines above it.
import { parse } from "acorn";

export const SHARED_ROOTS = /\b(?:artifactDir|artifactRoot|runArtifactRoot|stableArtifactRoot|channelArtifactDir|containerSshDir|sshUserDir|sshUsersDir|sshUsersDirOf|carryStagingDir|stagingDir)\b/;
export const ALLOW_MARKER = "static-check: allow-shared-path";

// How many leading arguments of each call are paths.
const ONE = ["appendFile", "chmod", "chown", "createReadStream", "createWriteStream", "lchown", "mkdir", "mkdtemp", "open", "readFile", "rm", "rmdir", "truncate", "unlink", "utimes", "writeFile"];
const TWO = ["copyFile", "cp", "link", "rename", "symlink"];
export const FS_CALLS = new Map([
  ...ONE.flatMap((name) => [[name, 1], [`${name}Sync`, 1]]),
  ...TWO.flatMap((name) => [[name, 2], [`${name}Sync`, 2]]),
]);

const PATH_BUILDERS = new Set(["join", "resolve", "normalize", "dirname"]);

function calleeName(callee) {
  if (callee?.type === "Identifier") return callee.name;
  if (callee?.type === "MemberExpression" && !callee.computed && callee.property?.type === "Identifier") return callee.property.name;
  return "";
}

const mentions = (text, names) => [...names].some((name) => new RegExp(`\\b${name.replace(/\$/g, "\\$")}\\b`).test(text));

// Is `node` an expression whose VALUE is a path built from its parts (so a root mentioned inside
// it makes the result a path under that root), as opposed to an arbitrary call that merely takes
// one as an input?
function isPathExpression(node, roots) {
  if (!node) return false;
  switch (node.type) {
    case "Identifier":
    case "MemberExpression":
    case "TemplateLiteral":
      return true;
    case "AwaitExpression":
      return isPathExpression(node.argument, roots);
    case "ConditionalExpression":
      return isPathExpression(node.consequent, roots) || isPathExpression(node.alternate, roots);
    case "LogicalExpression":
    case "BinaryExpression":
      return isPathExpression(node.left, roots) || isPathExpression(node.right, roots);
    case "CallExpression": {
      const name = calleeName(node.callee);
      if (roots.test(name)) return true;
      const object = node.callee?.type === "MemberExpression" ? node.callee.object : null;
      const onPath = object?.type === "Identifier" ? object.name === "path" : object?.type === "MemberExpression" && object.object?.name === "path";
      return onPath && PATH_BUILDERS.has(name);
    }
    default:
      return false;
  }
}

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

// Like walk(), and tells the visitor which functions enclose each node (outermost first).
function walkScoped(node, visit, scopes = []) {
  if (!node || typeof node.type !== "string") return;
  visit(node, scopes);
  const inner = FUNCTIONS.has(node.type) ? [...scopes, node] : scopes;
  for (const key of Object.keys(node)) {
    if (key === "loc" || key === "start" || key === "end") continue;
    const child = node[key];
    if (Array.isArray(child)) for (const item of child) walkScoped(item, visit, inner);
    else if (child && typeof child === "object" && typeof child.type === "string") walkScoped(child, visit, inner);
  }
}

// → ["<file>:<line>: <message>", …] for one source file.
export function findSharedPathCalls(file, source, { roots = SHARED_ROOTS } = {}) {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true, locations: true });
  const text = (node) => source.slice(node.start, node.end);
  // Every binding with the function it was written in (null = the module itself), and every
  // filesystem call with the chain of functions around it.
  const bindings = [];
  const calls = [];
  walkScoped(ast, (node, scopes) => {
    const owner = scopes.at(-1) || null;
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.init) bindings.push({ name: node.id.name, init: node.init, owner });
    if (node.type === "AssignmentExpression" && node.left?.type === "Identifier") bindings.push({ name: node.left.name, init: node.right, owner });
    if (node.type === "CallExpression" && FS_CALLS.has(calleeName(node.callee))) calls.push({ node, scopes });
  });
  // The names a call can see: those bound in the functions around it and in the module. Two
  // functions that both call a variable `dir` do not taint each other.
  const derivedCache = new Map();
  const derivedFor = (scopes) => {
    const key = scopes.at(-1) || null;
    if (derivedCache.has(key)) return derivedCache.get(key);
    const visible = new Set([null, ...scopes]);
    const local = bindings.filter((binding) => visible.has(binding.owner));
    const derived = new Set();
    for (let changed = true; changed;) {
      changed = false;
      for (const { name, init } of local) {
        if (derived.has(name) || !isPathExpression(init, roots)) continue;
        const body = text(init);
        if (roots.test(body) || mentions(body, derived)) {
          derived.add(name);
          changed = true;
        }
      }
    }
    derivedCache.set(key, derived);
    return derived;
  };
  const lines = source.split("\n");
  const out = [];
  for (const { node, scopes } of calls) {
    const name = calleeName(node.callee);
    const derived = derivedFor(scopes);
    const target = node.arguments.slice(0, FS_CALLS.get(name)).map(text).find((argument) => roots.test(argument) || mentions(argument, derived));
    if (!target) continue;
    const line = node.loc.start.line;
    if (lines.slice(Math.max(0, line - 4), line).some((l) => l.includes(ALLOW_MARKER))) continue;
    out.push(`${file}:${line}: ${name}() on a path under a container-writable artifact dir (${target.slice(0, 80)}) — it follows a link the container planted. Use src/gateway/shared-files.ts, or mark a reviewed exception with "${ALLOW_MARKER} <why>"`);
  }
  return out;
}
