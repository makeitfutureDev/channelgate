// Engine-global discovery is outside the org/channel/user grant model, so every launch receives
// isolated state roots. Claude's auth/session root and shared skill plugins are stable + immutable
// to preserve safe warm sessions; user/library overlays and every Codex HOME are private per run.
import { createHash } from "node:crypto";
import { access, lstat, readFile, readdir, readlink } from "node:fs/promises";
import { copyTreeIntoShared, ensureSharedDir, makeSharedTempDir, readSharedFile, removeSharedPath, renameShared, writeSharedFile } from "./shared-files.ts";
import os from "node:os";
import path from "node:path";
import { buildSettings, enableSkills } from "./folders.js";
import { admitCustomMcpsInSettings } from "./custom-mcps.js";
import { openDirWithin, readFileNoFollow } from "./safe-fs.js";
import { parseFrontmatter, skillMetadata } from "./skills/frontmatter.js";
import { grantedPluginPackages, compilePluginPackage, relocatePluginServers, pluginSkillCatalog } from "./plugin-runtime.js";
import { ENGINE_IDS, requireAdapter } from "../engines/registry.js";
import { materializeSkill } from "./skills/materialize.js";
import { hashSkillFiles, normalizeSkillFiles } from "./skills/files.js";
import { openWorkspaceDirectory } from "./skills/workspace-backup.js";
import { hostClaudeStateDir, hostCodexStateDir } from "../engines/host-state.js";
import { channelArtifactDir } from "../config/paths.js";

// ── Isolated-runtime engine homes ─────────────────────────────────────────────────────────────
// Inside a container the engine's HOME is the channel's own persistent volume (plan §5/§8), so
// logins, the npm prefix, Claude's transcripts and Codex's state are per channel and the
// operator's real ~/.claude / ~/.codex are never mounted. These are IN-CONTAINER paths: the daemon
// never creates or reads them, it only names them in the child's environment. The backend may
// publish its own (target.container.home …) — prefer that, so the image layout stays the
// container backend's fact and these literals are only the documented default.
export const CONTAINER_AGENT_HOME = "/home/agent";

export function engineHomesFor(target = null) {
  if (!target) return null;
  if (target.backend === "host") {
    const home = os.homedir();
    const claudeConfigDir = hostClaudeStateDir();
    const codexHome = hostCodexStateDir();
    return {
      claudeHome: home,
      claudeConfigDir,
      claudeStateDir: claudeConfigDir,
      codexUserHome: home,
      codexHome,
      codexStateDir: codexHome,
    };
  }
  const home = target?.container?.home || CONTAINER_AGENT_HOME;
  const claudeConfigDir = target?.container?.claudeConfigDir || path.posix.join(home, ".claude");
  const codexHome = target?.container?.codexHome || path.posix.join(home, ".codex");
  return {
    claudeHome: home,
    claudeConfigDir,
    // Host-side state dirs the daemon reads for adoption/usage. There is no host counterpart for a
    // containerized session, so callers get "" rather than a path pointing at the operator's own.
    claudeStateDir: "",
    codexUserHome: home,
    codexHome,
    // Runtime-owned usage inspection reads CODEX_HOME inside the container. A volume's host
    // path is not a daemon-readable state directory under rootless Podman.
    codexStateDir: "",
  };
}

// Compatibility for callers refreshing artifacts after ensureUp: never publish a rootless
// volume path as readable state. Usage inspection now follows the resolved RuntimeTarget.
export function refreshRuntimeReadPaths(artifacts = {}, target = null) {
  if (target && target.backend !== "host") artifacts.codexStateDir = "";
  return artifacts;
}

export function assertUserSkillOverlaySupported(adapter, userSkills = []) {
  if (userSkills.length > 0 && !adapter?.supports?.userSkillOverlay) {
    throw new Error(`${adapter?.label || adapter?.id || "Selected engine"} cannot isolate per-user skill grants; refusing the run`);
  }
}

const exists = async (file) => {
  try { await access(file); return true; } catch { return false; }
};

