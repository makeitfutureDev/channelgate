// The "gateway-usage" skill: the operating manual the agent reads to work inside Slack (how to
// write replies, tag people, set reminders, make tables/canvases, run background jobs, etc.). It
// is a GATEWAY-MANAGED skill — like `channel-memory`, we materialize it into every channel folder
// per run so it's always present and always current, no symlinks (confinement denies reading
// anything outside the folder, so the bytes must live inside it).
//
// Source model — a per-file OVERLAY:
//   • the built-in DEFAULT ships in the repo at src/gateway/gateway-usage/ (in git — the
//     restorable baseline). Never written to at runtime.
//   • admin OVERRIDES live at ~/.channelgate/config/gateway-usage/ (runtime, gitignored).
//   The ACTIVE guide is default ∪ override with the override winning per file. So an admin can
//   rewrite any file live (full "B" customization) and restore the default at any time — while a
//   gateway update that adds/changes default files still shows through for files nobody overrode.
import { fileURLToPath } from "node:url";
import { mkdir, readFile, writeFile, readdir, rm, access } from "node:fs/promises";
import path from "node:path";
import { containerAccessNote } from "./runtime-access.js";
import { getComposioMode, getEmailAccountsEnabled } from "../config/settings.js";
import { gatewayRoot } from "../config/paths.js";
import { mkdirWithin, readNoFollowWithin, readdirWithin, removeWithin, writeNoFollowWithin } from "./safe-fs.js";
import { DEFAULT_PLATFORM, platformOr, platformSupports, isPlatformId } from "../platforms/registry.js";
import { renamedToolsTable } from "../mcp/tool-names.ts";
import { passMemo } from "./skills/pass-scope.ts";
import {
  gitAt, guideOverrideStatus, overrideStatusOf, beforeOverrideWrite, recordShippedBase, forgetOverrideBase,
  compareGuideOverride, logGuideOverrideStatus,
} from "./guide-overrides.ts";
import { guidePlaceholdersIn, lostGuidePlaceholders } from "./guide-placeholders.ts";

const SKILL = "gateway-usage";
const MARKER = ".gateway-usage-skill"; // ours to refresh/prune (≠ granted skills / library stubs)

const here = path.dirname(fileURLToPath(import.meta.url));
export function defaultGuideDir() {
  return path.join(here, "gateway-usage");
}
export function overrideGuideDir() {
  return path.join(gatewayRoot(), "config", "gateway-usage");
}
// Where an admin-saved page's shipped base is recorded and checked (./guide-overrides.ts): the
// real guide directories, and git at the checkout the shipped guide lives in (none for an install
// that is not a git checkout).
const REPO_ROOT = path.resolve(here, "..", "..");
export function guideOverrideDirs() {
  return { defaultDir: defaultGuideDir(), overrideDir: overrideGuideDir(), git: gitAt(REPO_ROOT) };
}

// A guide file path is valid iff it's SKILL.md, references/<slug>.md, scripts/<slug>.py|.mjs, or
// platforms/<platformId>/<slug>.md — no traversal. The platform segment is checked
// against the registry, so an admin cannot create a directory for a platform that does not exist
// (it would silently never be read, which reads as "my edit was ignored").
const FILE_RE = /^(SKILL\.md|references\/[A-Za-z0-9._-]+\.md|scripts\/[A-Za-z0-9._-]+\.(?:py|mjs)|platforms\/([a-z0-9]+)\/[A-Za-z0-9._-]+\.md)$/;
export function validGuideFile(file) {
  const f = String(file || "").trim().replace(/^\.\//, "");
  const m = FILE_RE.exec(f);
  if (!m || f.includes("..")) return "";
  if (m[2] && !isPlatformId(m[2])) return "";
  return f;
}

// Where a platform file lands once materialized: platforms/<id>/x.md overlays references/x.md,
// and platforms/<id>/SKILL.md overlays SKILL.md.
export function guideTargetPath(rel) {
  const m = /^platforms\/[a-z0-9]+\/(.+)$/.exec(rel);
  if (!m) return rel;
  return m[1] === "SKILL.md" ? "SKILL.md" : `references/${m[1]}`;
}

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

// Relative source paths under a guide dir: SKILL.md at the root, references/*.md,
// scripts/*.py, and platforms/<id>/*.md. Missing dir → [].
async function listGuideFiles(dir) {
  const out = [];
  if (await exists(path.join(dir, "SKILL.md"))) out.push("SKILL.md");
  try {
    for (const e of await readdir(path.join(dir, "references"), { withFileTypes: true })) {
      if (e.isFile() && e.name.endsWith(".md")) out.push(`references/${e.name}`);
    }
  } catch {
    /* no references dir */
  }
  try {
    for (const e of await readdir(path.join(dir, "scripts"), { withFileTypes: true })) {
      if (e.isFile() && (e.name.endsWith(".py") || e.name.endsWith(".mjs"))) out.push(`scripts/${e.name}`);
    }
  } catch {
    /* no scripts dir */
  }
  try {
    for (const platform of await readdir(path.join(dir, "platforms"), { withFileTypes: true })) {
      if (!platform.isDirectory() || !isPlatformId(platform.name)) continue;
      for (const e of await readdir(path.join(dir, "platforms", platform.name), { withFileTypes: true })) {
        if (e.isFile() && e.name.endsWith(".md")) out.push(`platforms/${platform.name}/${e.name}`);
      }
    }
  } catch {
    /* no platforms dir */
  }
  return out;
}

// The active SOURCE set: relPath → { src, overridden }. Override wins per file; union of both dirs.
// These are the files an admin can read and rewrite, including every platforms/<id>/ file — the
// platform resolution below happens afterwards, per channel.
async function activeFiles() {
  const def = defaultGuideDir();
  const ovr = overrideGuideDir();
  const overrideRels = new Set(await listGuideFiles(ovr));
  const rels = new Set([...(await listGuideFiles(def)), ...overrideRels]);
  const map = new Map();
  for (const rel of rels) {
    const overridden = overrideRels.has(rel);
    map.set(rel, { src: path.join(overridden ? ovr : def, rel), overridden });
  }
  return map;
}

// Resolve the source set down to what ONE platform's channel folder should contain:
//   • platforms/<platform>/x.md replaces references/x.md (or SKILL.md), keeping the shared path
//   • platforms/<other>/… is dropped entirely — a Teams channel never sees Slack's reply mechanics
//   • the adapter's guideDrop removes shared files describing capabilities this surface lacks,
//     UNLESS the platform supplies its own version of that file
//   • a page that describes a capability-registered tool (GUIDE_CAPABILITY_FILES) is dropped
//     wherever that capability does not hold right now
// Returns targetRel → { src, overridden }.
export async function resolvedGuideFiles(platform = DEFAULT_PLATFORM) {
  const adapter = platformOr(platform);
  // One listing of both folders per workspace skill pass (skills/pass-scope.ts), not per folder.
  const sources = await passMemo("guide:active-files", activeFiles);
  const out = new Map();
  const platformOwned = new Set();

  for (const [rel, entry] of sources) {
    if (!rel.startsWith("platforms/")) continue;
    const [, owner] = rel.split("/");
    if (owner !== adapter.id) continue;
    const target = guideTargetPath(rel);
    if (lacksCapability(adapter, target)) continue;
    platformOwned.add(target);
    out.set(target, entry);
  }
  for (const [rel, entry] of sources) {
    if (rel.startsWith("platforms/")) continue;
    if (platformOwned.has(rel)) continue; // the platform supplies its own version
    if (adapter.guideDrop.includes(rel) || lacksCapability(adapter, rel)) continue;
    if (rel === EMAIL_GUIDE_FILE && !getEmailAccountsEnabled()) continue; // admin switch is off
    if (rel === RENAMED_TOOLS_FILE && !passRenamedToolsTable()) continue; // nothing was renamed
    out.set(rel, entry);
  }
  return out;
}

// Placeholders every guide source may use, so a shared file can name the surface it is running on
// without being forked per platform.
// Feature conditions a guide source can carry, so agents are told only about what this gateway
// has switched on. Two forms, both removed from the materialized file:
//   • a line ending in ` <!--if:NAME-->` is kept (minus the marker) only while NAME holds;
//   • a line that is exactly `<!--if:NAME-->` opens a block kept only while NAME holds, closed by a
//     line that is exactly `<!--endif-->` (blocks do not nest).
// An unknown NAME never holds, so a typo hides text instead of leaking it everywhere.
// A condition may also be a fact of the channel's chat system (`question-forms`): it is asked
// with the platform id the file is being materialized for.
const EMAIL_GUIDE_FILE = "references/email.md";
// The retired tool names and what to call now (src/mcp/tool-names.ts), as the table
// `{{RENAMED_TOOLS}}` stands for: shipped only while that table has a row, like a page the
// adapter's guideDrop removes.
const RENAMED_TOOLS_FILE = "references/renamed-tools.md";
const GUIDE_CONDITIONS = {
  email: () => getEmailAccountsEnabled(),
  "composio-sdk": () => getComposioMode() === "sdk",
  "composio-personal": () => getComposioMode() !== "sdk",
  "question-forms": (platformId) => platformSupports(platformId, "questionForms") === true,
};
// Reference pages that describe a tool registered by capability: shipped exactly where the
// capability holds right now (a connection-dependent one included), whoever supplies the page.
const GUIDE_CAPABILITY_FILES = { "references/questions.md": "questionForms" };
const lacksCapability = (adapter, rel) => Object.hasOwn(GUIDE_CAPABILITY_FILES, rel) && platformSupports(adapter.id, GUIDE_CAPABILITY_FILES[rel]) !== true;
// A condition is the same for every folder of one platform in a workspace skill pass, so the pass
// asks it once (skills/pass-scope.ts); outside a pass it is asked at every marker, as always.
function guideCondition(name, platformId) {
  const check = Object.hasOwn(GUIDE_CONDITIONS, name) ? GUIDE_CONDITIONS[name] : null;
  return passMemo(`guide:condition:${name}:${platformId}`, () => Boolean(check && check(platformId)));
}
const passRenamedToolsTable = () => passMemo("guide:renamed-tools", () => renamedToolsTable());
export function applyGuideConditions(content, platformId = DEFAULT_PLATFORM) {
  const out = [];
  let block = null; // null outside a block, else whether the block is kept
  for (const line of String(content).split("\n")) {
    const open = /^<!--if:([a-z0-9-]+)-->$/.exec(line.trim());
    if (open && block === null) { block = guideCondition(open[1], platformId); continue; }
    if (line.trim() === "<!--endif-->" && block !== null) { block = null; continue; }
    if (block === false) continue;
    const inline = / <!--if:([a-z0-9-]+)-->$/.exec(line);
    if (inline) { if (guideCondition(inline[1], platformId)) out.push(line.slice(0, inline.index)); continue; }
    out.push(line);
  }
  return out.join("\n");
}

// Platform sections: a few lines of a SHARED file that only one surface needs, without forking the
// whole file into platforms/<id>/ (a SKILL.md overlay would copy every line and drift). Same two
// forms as the conditions, keyed on the channel's platform id:
//   • a line ending in ` <!--platform:ID-->` is kept (minus the marker) only on platform ID;
//   • a line that is exactly `<!--platform:ID-->` opens a block kept only on platform ID, closed by
//     a line that is exactly `<!--endplatform-->` (blocks do not nest).
// An id that is not the channel's — an unknown one included — keeps nothing; a malformed marker is
// left as plain text (test/guide-platform-sections.test.js lints the shipped files). The markers are a
// separate grammar from `<!--if:…-->` on purpose: a renderer that predates them passes them through
// verbatim instead of hiding the text, so a guide-file edit reaches its surface before the daemon
// that understands the marker is deployed.
export function applyPlatformSections(content, platformId) {
  const out = [];
  let block = null; // null outside a block, else whether the block is kept
  for (const line of String(content).split("\n")) {
    const open = /^<!--platform:([a-z0-9-]+)-->$/.exec(line.trim());
    if (open && block === null) { block = open[1] === platformId; continue; }
    if (line.trim() === "<!--endplatform-->" && block !== null) { block = null; continue; }
    if (block === false) continue;
    const inline = / <!--platform:([a-z0-9-]+)-->$/.exec(line);
    if (inline) { if (inline[1] === platformId) out.push(line.slice(0, inline.index)); continue; }
    out.push(line);
  }
  return out.join("\n");
}

// `access` and `renamed` are the same for every file of one folder: applyGatewayGuide computes
// them once (the renamed-tools table once per pass) instead of once per file.
function substitutePlatform(content, adapter, { access, renamed }) {
  return applyGuideConditions(applyPlatformSections(content, adapter.id), adapter.id)
    .replaceAll("{{PLATFORM}}", adapter.label)
    .replaceAll("{{PLATFORM_ID}}", adapter.id)
    .replaceAll("{{CONTAINER_ACCESS}}", access)
    .replaceAll("{{RENAMED_TOOLS}}", renamed);
}

// SKILL.md is the guide's index: its capability map is a table whose rows each send the agent to
// one reference file. A row whose file this channel does not get (the adapter's guideDrop, a
// feature switched off, a page only another platform ships) would point at nothing and name
// tools that are not registered here, so it is removed with its file. Only table rows are
// touched; prose that names a platform-only page belongs in a platform section.
const GUIDE_REFERENCE_RE = /references\/[A-Za-z0-9._-]+\.md/g;
export function pruneGuideIndex(content, present) {
  return String(content).split("\n").filter((line) => {
    if (!line.trimStart().startsWith("|")) return true;
    return (line.match(GUIDE_REFERENCE_RE) || []).every((rel) => present.has(rel));
  }).join("\n");
}

// Is any file currently overridden by an admin?
export async function guideIsOverridden() {
  return (await listGuideFiles(overrideGuideDir())).length > 0;
}

// All existing managed-content files under a materialized skill folder, as relative paths. `skillDir`
// is the pinned folder (a /proc/self/fd path from mkdirWithin): every listing goes through it, so a
// subfolder swapped for a link out of the folder lists nothing and nothing out there is pruned.
async function listSkillFolderFiles(skillDir) {
  const out = [];
  const list = async (rel, keep) => {
    try {
      for (const e of (await readdirWithin(skillDir, rel)) ?? []) {
        if (e.isFile() && keep(e.name)) out.push(rel ? `${rel}/${e.name}` : e.name);
      }
    } catch {
      /* none */
    }
  };
  await list("", (name) => name.endsWith(".md"));
  await list("references", (name) => name.endsWith(".md"));
  await list("scripts", (name) => name.endsWith(".py") || name.endsWith(".mjs"));
  return out;
}

// No-follow on both sides — the skill folder sits in the agent-writable workspace, so a planted
// symlink reads as "missing" and is replaced as a node (exclusive temp + rename), never written
// through. `dir` is the pinned skill folder (mkdirWithin); `rel`'s own subfolder is opened (or
// created) contained in it, so a subfolder swapped for a link never redirects the write.
async function writeIfChanged(dir, rel, content) {
  if ((await readNoFollowWithin(dir, rel)) === content) return;
  await writeNoFollowWithin(dir, rel, content);
}

// The folder's pages, in the resolved order: [targetRel, content], content null for a source that
// could not be read.
async function renderGuidePages(files, adapter, facts) {
  const pages = [];
  for (const [rel, { src }] of files) {
    let content = null;
    try {
      content = substitutePlatform(await readFile(src, "utf8"), adapter, facts);
      if (rel === "SKILL.md") content = pruneGuideIndex(content, files);
    } catch {
      content = null;
    }
    pages.push([rel, content]);
  }
  return pages;
}

// Materialize (refresh) the gateway-usage skill into a channel folder's .claude/skills, resolved
// for the channel's PLATFORM. Syncs the active file set write-on-change and prunes stale files, so
// an admin edit/reset — or a channel moving between surfaces — propagates on the next message. Marker-guarded: if a real (granted) skill of the same name is already there
// (no marker), leave it untouched. Best-effort — a source read failure skips that file, never wipes.
export async function applyGatewayGuide(cwd, { platform = DEFAULT_PLATFORM, target } = {}) {
  const adapter = platformOr(platform);
  const skillDir = path.join(cwd, ".claude", "skills", SKILL);
  // Respect a foreign skill of the same name: exists, has a SKILL.md, but isn't ours.
  if ((await exists(path.join(skillDir, "SKILL.md"))) && !(await exists(path.join(skillDir, MARKER)))) return;

  // A pass resolves and renders the pages once per platform and runtime target for all its folders
  // (skills/pass-scope.ts): they are the same bytes for each of them.
  const files = await passMemo(`guide:files:${adapter.id}`, () => resolvedGuideFiles(adapter.id));
  const facts = { access: containerAccessNote(target), renamed: passRenamedToolsTable() };
  const pages = await passMemo(`guide:pages:${adapter.id}:${facts.access}`, () => renderGuidePages(files, adapter, facts));
  // Recreate the managed path as REAL directories and pin it (safe-fs.js mkdirWithin): every
  // write, listing and prune below goes through that opened folder, so `.claude`, `skills` or the
  // skill folder swapped for a link at any moment redirects nothing onto the host.
  const pinned = await mkdirWithin(cwd, path.join(".claude", "skills", SKILL));
  try {
    await writeIfChanged(pinned.path, MARKER, "");
    const keep = new Set();
    for (const [rel, content] of pages) {
      if (content === null) continue; // unreadable source — skip (don't prune the existing copy either)
      keep.add(rel);
      await writeIfChanged(pinned.path, rel, content);
    }
    // Prune files we no longer ship (but never a source we merely failed to read this run). The
    // unlink happens in the pinned subfolder, never through a link.
    for (const rel of await listSkillFolderFiles(pinned.path)) {
      if (!keep.has(rel)) await removeWithin(pinned.path, rel);
    }
  } finally {
    await pinned.close();
  }
}

// ── Admin operations behind the gateway MCP tools ─────────────────────────────

// Overwrite one guide file's content in the override overlay. Propagates on the next message.
// The first save of a file records today's shipped page as its base; saving over an existing
// override keeps the base it has (a page saved before bases were recorded is inferred first, while
// its modification time is still the evidence). `status` is the file's state after the save;
// `wasStale` says the page it replaced was older than the shipped page; `lostPlaceholders` names
// the placeholders the shipped page holds and the saved text does not (saved all the same).
export async function updateGatewayGuide({ file, content, by = "" }) {
  const f = validGuideFile(file);
  if (!f) throw new Error(`Invalid guide file "${file}" — use "SKILL.md", "references/<name>.md", "scripts/<name>.py|.mjs", or "platforms/<platform>/<name>.md".`);
  const body = String(content ?? "");
  if (!body.trim()) throw new Error("Refusing to write empty content — pass the new file body.");
  const lostPlaceholders = await guideLostPlaceholders({ file: f, content: body });
  const dirs = guideOverrideDirs();
  const { existed, wasStale } = await beforeOverrideWrite(dirs, f);
  const dest = path.join(overrideGuideDir(), f);
  await mkdir(path.dirname(dest), { recursive: true });
  await writeFile(dest, body.endsWith("\n") ? body : body + "\n");
  if (!existed) await recordShippedBase(dirs, f, "recorded", by).catch(() => null);
  return { file: f, path: dest, status: await overrideStatusOf(dirs, f).catch(() => null), wasStale, lostPlaceholders };
}

// The placeholders ({{PLATFORM}} and the rest, ./guide-placeholders.ts) the SHIPPED page of `file`
// holds that `content` does not: what a page built from a conversation folder's filled-in copy
// loses. A page the shipped manual does not have, or an invalid name, loses none. Never throws.
export async function guideLostPlaceholders({ file, content } = {}) {
  const f = validGuideFile(file || "SKILL.md");
  if (!f) return [];
  const shipped = await readFile(path.join(defaultGuideDir(), f), "utf8").catch(() => null);
  return lostGuidePlaceholders(shipped, String(content ?? ""));
}

// Restore the built-in default: one file (drop its override → falls back to default), or all of it
// (remove the whole override overlay). Returns what was reset.
export async function resetGatewayGuide({ file } = {}) {
  const ovr = overrideGuideDir();
  if (file) {
    const f = validGuideFile(file);
    if (!f) throw new Error(`Invalid guide file "${file}" — use "SKILL.md", "references/<name>.md", "scripts/<name>.py|.mjs", or "platforms/<platform>/<name>.md".`);
    await rm(path.join(ovr, f), { force: true });
    await forgetOverrideBase(guideOverrideDirs(), f);
    // If that emptied the overlay, remove the (now-stale) override dir entirely (its base records
    // with it).
    if (!(await guideIsOverridden())) await rm(ovr, { recursive: true, force: true });
    return { file: f };
  }
  await rm(ovr, { recursive: true, force: true });
  return { file: "" };
}

// Read the active guide for inspection: with `file`, that file's content + whether it's overridden
// (+ its override status, null for a shipped page), RAW — the placeholders a folder copy has filled
// in are kept, listed in `placeholders`; without, the file list flagged default/override
// + whether any override is active + one status entry per overridden file.
export async function readGatewayGuide({ file } = {}) {
  const files = await activeFiles();
  const dirs = guideOverrideDirs();
  if (file) {
    const f = validGuideFile(file);
    if (!f) throw new Error(`Invalid guide file "${file}" — use "SKILL.md", "references/<name>.md", or "platforms/<platform>/<name>.md".`);
    const entry = files.get(f);
    if (!entry) throw new Error(`No such guide file "${f}".`);
    const content = await readFile(entry.src, "utf8");
    const status = entry.overridden ? await overrideStatusOf(dirs, f).catch(() => null) : null;
    return { file: f, overridden: entry.overridden, content, status, placeholders: guidePlaceholdersIn(content) };
  }
  const list = [...files.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([rel, { overridden }]) => ({ file: rel, overridden }));
  const status = await guideOverrideStatus(dirs, list.filter((entry) => entry.overridden).map((entry) => entry.file)).catch(() => []);
  return { files: list, overridden: await guideIsOverridden(), status };
}

// What differs for one overridden file (./guide-overrides.ts compareGuideOverride): against
// "shipped" (default) or "base".
export async function compareGatewayGuide({ file, against = "shipped" } = {}) {
  const f = validGuideFile(file);
  if (!f) throw new Error(`Invalid guide file "${file}" — use "SKILL.md", "references/<name>.md", "scripts/<name>.py|.mjs", or "platforms/<platform>/<name>.md".`);
  return compareGuideOverride(guideOverrideDirs(), f, against === "base" ? "base" : "shipped");
}

// Mark an overridden file as reviewed against today's shipped page: it stays as saved, and is not
// flagged as older until the shipped page changes again. Returns the file's status.
export async function keepGatewayGuide({ file, by } = {}) {
  const f = validGuideFile(file);
  if (!f) throw new Error(`Invalid guide file "${file}" — use "SKILL.md", "references/<name>.md", "scripts/<name>.py|.mjs", or "platforms/<platform>/<name>.md".`);
  const dirs = guideOverrideDirs();
  if (!(await overrideStatusOf(dirs, f))) throw new Error(`\`${f}\` is not customized: there is no admin-saved page to keep.`);
  const base = await recordShippedBase(dirs, f, "kept", by);
  if (!base) throw new Error(`\`${f}\` is a page an admin added: no shipped page has that name, so there is nothing to review it against.`);
  return { file: f, base, status: await overrideStatusOf(dirs, f) };
}

// Every admin-saved page's state, gateway-wide (shared files and every platform's own pages).
export async function gatewayGuideOverrideStatus() {
  return guideOverrideStatus(guideOverrideDirs(), await listGuideFiles(overrideGuideDir()));
}

// The startup warning: one line per admin-saved page that hides newer shipped text. Never throws.
export function logGatewayGuideOverrideStatus(log = console.warn) {
  return logGuideOverrideStatus(guideOverrideDirs(), () => listGuideFiles(overrideGuideDir()), log);
}

// A shared folder has one stable guide. Cross-platform followers receive their actual surface
// capabilities in the prompt rather than racing to replace the owner's files.
export async function linkedWorkspaceGuidePreamble(meta, target) {
  if (!meta?.workspaceLink || platformOr(meta.workspaceLink.platform).id === platformOr(meta.platform).id) return "";
  const adapter = platformOr(meta.platform);
  const files = await resolvedGuideFiles(adapter.id);
  const source = files.get("references/platform.md");
  const content = source ? substitutePlatform(await readFile(source.src, "utf8"), adapter, { access: containerAccessNote(target), renamed: passRenamedToolsTable() }) : "";
  return `\n[Actual chat surface for this linked-folder turn: ${adapter.label}. The folder's guide belongs to its source conversation; use these surface capabilities for this reply.]\n${content}\n[End actual chat surface]\n`;
}