async function treeDigest(root) {
  const hash = createHash("sha256");
  const visit = async (dir, relative = "") => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = path.join(relative, entry.name);
      const file = path.join(dir, entry.name);
      hash.update(`${entry.isSymbolicLink() ? "l" : entry.isDirectory() ? "d" : "f"}:${rel}\0`);
      if (entry.isSymbolicLink()) hash.update(await readlink(file));
      else if (entry.isDirectory()) await visit(file, rel);
      // static-check: allow-shared-path — feeds a digest only; no byte read here is ever returned or stored
      else hash.update(await readFile(file));
    }
  };
  await visit(root);
  return hash.digest("hex").slice(0, 24);
}

// Is `dir` a REAL directory (not a symlink to one)? The workspace is agent-writable, and anything
// copied out of it is re-allowed for reading inside the plugin — so a link at the source is a read
// escape, not a convenience. lstat never follows, which is the whole point.
const isRealDir = async (dir) => {
  try {
    return (await lstat(dir)).isDirectory();
  } catch {
    return false;
  }
};

// Custom agent definitions a channel put in its working folder. `--setting-sources ""` (which keeps
// host-user state out of every run) also hides `.claude/agents`, so a plugin directory is the ONLY
// channel that delivers them — same guarded copy the workspace skills get, and the plugin
// namespace (`<plugin>:<agent>`) means a channel agent can never shadow a built-in one.
//
// Symlinks are refused on BOTH sides. A symlinked `.claude/agents` directory made readdir enumerate
// somewhere else entirely (say ~/.ssh), and every `*.md` under it was copied into a plugin the run
// is then allowed to read — a read escape from the daemon's filesystem into the run. Per-entry lstat closes the same hole
// one level down (readdir's dirent can go stale between the listing and the copy).
//
// The lstat checks look at the LAST component only, and `.claude` above it is agent-writable too:
// a `.claude` swapped for a link to another conversation's folder after provisioning made the
// listing and every read land there. So the folder is opened once and contained on its descriptor
// (safe-fs.js openDirWithin, against the work folder), and listed and read only through it.
async function copyWorkspaceAgents(base, pluginDir, workspaceAgentsDir) {
  if (!workspaceAgentsDir || !(await isRealDir(workspaceAgentsDir))) return false;
  const pinned = await openWorkspaceDir(workspaceAgentsDir);
  if (!pinned) return false; // left the work folder, or vanished — deliver the plugin without agents
  try {
    let entries;
    try {
      entries = await readdir(pinned.path, { withFileTypes: true });
    } catch {
      return false; // vanished between the check and the read — deliver the plugin without agents
    }
    const agentsDir = path.join(pluginDir, "agents");
    let copied = false;
    for (const entry of entries) {
      // Agent definitions are `<name>.md` files; ignore anything else so a stray directory or
      // dotfile can't smuggle content into the plugin.
      if (!entry.isFile() || entry.name.startsWith(".") || !entry.name.toLowerCase().endsWith(".md")) continue;
      const source = `${pinned.path}/${entry.name}`;
      let info;
      try {
        info = await lstat(source);
      } catch {
        continue; // vanished — nothing to copy
      }
      if (!info.isFile()) continue; // a symlink swapped in after readdir listed a plain file
      const destination = path.join(agentsDir, entry.name);
      if (await exists(destination)) continue;
      let body;
      try {
        body = await readFileNoFollow(source); // a link swapped in after the lstat above is refused, not read
      } catch {
        continue;
      }
      writeSharedFile(base, destination, body, { mode: 0o644 });
      copied = true;
    }
    return copied;
  } finally {
    await pinned.close();
  }
}

// `workspaceSkillsDir` / `workspaceAgentsDir` are always `<work folder>/.claude/<name>` (the turn's
// grants stage and an SSH session's skills): open it, or `child` below it, contained in that work
// folder — or null.
async function openWorkspaceDir(dir, child = "") {
  const root = path.resolve(dir, "..", "..");
  try {
    return await openDirWithin(root, path.join(path.relative(root, path.resolve(dir)), child));
  } catch {
    return null; // unreadable — nothing is copied from it
  }
}

// `base` is the artifact root the plugin is built under. A container can write there as the
// daemon's own uid, so every directory this function creates is opened as a real directory and
// every file it writes itself goes through shared-files.ts; enableSkills pins its own components.
async function materializePlugin({ base, pluginDir, name, description, skillNames = [], workspaceSkillsDir = "", workspaceAgentsDir = "" }) {
  const skillsDir = path.join(pluginDir, "skills");
  ensureSharedDir(base, path.join(pluginDir, ".claude-plugin"), { mode: 0o755, enforceMode: false });
  ensureSharedDir(base, skillsDir, { mode: 0o755, enforceMode: false });
  // Engine plugins are immutable revision snapshots. A fresh materialization timestamp would
  // change their content hash on every turn and retire an otherwise reusable warm process.
  // Omit only that generated observation field here; ordinary workspace materialization keeps
  // its real timestamp, and all revision facts, skill bytes and grants remain fingerprinted.
  const copied = await enableSkills(skillsDir, skillNames, { recordMaterializationTime: false, generatedProtocolsFromWorkspace: true, containRoot: base });
  // A package is delivered through its own explicit native plugin or per-run catalog. Leaving
  // its wrapper here would let recursive engine discovery activate the unsanitized source tree.
  for (const pkg of grantedPluginPackages(skillNames)) removeSharedPath(base, path.join(skillsDir, pkg.slug));
  // A legacy folder grant can name a parent directory rather than a skill. Do not
  // pass its children to native discovery or let catalog construction abort the run.
  const invalidSkillFolders = [];
  for (const entry of await readdir(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = await lstat(path.join(skillsDir, entry.name, "SKILL.md")).catch((error) => {
      if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
      throw error;
    });
    if (manifest?.isFile()) continue;
    invalidSkillFolders.push(entry.name);
    removeSharedPath(base, path.join(skillsDir, entry.name));
  }
  // Gateway-generated rather than source-library entries. Import fixed names only, never an
  // arbitrary project skill. `cp` retains references/, scripts/, and assets.
  // Same no-follow rule as copyWorkspaceAgents: both the container and the named skill folder must
  // be REAL directories in the workspace, or the copy walks wherever a planted link points.
  const generatedSkills = [];
  const skillsSourceOk = Boolean(workspaceSkillsDir) && (await isRealDir(workspaceSkillsDir));
  for (const skillName of ["gateway-usage", "channel-memory"]) {
    if (!skillsSourceOk) continue;
    const source = path.join(workspaceSkillsDir, skillName);
    const destination = path.join(skillsDir, skillName);
    if (!(await isRealDir(source)) || await exists(destination)) continue;
    // Walked from its contained, opened descriptor: a `.claude` (or `skills`) swapped for a link
    // out of the work folder after the checks above copies nothing.
    const pinned = await openWorkspaceDir(workspaceSkillsDir, skillName);
    if (!pinned) continue;
    try {
      copyTreeIntoShared(base, destination, `${pinned.path}/.`, { dirMode: 0o755 });
    } finally {
      await pinned.close();
    }
    if ((await lstat(path.join(destination, "SKILL.md")).catch(() => null))?.isFile()) generatedSkills.push(skillName);
  }
  const hasAgents = await copyWorkspaceAgents(base, pluginDir, workspaceAgentsDir);
  // The manifest is written LAST so it can declare the directories that actually exist. Claude Code
  // auto-discovers ./skills and ./agents, but naming them keeps an empty-agents plugin from
  // advertising a directory it never created.
  writeSharedFile(
    base,
    path.join(pluginDir, ".claude-plugin", "plugin.json"),
    `${JSON.stringify({ name, version: "1.0.0", description, ...(hasAgents ? { agents: "./agents" } : {}) }, null, 2)}\n`,
    { mode: 0o600 },
  );
  const populated =
    hasAgents || (await readdir(skillsDir, { withFileTypes: true })).some((entry) => entry.isDirectory() || entry.isSymbolicLink());
  return { populated, missing: [...new Set([...copied.missing, ...invalidSkillFolders])], invalidSkillFolders, generatedSkills };
}

// Publish a finished staging plugin under `parentDir` as `<parentDir>/<digest of its tree>` and
// return that path. Content-addressed and immutable: identical content lands on the path that
// already exists (the staging copy is dropped), so a process holding an older digest keeps reading
// exactly what it started with. `base` is the artifact root both sit under (shared-files.ts).
//
// `verify`: an existing digest dir is used only when its tree still hashes to that digest (the
// artifact root is writable from inside the container); one that does not is replaced by the
// staging copy. "" (the staging copy left where it is, for the caller to use instead) only when a
// concurrent turn's copy under that name fails the same check.
export async function publishContentAddressedPlugin(base, stagingDir, parentDir, { verify = false } = {}) {
  const digest = await treeDigest(stagingDir);
  const published = path.join(parentDir, digest);
  ensureSharedDir(base, path.relative(base, parentDir));
  // `verify`: the copy under that name must still be a real directory that hashes to it. A run can
  // write the artifact root, so a copy that does not is removed (no-follow: a link at the name is
  // unlinked, never followed, and nothing inside is descended through a link) and this turn's fresh
  // copy is published in its place.
  const intact = async () => !verify || ((await isRealDir(published)) && (await treeDigest(published).catch(() => "")) === digest);
  if (await exists(published)) {
    if (await intact()) {
      removeSharedPath(base, stagingDir);
      return published;
    }
    console.warn(`[skills] ${path.relative(base, published)} no longer matches its content digest; replacing it with a fresh copy`);
    removeSharedPath(base, published);
  }
  try { renameShared(base, stagingDir, published); } catch (error) {
    if (!["EEXIST", "ENOTEMPTY"].includes(error?.code) || !(await exists(published))) throw error;
    // Another turn published the same digest first: use it only when it is intact.
    if (!(await intact())) return "";
    removeSharedPath(base, stagingDir);
  }
  return published;
}

// The `gateway-shared-skills` plugin a Claude turn receives: the organization and channel skill
// grants plus the gateway-generated protocols and the channel's own agents from the work folder.
// Org/channel + gateway-generated skills are immutable content-addressed plugins under
// `<artifactRoot>/claude-plugins/<digest>`. Their path stays stable while content stays stable, so
// a normal warm process can be reused safely; a grant/body update changes the path and therefore
// the warm fingerprint. Nothing removes a published digest, so a process (a warm turn, an SSH
// session's claude) that holds one never loses it underneath it. `stagingDir` is a scratch path
// under the caller's own temporary root: it is moved into place, or left there to be removed with
// that root when the plugin turned out empty. → { dir ("" when empty), missing,
// invalidSkillFolders, generatedSkills }. Plugin PACKAGES are not delivered here (materializePlugin
// drops their wrappers); a turn adds them itself.
export async function materializeSharedSkillsPlugin({ artifactRoot, stagingDir, sharedSkills = [], workspaceSkillsDir = "", workspaceAgentsDir = "" }) {
  const shared = await materializePlugin({
    base: artifactRoot,
    pluginDir: stagingDir,
    name: "gateway-shared-skills",
    description: "Versioned organization, channel, and gateway skills and agents",
    skillNames: sharedSkills,
    workspaceSkillsDir,
    workspaceAgentsDir,
  });
  const dir = shared.populated ? await publishContentAddressedPlugin(artifactRoot, stagingDir, path.join(artifactRoot, "claude-plugins")) : "";
  return { dir, missing: shared.missing, invalidSkillFolders: shared.invalidSkillFolders, generatedSkills: shared.generatedSkills };
}

// The `gateway-user-grants` plugin: one author's PERSONAL skill grants, built at `pluginDir`
// (never shared with another author). → materializePlugin's { populated, missing,
// invalidSkillFolders, generatedSkills }.
export async function materializeUserGrantsPlugin({ artifactRoot, pluginDir, userSkills = [], workspaceSkillsDir = "" }) {
  return materializePlugin({
    base: artifactRoot,
    pluginDir,
    name: "gateway-user-grants",
    description: "Private skill grants for one gateway run",
    skillNames: userSkills,
    workspaceSkillsDir,
  });
}

export async function createRunGrantArtifacts({
  slug,
  meta = {},
  userSkills = [],
  // The author's user-only skills are all department skills anyone admitted here could read in
  // the catalog anyway (skill-grant-lists.ts stableUserSkillPlugin): publish them content-addressed
  // so the Claude warm pool can keep this author's process between turns.
  stableUserSkills = false,
  sharedSkills = [],
  workspaceSkillsDir = "",
  workspaceAgentsDir = "",
  needsClaudeSettings = false,
  allowBypass = false,
  // A home-guarded run (run-stages/escalation.ts homeGuardRequired): read-only tools, and no plugin command servers.
  homeGuard = false,
  // This run's custom MCP connections, `[{ name, url }]` (src/gateway/custom-mcps.js).
  customMcpServers = [],
  target = null,
} = {}) {
  // WHERE this run's engine-facing files go: under the channel's artifact dir, which the container
  // backend bind-mounts at the IDENTICAL absolute path, so the settings copy, the MCP config file
  // and the plugin dirs resolve to the same string on both sides. Same 0700/0600 modes, same
  // content-addressed layout, same cleanup. Fail loudly rather than quietly writing under the
  // gateway root: a containerized engine cannot open a path there, so falling back would produce
  // a run whose settings and MCP config silently do not exist on the side that has to read them.
  const host = target?.backend === "host";
  if (!host && !target?.artifactDir) {
    throw new Error("a runtime target must carry an artifactDir — a containerized engine has nowhere else to read this run's files from");
  }
  const containerHomes = engineHomesFor(target);
  const artifactRoot = host ? (target.artifactDir || channelArtifactDir(slug, meta?.platform)) : target.artifactDir;
  // A container can write its artifact dir, as the daemon's own uid. The fixed names below it —
  // `runs`, `claude-plugins`, `claude-settings` — are therefore opened as REAL directories
  // (shared-files.ts): a link planted on one would otherwise send this run's files, or the
  // lockdown settings, to wherever it points.
  const made = makeSharedTempDir(artifactRoot, "runs", "grants-");
  made.dir.close();
  const root = path.join(artifactRoot, "runs", made.name);
  try {
    // Container engines use the channel HOME volume, which the daemon only names. A direct host
    // target uses the daemon account's native engine homes (engineHomesFor).
    const { claudeHome, claudeConfigDir, claudeStateDir, codexUserHome, codexHome, codexStateDir } = containerHomes;
    // Codex keeps its persistent HOME/auth/session roots. Personal grants use an explicit
    // per-turn catalog pointing at the same ephemeral skill files Claude receives as a plugin;
    // they are usable instructions, not native slash-command registrations.
    const codexSkillsDir = "";
    const personalSkillCatalog = [];
    // The personal grants' skill folders, for a harness that loads skills from its own HOME rather
    // than a plugin dir (gateway/agy-run-home.ts copies them into the run's private home).
    let personalSkillsDir = "";
    const claudePluginDirs = [];
    const pluginRuntime = {};
    const sharedPackages = grantedPluginPackages(sharedSkills);
    const sharedPackageNames = new Set(sharedPackages.map((pkg) => pkg.slug));
    const personalPackages = grantedPluginPackages(userSkills).filter((pkg) => !sharedPackageNames.has(pkg.slug));
    for (const engine of ENGINE_IDS) {
      const output = { dirs: [], skills: [], servers: [] };
      pluginRuntime[engine] = output;
      try {
        const pluginNames = new Set();
        for (const [packages, personal] of [[sharedPackages, false], [personalPackages, true]]) {
          for (const pkg of packages) {
            const pluginName = pkg.descriptor.name.toLowerCase();
            if (pluginNames.has(pluginName)) throw new Error(`Plugin ${pkg.slug}: two granted packages use the same plugin name`);
            pluginNames.add(pluginName);
            const compiled = compilePluginPackage(pkg, {
              capabilities: requireAdapter(engine).pluginCapabilities,
              allowBypass,
              writable: !homeGuard && Boolean(meta.allowBash || meta.autoMode || meta.adminMode || allowBypass),
            });
            const files = normalizeSkillFiles([
              { path: "SKILL.md", content: `---\nname: package-runtime\ndescription: Approved package runtime files\n---\n` },
              ...compiled.files.map((f) => ({ ...f, path: `package/${f.path}` })),
            ]);
            const digest = hashSkillFiles(files);
            const parent = path.join(personal ? root : artifactRoot, "plugin-packages", engine);
            const handle = await openWorkspaceDirectory(parent, { create: true });
            await handle.close();
            const name = `${pkg.slug}-${digest.slice(0, 24)}`;
            const revision = { ...pkg.revision, contentHash: digest };
            const materialized = await materializeSkill(parent, name, {
              lookup: () => ({ slug: name }), bundleFor: () => ({ revision, files }), recordMaterializationTime: false,
            });
            if (materialized.state === "project") throw new Error(`Plugin ${pkg.slug}: runtime package path has untrusted files; refusing to load it`);
            const packageRoot = path.join(parent, name, "package");
            if (compiled.native) output.dirs.push(packageRoot);
            output.skills.push(...pluginSkillCatalog(compiled, packageRoot));
            output.servers.push(...relocatePluginServers(compiled.servers, packageRoot));
          }
        }
      } catch (error) {
        pluginRuntime[engine] = { dirs: [], skills: [], servers: [], error: String(error.message || error) };
      }
    }
    let missingSkills = [];
    const invalidSkillFolders = new Set();
    const generatedSkills = new Set();
    // The two content-addressed roots a warm process keeps reading between turns live under the
    // artifact dir, mounted at the same absolute path inside the container so the digest path the
    // engine was given resolves there.
    const stableArtifactRoot = artifactRoot;

    // Org/channel + gateway-generated skills: one immutable content-addressed plugin
    // (materializeSharedSkillsPlugin).
    if (sharedSkills.length > 0 || workspaceSkillsDir || workspaceAgentsDir) {
      const shared = await materializeSharedSkillsPlugin({
        artifactRoot,
        stagingDir: path.join(root, "shared-plugin-staging"),
        sharedSkills,
        workspaceSkillsDir,
        workspaceAgentsDir,
      });
      missingSkills = [...new Set([...missingSkills, ...shared.missing])];
      for (const name of shared.invalidSkillFolders) invalidSkillFolders.add(name);
      for (const name of shared.generatedSkills) generatedSkills.add(name);
      if (shared.dir) claudePluginDirs.push(shared.dir);
    }

    // User grants differ by author, so they remain per-run and make only those Claude turns cold.
    // They are deleted after the process exits. The one exception is `stableUserSkills` (see the
    // parameter): such a plugin holds nothing another author here could not read, so it is
    // published under `<artifactRoot>/department-plugins/<digest>` like the shared plugin and the
    // turn stays eligible for the warm pool. A published copy that no longer hashes to its name
    // (edited from inside the container) is not used: the turn falls back to the per-run copy.
    claudePluginDirs.push(...(pluginRuntime.claude?.dirs || []));
    let claudePluginEphemeral = personalPackages.length > 0;
    if (userSkills.length > 0) {
      const pluginDir = path.join(root, "user-grants-plugin");
      const personal = await materializeUserGrantsPlugin({ artifactRoot, pluginDir, userSkills, workspaceSkillsDir });
      // An unavailable grant or dependency is a profile warning, not a reason to strand every
      // request by this author. Keep the available instructions isolated and report omissions to
      // the orchestrator, just as for shared skills. Ownership/confinement checks still throw.
      missingSkills = [...new Set([...missingSkills, ...personal.missing])];
      for (const name of personal.invalidSkillFolders) invalidSkillFolders.add(name);
      if (personal.populated) {
        const stable = stableUserSkills && personalPackages.length === 0
          ? await publishContentAddressedPlugin(artifactRoot, pluginDir, path.join(artifactRoot, "department-plugins"), { verify: true })
          : "";
        const userPluginDir = stable || pluginDir;
        claudePluginDirs.push(userPluginDir);
        if (!stable) claudePluginEphemeral = true;
        const personalDir = path.join(userPluginDir, "skills");
        personalSkillsDir = personalDir;
        for (const entry of (await readdir(personalDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
          if (!entry.isDirectory()) continue;
          if (["gateway-usage", "channel-memory"].includes(entry.name)) continue;
          const file = path.join(personalDir, entry.name, "SKILL.md");
          const manifest = readSharedFile(artifactRoot, file, { maxBytes: 1024 * 1024 });
          if (!manifest) continue; // swapped for a link since it was written
          const metadata = skillMetadata(parseFrontmatter(manifest.toString("utf8")).data);
          personalSkillCatalog.push({ name: metadata.name || entry.name, description: metadata.description || `Personal skill ${entry.name}`, path: file });
        }
      }
    }

    // Generated protocols satisfy dependencies from either grant tier. Only clear omissions
    // after their manifests were actually copied into the shared plugin for this run.
    missingSkills = missingSkills.filter((name) => !generatedSkills.has(name));

    let settingsFile = "";
    if (needsClaudeSettings || sharedPackages.length || personalPackages.length) {
      const settings = await buildSettings({ ...meta, _slug: slug }, { allowBypass, homeGuard, target });
      for (const server of pluginRuntime.claude?.servers || []) {
        settings.allowedMcpServers.push({ serverName: server.name });
        settings.permissions.allow.push(`mcp__${server.name}`);
      }
      admitCustomMcpsInSettings(settings, customMcpServers);
      const content = `${JSON.stringify(settings, null, 2)}\n`;
      const digest = createHash("sha256").update(content).digest("hex").slice(0, 24);
      const settingsRoot = path.join(stableArtifactRoot, "claude-settings");
      settingsFile = path.join(settingsRoot, `${digest}.json`);
      // Publish only a complete JSON file: an exclusive temporary file renamed over the name, so
      // Claude can never observe a truncate/write window, and concurrent first runs of the same
      // digest replace it with identical content. The name is content-addressed but the file sits
      // where the container can write, so "it exists" proves nothing about what it says: it is
      // kept only when it still reads back (never through a link) as exactly this content, and
      // rewritten otherwise — a copy edited between runs does not become the next run's policy.
      if (readSharedFile(stableArtifactRoot, settingsFile, { maxBytes: content.length * 4 + 1024 })?.toString("utf8") !== content) {
        writeSharedFile(stableArtifactRoot, settingsFile, content, { mode: 0o600 });
      }
    }

    return {
      settingsFile,
      claudePluginDirs,
      claudePluginEphemeral,
      pluginRuntime,
      claudeHome,
      claudeConfigDir,
      claudeStateDir,
      codexUserHome,
      codexHome,
      codexStateDir,
      codexSkillSupportDir: codexSkillsDir,
      personalSkillCatalog,
      personalSkillsDir,
      missingSkills,
      invalidSkillFolders: [...invalidSkillFolders],
      // Every engine-facing path this run produced sits under one root (the mkdtemp above for the
      // per-run pieces; the content-addressed stable roots survive on purpose, as they always did).
      artifactRoot,
      cleanup: async () => removeSharedPath(artifactRoot, root),
    };
  } catch (error) {
    try { removeSharedPath(artifactRoot, root); } catch { /* the original failure is the one to report */ }
    throw error;
  }
}
