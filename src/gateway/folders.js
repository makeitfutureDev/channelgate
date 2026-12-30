// Channel folder provisioning. For each conversation we create a gated folder and write a
// `.claude/settings.json` straight from the `channelgate` skill template: the tool permissions
// its mode grants, persistent memory off, and a permission allowlist limited to the channel's
// granted MCP namespaces (+ Composio, per author). The file is POLICY — confinement is the channel
// container the folder is mounted into. Skills the channel is granted are copied into the folder. Everything here is idempotent — safe to re-run on
// every message so config changes in the admin UI take effect on the next turn.
import { mkdir, access, readdir, realpath, readlink, rename, symlink, lstat, rm } from "node:fs/promises";
import { statSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { channelFolder, channelSettingsFile, channelAdminSettingsFile, cleanWorkspaceFolder, workspaceFolder, gatewayRoot } from "../config/paths.js";
import { allowedFsRoots, resolveWithinRoots } from "../web/security.js";
import { forbiddenWorkDirReason, workDirBoundary } from "./workdir-boundary.js";
import { extraFolderDirectories } from "./extra-folders.js";
import { assertChannelMembership } from "./channel-membership.js";


// The directory Claude actually runs in for a channel: a custom meta.workDir when set to a
// valid absolute, existing path; otherwise the visible default workspace folder
// (~/ChannelGate/<platform>/<slug>). The lockdown settings file always lives in the hidden
// per-channel metadata folder and is passed to Claude via --settings, so a custom (real-project)
// folder is never clobbered, and config/secrets stay out of the visible workspace.
export function effectiveWorkDir(slug, meta = {}) {
  return resolveWorkDir(slug, meta, null);
}

// effectiveWorkDir for MANY conversations of ONE store snapshot (a channel listing, a metadata
// write and the projection of every row it compares against). A custom folder costs a settings
// read plus some twenty realpaths to decide, and each projection asks about every conversation:
// 177 conversations with 60 custom folders spent 3,300 realpaths and 700 settings reads on ONE
// metadata patch, and the Slack membership sweep patches every channel on every reconnect — long
// enough on the event loop to miss Slack's ping, reconnect and start over. The resolver reads the
// allowlisted roots and the daemon-owned trees once and decides each distinct question once.
// The memo key is every field resolveWorkDir reads, so replacement metadata (a save's `next`) is
// decided on its own. Never keep one beyond the snapshot it was made for: settings and
// directories change, and the next listing or write must observe that.
export function createWorkDirResolver() {
  const decided = new Map();
  const observed = {};
  return (slug, meta = {}) => {
    const key = JSON.stringify([slug, Boolean(meta.cleanMode), meta.workDir || "", meta.platform || "",
      meta.workspaceOwnerSlug || "", meta.codeChannel?.originSlug || "", meta.workspaceLink?.platform || "", meta.workspaceOrigin || null]);
    if (!decided.has(key)) decided.set(key, resolveWorkDir(slug, meta, observed));
    return decided.get(key);
  };
}

function resolveWorkDir(slug, meta, observed) {
  // Clean mode runs in the bare gateway folder — a custom (real-project) work dir is ignored so its
  // own AGENTS.md/CLAUDE.md (project context, often large) isn't loaded. This is what makes "load
  // clean" reach the model's base prompt; the small gateway-generated instructions still apply.
  // Use a dedicated bare workspace under the gateway runtime instead of a child of the normal
  // project. Codex walks repository ancestors for `.agents/skills`; nesting `.gateway-clean`
  // beneath a git worktree therefore re-imported the very project skills clean mode excludes.
  // A clean turn can overlap a regular turn, so mutating the shared `.claude/skills` tree here
  // would either leak grants into clean mode or revoke them underneath the regular author.
  if (meta.cleanMode) return cleanWorkspaceFolder(slug, meta.platform);
  const w = (meta.workDir || "").trim();
  // A code channel works in its ORIGIN channel's folder (gateway/code-channels.js projects it as
  // workDir). The origin's gateway-owned default folder is allowed on its own terms — it is where
  // that channel runs — even when the allowlisted root is narrower than the workspace root; a
  // custom origin folder still passes the containment check below like any other workDir.
  const origins = [
    { slug: meta.workspaceOwnerSlug || meta.codeChannel?.originSlug, platform: meta.workspaceLink?.platform || meta.platform },
    meta.workspaceOrigin,
  ];
  if (w && origins.some((origin) => origin?.slug && w === workspaceFolder(origin.slug, origin.platform))) {
    try {
      if (statSync(w).isDirectory()) return w;
    } catch {
      /* fall through */
    }
  }
  if (w && path.isAbsolute(w)) {
    // Read-time containment: the write entry points (admin UI, MCP tool) already validate, but a
    // workDir stored BEFORE the allowlist existed (or before an admin tightened the root) would
    // otherwise be honored as run cwd + mounted work folder forever. Re-check here — one chokepoint
    // covers runs, background jobs, lockdown generation, and the memory routes.
    const real = resolveWithinRoots(w, observed ? (observed.fsRoots ||= allowedFsRoots()) : allowedFsRoots());
    if (real) {
      // The daemon-owned trees (home, gateway root, ~/.ssh, …) are refused even inside the root
      // (src/gateway/workdir-boundary.js). Only the static roots are checked on this hot path; the
      // runtime resolver re-checks against other channels' folders and fails the run closed.
      const forbidden = forbiddenWorkDirReason(real, { slug, channels: [], boundary: observed ? (observed.boundary ||= workDirBoundary()) : undefined });
      if (forbidden) {
        warnWorkDirOnce(slug, w, `[workdir] stored workDir ${w} is ${forbidden} — using the default folder for ${slug}`);
      } else {
        try {
          if (statSync(real).isDirectory()) return real;
        } catch {
          /* vanished since resolve — fall back */
        }
      }
    } else {
      warnWorkDirOnce(slug, w, `[workdir] stored workDir ${w} escapes the allowed root — using the default folder for ${slug}`);
    }
  }
  return workspaceFolder(slug, meta.platform);
}

// effectiveWorkDir is on the hottest path there is (every channel listing resolves every channel
// through it), so a stale stored workDir is reported once per channel and value, not once per
// lookup — three such channels in a 140-channel deployment logged ~320 lines a second.
const warnedWorkDirs = new Set();
function warnWorkDirOnce(slug, workDir, message) {
  const key = `${slug}\0${workDir}\0${message}`;
  if (warnedWorkDirs.has(key)) return;
  if (warnedWorkDirs.size >= 10_000) warnedWorkDirs.clear();
  warnedWorkDirs.add(key);
  console.warn(message);
}
import { allowMatchesFor, gatewayToolRefs, namespacesFor } from "./mcp-catalog.js";
import { applyGatewayGuide, removeGatewayGuide } from "./guide.js";
import { DEFAULT_PLATFORM, PLATFORM_IDS, platformOr } from "../platforms/registry.js";
import { MODE_NOTES, autoNote, channelMode, networkState } from "./modes.js";
import { NETWORK_ADVISORY_NOTE, networkEnforcedFor } from "../engines/network-policy.js";
import { getAgentsFile, getAgentsInstructions, getComposioMode, getOrgAccessGrants } from "../config/settings.js";
import { memoryEnabled, MEM_FILE, applyChannelMemory } from "./channel-memory.js";
import { isLibraryStub, splitFavorites, ensureCodexSkillsLink, pruneLegacyLibraryStubs } from "./library-skills.js";
import { MANAGED_SKILL_MARKER, materializeSkill, pruneManagedSkills } from "./skills/materialize.js";
import { displaceHomeSkills, displacedSkillsOf, settleDisplacedSkills } from "./skills/displaced.ts";
import { getSkill as getCatalogSkill, listSkills as listCatalogSkills } from "./skills/catalog.js";
import { withDependencies } from "./skills/resolve.js";
import { channelSkillGrants } from "./skills/templates.js";
import { archiveWorkspaceEntry, directoryPath, openWorkspaceDirectory } from "./skills/workspace-backup.js";
import { respellDescriptors } from "./descriptor-paths.ts";
import { resolveUntrustedRepository, untrustedGit } from "./safe-git.ts";
import { readSkillDirectory } from "./skills/import-folder.js";
import { normalizeSkillFiles, hashSkillFiles } from "./skills/files.js";
import { acquireKeyedLock } from "../util/keyed-lock.js";
import { sanitizeSkillGrantNames, sharedSkillGrants } from "./access-grants.js";
import { readNoFollow, readNoFollowWithin, writeNoFollow, copyTreeContained, mkdirWithin, openDirWithin, removeWithin, writeNoFollowWithin } from "./safe-fs.js";
// Capability reads only — never the registry or the resolver (resolve.js imports THIS module for
// effectiveWorkDir, so the dependency has to stay one-way). contract.js imports nothing but
// node:crypto, which is what makes that safe.
import { IMAGE_HELPERS } from "../runtimes/container/image-paths.js";
import { toolPosture } from "./tool-posture.ts";
import { channelSeed, refreshUntouchedSeed } from "./channel-seed.ts";

// Legacy markers — the old standalone memory block in CLAUDE.md; only stripped on migration now.
// The memory system lives OUTSIDE the instruction file: a `channel-memory` skill (protocol) + the
// `update_channel_memory` gateway MCP tool (write path) + the MEMORY.md index / memory/ topic files
// — see channel-memory.js.
const MEM_START = "<!-- GATEWAY-MEMORY:START -->";
const MEM_END = "<!-- GATEWAY-MEMORY:END -->";

// The ONLY symlink shape the gateway ever created at an instruction-file path: a relative link to
// its sibling. Migration and update_channel_instructions accept a link solely when readlink()
// returns exactly this — anything else was planted by the agent and is never traversed.
const LEGACY_MIRROR_TARGET = "AGENTS.md";

// Strip a delimited managed block (between start/end markers) from content, returning the rest.
function stripBlock(content, start, end) {
  const i = content.indexOf(start);
  if (i === -1) return content;
  const j = content.indexOf(end, i);
  const e = j === -1 ? content.length : j + end.length;
  return (content.slice(0, i) + content.slice(e)).replace(/\n{3,}/g, "\n\n");
}

// ── Gateway-managed instructions block ────────────────────────────────────────
// The per-channel CLAUDE.md is the channel's OWN instructions (user/agent-owned, persistent,
// never overwritten). The gateway contributes exactly one delimited block at the TOP of the
// file — this conversation's switches, the hard rules, and the admin's global instructions
// (Settings → Behavior) — refreshed in place only when its content changes. (How to operate inside
// the chat surface — formatting, mentions, the gateway tools — lives in the always-injected
// `gateway-usage` skill, not here; see guide.js. Only the handful of rules a run must never get
// wrong is duplicated here, because a skill body is read only if the model opens it.) Both engines
// read the same file (AGENTS.md is a symlink), so this one mechanism covers Claude and Codex,
// survives /clear (a new session re-reads the file), and never touches anything below the marker.
const GW_START = "<!-- GATEWAY-INSTRUCTIONS:START -->";
const GW_END = "<!-- GATEWAY-INSTRUCTIONS:END -->";
const GW_NOTE = `> ⚙️ Gateway-managed block: do NOT edit between these markers; the gateway rewrites it. Below the
> end marker: this channel's own standing instructions, never overwritten. To add one when
> asked for a channel-wide rule, use \`update_channel_instructions\`.`;

// The conversation's OWN switches, stated to the engine. Nothing used to: a run could read the
// operating manual, its channel instructions and its session config and still find no statement of
// whether this channel was meant to use the network — so it guessed, and guessed differently each
// turn. Both switches are named in both directions.
//
// The network line says what the switch IS for this conversation (engines/network-policy.js): with
// the egress proxy as the container's network it is enforced — "off" reaches only the engine
// endpoints — and where the proxy is not the network (legacy bridge mode, raw sockets) it is an
// instruction to obey, not a wall. A model told "you have no network" would call the switch broken
// the first time curl succeeded; a model told the truth respects it.
export function channelSwitchesNote(meta = {}) {
  const mode = channelMode(meta);
  const network = networkState(meta);
  const enforced = networkEnforcedFor({ meta });
  const networkLine =
    network === "on"
      ? `**on** — this conversation is meant to use the internet. There is no per-domain allow-list${enforced ? "; requests go through the gateway's egress proxy, which refuses private, loopback and cloud-metadata addresses" : ""}.`
      : `**off** — this conversation is NOT meant to use the internet: don't fetch, install, push or call out; say the switch is off instead. ${enforced ? "The gateway's egress proxy enforces this: only the engine endpoints and this conversation's selected connectors are reachable, and any other request is refused." : `The switch is ${NETWORK_ADVISORY_NOTE}, so a request may still succeed — that is not permission.`}`.trim();
  return [
    "**This conversation's switches** (from next message; every setting, who may change it: `list_settings`):",
    `- Mode: **${mode}** — ${MODE_NOTES[mode]}.`,
    `- Auto: **${meta.autoMode ? "on" : "off"}** — ${autoNote(meta.autoMode)}.`,
    `- Clean: **${meta.cleanMode ? "on" : "off"}** — ${meta.cleanMode ? "bare model without skills or connectors" : "configured skills and connectors are available"}.`,
    `- Skill model swap: **${meta.skillRuntimeSwap ? "on" : "off"}**${meta.skillRuntimeSwap ? " — a skill's preferred model takes over when `use_skill` says so" : ""}.`,
    `- Network: ${networkLine}`,
  ].join("\n");
}

// The few rules a run must never get wrong, stated where EVERY run actually reads them.
//
// They are also in the `gateway-usage` skill, at length and with the reasoning — but a skill body
// is only read when the model decides to open it, and the retest wave (2026-09-06) showed one
// harness never did: across the failing transcripts the string `gateway-usage` appeared only in the
// skills catalog listing, and none of the new rule text appeared at all, while the other engine —
// reading the identical text through the AGENTS.md symlink — followed it. The cost of that miss is
// not a style slip: a personal calendar read into a public channel, a stray authorization request
// created by an "inventory" call, a follow-up promised on a background process that dies with the
// turn. So the irreducible core lives HERE, in the managed block that is appended to the system
// prompt of every run in every mode. Keep it SHORT (it is prompt weight on every turn, and a long
// block is skimmed like the skill was): the rule and the consequence, never the how-to — the tool
// shapes, parameters and examples stay in the skill's references.
//
// Written engine-neutrally ("your harness's own backgrounding"), because the same file reaches
// every engine, and gated on nothing: a channel without Composio simply has no tool the first three
// rules can apply to, which the closing line says out loud.
//
// The "my X" rule (CO-02, 2026-09-06) is the same failure one rung further down. A non-admin
// requester with NO personal Composio token asked for THEIR OWN mailbox; the run had only
// `composio-agent`, silently used it, and reported a third employee's address and subject lines as
// the requester's. Substitution is worse than ambiguity: the request was not ambiguous at all, and
// the shared identity may expose a different person's account. One engine refused; the other
// substituted, because the rule against it lived only in the skill body.
//
// It is stated as a rule and not enforced structurally on purpose, and it is written to be
// checkable by the model against its OWN tool list — this file is the channel's shared CLAUDE.md
// (Claude reads it via --append-system-prompt-file, Codex through the AGENTS.md symlink), so it can
// never name WHICH identities a given run received: `composio-user` is per-AUTHOR, and two people
// messaging the same channel concurrently would race a per-author sentence through one shared file.
//
// That per-run fact rides the PROMPT instead. Unrestricted reads can use either identity, while
// mutations and explicitly scoped reads preserve the intended account. `run.js` names the
// identities this turn actually received, next to the fresh-session memory catalog and the
// caller's provenance note — per run, per author, so there is no shared file to race. Its text and
// the predicate behind it live in src/gateway/mcp.js, beside the code that names those servers.
// The prune rule (OPS-DISK-01, 2026-09-25) is the same miss again. The routing row and
// administration.md already forbade suggesting a blanket prune after 0.5.3's L3 failure — but that
// text lives in the skill, and a Claude run asked "what can we clean up?" never opened it, measured
// the disk with its own tools and recommended `podman image prune -a` and `podman system prune`,
// while the Codex run, which read administration.md, warned against exactly those. On this host
// those commands can delete channel HOME volumes (sessions, CLI logins, memory) or the runtime image
// every channel needs, so the one-line core belongs here.
const HARD_RULES_SKILL_POINTER = "; details are in the\n`gateway-usage` skill:";
const HARD_RULES = `**Hard rules (not optional)** — they apply wherever the named tools exist; details are in the
\`gateway-usage\` skill:
- Use \`ask_questions\` for clarification.
- Tag people by writing \`@Name\`, never a raw \`<@U…>\` id.
- **Classify every ongoing request before saving.** Narrowest scope: facts → memory;
  reusable procedures → the relevant skill; one automation → its existing schedule instructions;
  a setting (work folder, agent profile) → \`change_setting\`, not \`cd\`;
  channel-wide behavior → channel instructions. A thread is a session, so "throughout this
  channel" is ongoing even as an order, unmet in-turn. Say saved/pending.
  Never use memory or channel instructions as a fallback.
- **Two Composio identities.** \`composio-user\` = the REQUESTER's own accounts; \`composio-agent\` = the
  shared agent's own (\`_\` may replace \`-\`). Reads and searches may use either or
  both identities without asking which account unless the user restricts the account or scope.
  Writes require the intended identity and connected account: reuse prior choices, else ask
  "which account?" before mutating. Reads do not select writers.
- **Identity is routing, not ownership.** Logical identities do not prove who owns
  an account; "my"/"your" pick them even if one person owns both. The agent identity is
  not necessarily shared across channels. Verify owners via that identity's metadata, not
  business data. Matching owners never authorize switching identities, nor block the
  one asked for: use it, say so.
- **"My X" is the requester's X** (also their own name): served ONLY by \`composio-user\`.
  If that identity/app is absent, say so and stop — do not read
  \`composio-agent\` to answer it: substitution may expose someone else's data.
  "Your X" / "the agent's X" never
  touches \`composio-user\`.
- **An inventory is not a connection.** Ask what is connected with that identity's
  \`COMPOSIO_SEARCH_TOOLS\` (read \`toolkit_connection_statuses[]\`). \`COMPOSIO_MANAGE_CONNECTIONS\` —
  any action, \`list\` included — INITIATES connections and raises authorization requests; use it only
  for a toolkit already known connected, or when the user explicitly asked to connect one.
- **Only the gateway can report back after this turn.** Harness background shell/subagents,
  \`nohup\`/\`setsid\`, and sleep loops die with this turn: never promise "I'll report back" from them.
  Use \`run_in_background\` (shell; auto/admin), \`run_agent_in_background\` or \`schedules\`;
  If absent, say so. When asked to start a background agent, call the gateway's \`run_agent_in_background\`.
  For a nested background agent, instruct the outer agent to call that same gateway tool.
  Agent/Task: in-turn.
  Unasked, "check every <1h, K times" is a loop (\`ScheduleWakeup\`; else say so, only offer
  \`schedules\` \`create\`): never one-time schedule chains, in-turn polls, \`Monitor\`.
- **Never run or recommend \`podman system prune\`/\`reset\`, \`podman image prune -a\`, \`podman volume prune\`
  or \`docker system prune\`**: they can delete channel homes or the runtime image. Cleanup:
  \`npm run runtime:storage\` (\`-- --apply\` only if an admin asks).`;

// Compose the managed block for a channel: the do-not-edit note, this conversation's switches, the
// hard rules, and (outside clean mode) the admin's global instructions. Deliberately nothing about
// memory or chat formatting here — the memory system ships as the `channel-memory` skill (+
// update_channel_memory tool) and the operating manual as the `gateway-usage` skill, so CLAUDE.md
// stays free of that plumbing. Exceptions earn their place: the switches, which are
// per-conversation FACTS the shared guide has nowhere to put, and the hard rules, which have to
// hold even for a run that never opens the guide. The hard rules ride clean mode too — a lean
// channel can still hold Composio identities and can still promise a follow-up it cannot keep.
export function gatewayInstructionsBlock(meta = {}) {
  const g = meta.cleanMode ? "" : getAgentsInstructions().trim();
  // A clean turn offers no skill, so its copy of the rules does not point at one.
  const hardRules = meta.cleanMode ? HARD_RULES.replace(HARD_RULES_SKILL_POINTER, ":") : HARD_RULES;
  const parts = [GW_NOTE, channelSwitchesNote(meta), hardRules];
  if (g) parts.push(g);
  return `${GW_START}\n${parts.join("\n\n")}\n${GW_END}`;
}

// Split a file into { rest } with the gateway block removed. Self-repairing: with both markers
// present the whole span is dropped; with exactly one marker (user deleted the other) only the
// orphaned marker LINE is dropped — stale block text then shows up as channel content (visible
// and recoverable) instead of us guessing at a boundary and eating user content.
export function splitGatewayBlock(content) {
  const i = content.indexOf(GW_START);
  const j = content.indexOf(GW_END);
  if (i !== -1 && j !== -1 && j > i) {
    const rest = content.slice(0, i) + content.slice(j + GW_END.length);
    return { found: true, rest: rest.replace(/\n{3,}/g, "\n\n") };
  }
  if (i === -1 && j === -1) return { found: false, rest: content };
  const rest = content
    .split("\n")
    .filter((l) => l.trim() !== GW_START && l.trim() !== GW_END)
    .join("\n");
  return { found: false, rest };
}

// The channel section's seed stub and its rename refresh live in channel-seed.ts.
export { channelSeed, refreshUntouchedSeed };

// Detect any existing entry (file or symlink) at a path.
async function pathKind(p) {
  try {
    return (await lstat(p)).isSymbolicLink() ? "link" : "file";
  } catch {
    return null;
  }
}

// LEGACY: the Slack formatting guidance used to be appended to every instruction file. It now
// lives in the always-injected `gateway-usage` skill (guide.js). This constant is retained ONLY so
// the migration below (legacyChannelContent) can strip the old inline copy out of pre-existing
// CLAUDE.md files — it is no longer injected anywhere.
const SLACK_FORMAT_GUIDE = `## Slack replies — keep them SHORT
You're replying inside Slack, not a terminal or a doc:
- Lead with the outcome + the few key results, in a handful of lines. LONG messages get hidden
  behind a "Show more" fold that's annoying to expand — so don't paste long logs, full file
  dumps, or step-by-step narration. Offer details only if asked.
- The gateway already shows your progress (a status indicator), so don't post "now I'll do X"
  play-by-play updates — just send the final answer, concisely.
- Slack does NOT support Markdown tables, \`#\` headings, or HTML. Use \`*bold*\` (single asterisks,
  not \`**\`), \`_italics_\`, \`\\\`code\\\`\`, fenced code blocks, and "• " bullets. No \`#\` headings —
  use a short \`*bold label*\` instead. If a table is unavoidable, keep it small in a code block.
- Prefer a compact native Slack shape: one bold outcome line, then 2-4 short bullets only when they
  add scan value. Bold the label, not the whole sentence (for example: \`*Fixed:* restart now stops
  old Codex processes\`).
- To @-mention someone, write their plain name after an "@" (e.g. @Alex or @Alex Doe) —
  the gateway rewrites it into a real Slack ping. NEVER write a raw \`<@U…>\` id: it gets escaped and
  renders as literal text, pinging no one. Only workspace members resolve; if a name doesn't ping,
  it isn't in the directory.`;

function instructionsBody(meta) {
  // Create-once content for CUSTOM (real-project) folders only — no managed markers, never
  // refreshed (we don't manage blocks inside a file that may be committed to the project's repo).
  // Slack operating guidance is NOT baked in here anymore — it rides in the `gateway-usage` skill.
  const perChannel = typeof meta.instructions === "string" ? meta.instructions.trim() : "";
  const g = perChannel || getAgentsInstructions().trim();
  const base = g || `# ${meta.name || meta._slug || "Channel"}\n\n${stubLine(meta)}`;
  return `${base.replace(/\s+$/, "")}\n`;
}

// The stub's one line names the conversation's OWN chat system (an unknown or missing platform is
// Slack's, as everywhere) and what kind of conversation it is.
function stubLine(meta) {
  const kind = meta.isDM === true || meta.type === "im" ? "direct message" : "conversation";
  return `You are a helpful assistant operating in this ${platformOr(meta.platform).label} ${kind}.`;
}

// Both generated stubs: the old one every chat system got ("this Slack channel") and the current
// one (stubLine). Either, alone under its heading, is gateway boilerplate rather than channel content.
// Only what stubLine can write matches: the adapters' own labels, never free text a person wrote.
let generatedStub = null;
function isGeneratedStub(text) {
  if (!generatedStub) {
    const labels = PLATFORM_IDS.map((id) => platformOr(id).label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    generatedStub = new RegExp(`^# .+\\n+You are a helpful assistant operating in this (?:Slack channel|(?:${labels.join("|")}) (?:conversation|direct message))\\.$`);
  }
  return generatedStub.test(text);
}

// Reduce a legacy generated CLAUDE.md to just the channel-owned remainder. Old files were fully
// regenerated every turn as (meta.instructions || global || stub) + Slack guide + memory block, so
// we strip each known generated segment; whatever survives is genuine channel content.
function legacyChannelContent(content, meta) {
  let rest = splitGatewayBlock(content).rest;
  rest = stripBlock(rest, MEM_START, MEM_END);
  rest = splitFavorites(rest).base;
  rest = rest.split(SLACK_FORMAT_GUIDE).join("");
  const t = rest.trim();
  if (!t) return "";
  if (t === getAgentsInstructions().trim()) return ""; // was the baked-in global default
  if (isGeneratedStub(t)) return ""; // the old or the current stub
  return t;
}

// ── Project folders: the gateway-assembled CLAUDE.md ───────────────────────────────────────────
// A custom work folder that is a git repository keeps its project guide in a TRACKED AGENTS.md.
// The channel's own standing rules must never be written into that file: they would sit there as
// an uncommitted tail, travel with `git commit -a`, and a whole-file replace once overwrote the
// entire guide with two bullets. So when the repository does not track CLAUDE.md, the gateway owns
// CLAUDE.md as an UNTRACKED, git-excluded file:
//   [project block: a copy of AGENTS.md + AGENTS.local.md, refreshed when they change]
//   [the channel's OWN instructions]                       ← update_channel_instructions edits only this
// and links AGENTS.override.md to it, which Codex reads INSTEAD of AGENTS.md — so both engines get
// the guide, the private deployment rules and the channel's rules, and the tracked AGENTS.md is
// never touched. A repository that tracks its own CLAUDE.md keeps the legacy behavior.
const PROJECT_START = "<!-- PROJECT-INSTRUCTIONS:START -->";
const PROJECT_END = "<!-- PROJECT-INSTRUCTIONS:END -->";
const PROJECT_OVERRIDE = "AGENTS.override.md";
const PROJECT_LOCAL = "AGENTS.local.md";
const PROJECT_NOTE = `> ⚙️ Gateway-assembled file, not tracked by git. Between these markers: a copy of this repository's
> AGENTS.md (its contributor guide) and AGENTS.local.md (private deployment rules, when present),
> refreshed by the gateway — edit those files, never this block. Below the end marker: this
> channel's own standing instructions (\`update_channel_instructions\` edits only that part).`;
const PROJECT_GIT_TIMEOUT_MS = 5_000;

export function projectInstructionsBlock(guide = "", local = "") {
  const parts = [PROJECT_NOTE, String(guide).trim()];
  if (String(local).trim()) parts.push(String(local).trim());
  return `${PROJECT_START}\n${parts.join("\n\n")}\n${PROJECT_END}`;
}

// Same self-repairing split as splitGatewayBlock, for the project block.
export function splitProjectBlock(content) {
  const i = content.indexOf(PROJECT_START);
  const j = content.indexOf(PROJECT_END);
  if (i !== -1 && j !== -1 && j > i) {
    const rest = content.slice(0, i) + content.slice(j + PROJECT_END.length);
    return { found: true, block: content.slice(i, j + PROJECT_END.length), rest: rest.replace(/\n{3,}/g, "\n\n") };
  }
  if (i === -1 && j === -1) return { found: false, block: "", rest: content };
  const rest = content.split("\n").filter((l) => l.trim() !== PROJECT_START && l.trim() !== PROJECT_END).join("\n");
  return { found: false, block: "", rest };
}

async function isRealDirectory(p) {
  try {
    return (await lstat(p)).isDirectory();
  } catch {
    return false;
  }
}

// The nearest directory at or above `dir` holding a `.git` entry, or "" when there is none.
async function gitTopOf(dir) {
  let current = path.resolve(dir);
  for (;;) {
    try {
      await lstat(path.join(current, ".git"));
      return current;
    } catch {
      /* keep walking */
    }
    const parent = path.dirname(current);
    if (parent === current) return "";
    current = parent;
  }
}

// Does the repository at `cwd` track `name`? The folder is agent-writable, so git runs through
// safe-git.ts: repository configuration, hooks and attributes run nothing, and `ls-files` reads no
// file content. `false` = untracked or not a repository; `null` = could not tell (git missing or
// failing, or a repository the gateway refuses to run git on: a .git link, or a git directory
// outside the repository's own folder).
async function trackedInGit(cwd, name) {
  const top = await gitTopOf(cwd);
  if (!top) return false;
  try {
    const repo = await resolveUntrustedRepository(top);
    const rel = path.relative(repo.workTree, path.join(await realpath(cwd), name));
    await untrustedGit(repo, ["ls-files", "--error-unmatch", "--", rel], { timeoutMs: PROJECT_GIT_TIMEOUT_MS });
    return true;
  } catch (error) {
    if (typeof error?.code === "number" && error.code === 1) return false;
    return null;
  }
}

// The project layout applies to a custom folder that is the ROOT of a git repository (a real .git
// directory — never a .git file or link, which could point the exclude write elsewhere), whose
// AGENTS.md is a real file, whose CLAUDE.md is untracked and either absent, the old mirror link to
// AGENTS.md, or already gateway-assembled, and whose AGENTS.override.md is absent or our link.
export async function projectInstructionsLayout(cwd) {
  const agents = path.join(cwd, "AGENTS.md");
  const claude = path.join(cwd, "CLAUDE.md");
  const override = path.join(cwd, PROJECT_OVERRIDE);
  if (!(await isRealDirectory(path.join(cwd, ".git")))) return false;
  if ((await pathKind(agents)) !== "file") return false;
  const claudeKind = await pathKind(claude);
  if (claudeKind === "link") {
    let target = "";
    try {
      target = await readlink(claude);
    } catch {
      return false;
    }
    if (target !== LEGACY_MIRROR_TARGET) return false;
  } else if (claudeKind === "file") {
    const cur = (await readNoFollow(claude)) ?? "";
    if (!cur.includes(PROJECT_START)) return false; // the project's own CLAUDE.md
  }
  const overrideKind = await pathKind(override);
  if (overrideKind === "file") return false;
  if (overrideKind === "link") {
    try {
      if ((await readlink(override)) !== "CLAUDE.md") return false;
    } catch {
      return false;
    }
  }
  return (await trackedInGit(cwd, "CLAUDE.md")) === false;
}

// Keep the two gateway-owned names out of `git status` / `git add -A` even in a repository whose
// .gitignore does not list them — the assembled file carries AGENTS.local.md, which must never be
// committed. Only ever .git/info/exclude of a real .git directory with a real info directory, and
// every step happens in the directories the daemon opened (safe-fs.js openDirWithin): `.git` or
// `.git/info` swapped for a link between the check and the write creates and writes nothing
// outside the work folder.
export async function excludeProjectInstructionFiles(cwd) {
  if (!(await isRealDirectory(path.join(cwd, ".git")))) return;
  const gitDir = await openDirWithin(cwd, ".git");
  if (!gitDir) return;
  try {
    // mkdir in the opened .git: an `info` that already exists, as anything, is left as it is.
    await mkdir(`${gitDir.path}/info`).catch(() => {}); // any error: the check below decides
    if (!(await isRealDirectory(`${gitDir.path}/info`))) return;
    const infoDir = await openDirWithin(gitDir.path, "info");
    if (!infoDir) return;
    try {
      const cur = (await readNoFollowWithin(infoDir.path, "exclude")) ?? "";
      const lines = cur.split("\n").map((l) => l.trim());
      const missing = ["/CLAUDE.md", `/${PROJECT_OVERRIDE}`].filter((entry) => !lines.includes(entry));
      if (!missing.length) return;
      await writeNoFollowWithin(infoDir.path, "exclude", `${cur.replace(/\n*$/, cur ? "\n" : "")}${missing.join("\n")}\n`, { create: false });
    } finally {
      await infoDir.close();
    }
  } finally {
    await gitDir.close();
  }
}

// Build or refresh the assembled CLAUDE.md and its AGENTS.override.md link. The channel's own
// section is preserved verbatim; on first assembly it starts empty (anything a channel had
// appended to AGENTS.md stays visible inside the copied guide until someone moves it).
async function ensureProjectInstructions(cwd) {
  const claude = path.join(cwd, "CLAUDE.md");
  const override = path.join(cwd, PROJECT_OVERRIDE);
  const guide = (await readNoFollow(path.join(cwd, "AGENTS.md"))) ?? "";
  const local = (await pathKind(path.join(cwd, PROJECT_LOCAL))) === "file" ? ((await readNoFollow(path.join(cwd, PROJECT_LOCAL))) ?? "") : "";
  const cur = (await pathKind(claude)) === "file" ? ((await readNoFollow(claude)) ?? "") : "";
  const own = splitProjectBlock(cur).rest.trim();
  const want = `${projectInstructionsBlock(guide, local)}\n${own ? `\n${own}\n` : ""}`;
  await excludeProjectInstructionFiles(cwd);
  if (cur !== want) await writeNoFollow(claude, want); // rename replaces the old mirror link node
  await ensureMirrorSymlink(override, "CLAUDE.md", claude);
}

// The parts of a project folder's assembled CLAUDE.md that a harness reading only AGENTS.md never
// sees: the private deployment rules (AGENTS.local.md) and the channel's own section below the
// project block. Antigravity reads neither CLAUDE.md nor AGENTS.override.md, so its run home carries
// these as a rules file (gateway/agy-run-home.ts). null when the folder is not an assembled project
// folder (a gateway-owned folder's AGENTS.md is a link to its CLAUDE.md and already says it all).
// Read without following a link: the folder is agent-writable.
export async function projectChannelRules(cwd) {
  const agents = path.join(cwd, "AGENTS.md");
  if ((await pathKind(agents)) !== "file" || (await pathKind(path.join(cwd, "CLAUDE.md"))) !== "file") return null;
  const assembled = (await readNoFollow(path.join(cwd, "CLAUDE.md"))) ?? "";
  const split = splitProjectBlock(assembled);
  if (!split.found) return null;
  const local = (await pathKind(path.join(cwd, PROJECT_LOCAL))) === "file" ? ((await readNoFollow(path.join(cwd, PROJECT_LOCAL))) ?? "") : "";
  const guide = (await readNoFollow(agents)) ?? "";
  return { agentsPath: agents, agentsBytes: Buffer.byteLength(guide), local: local.trim(), own: split.rest.trim() };
}

// Ensure CLAUDE.md (read by Claude) exists with AGENTS.md symlinked to it (read by Codex), so the
// same instructions reach both engines. For gateway-owned folders (the default workspace and the
// Clean workspace, isDefaultWorkDir) the file is:
//   [gateway-managed block: global instructions + Slack guide + memory note]  ← refreshed on change
//   [the channel's OWN instructions]                                          ← NEVER touched
// The channel section is seeded once (from legacy meta.instructions or a stub) and then belongs to
// the user/agent — the gateway only ever upserts the delimited block above it. A custom
// (real-project) work dir is never block-managed: we keep whichever instruction file the project
// has and only fill in the missing counterpart. Controlled by the "agentsFile" setting.
async function ensureInstructionFiles(cwd, slug, meta, renamedFrom = /** @type {string | undefined} */ (undefined)) {
  if (!getAgentsFile()) return;
  const agents = path.join(cwd, "AGENTS.md");
  const claude = path.join(cwd, "CLAUDE.md");
  const isDefault = isDefaultWorkDir(cwd, slug, meta); // gateway-owned default workspace

  // Migrate the old layout (AGENTS.md real + CLAUDE.md → AGENTS.md) to the new one (CLAUDE.md the
  // real file, AGENTS.md → CLAUDE.md). Only for gateway-owned default folders; a custom project
  // keeps whatever real file it already has. Detect by CLAUDE.md being a symlink — but accept ONLY
  // the exact legacy shape (a relative "AGENTS.md" link with a REAL file behind it). Any other
  // link was not created by the gateway: the workspace is agent-writable, and a link pointed at
  // daemon-readable secrets would have this migration copy them into the workspace. Unknown links
  // are removed without ever reading through them.
  if (isDefault && (await pathKind(claude)) === "link") {
    let target = "";
    try {
      target = await readlink(claude);
    } catch {
      /* vanished — nothing to carry over */
    }
    // readNoFollow refuses a link and returns null for a directory, so content only ever comes
    // from a real sibling AGENTS.md reached without traversing the link.
    const content = target === LEGACY_MIRROR_TARGET ? ((await readNoFollow(agents)) ?? "") : "";
    // recursive: the pair is rebuilt below, and a directory squatting on either name (which plain
    // rm would throw on, wedging every later turn) is agent-planted junk in a gateway-owned folder.
    await rm(claude, { force: true, recursive: true });
    await rm(agents, { force: true, recursive: true });
    if (content.trim()) await writeNoFollow(claude, content);
  }

  if (isDefault) {
    // No-follow read/write: after the migration above CLAUDE.md is a regular file or absent, but
    // an agent may re-plant a link at any moment — never read through or write through one.
    const cur = (await readNoFollow(claude)) ?? "";
    // Channel-owned section: everything outside the managed block, with legacy generated
    // boilerplate stripped once on migration. Seed when empty; preserved verbatim ever after.
    let own = legacyChannelContent(cur, meta);
    if (!own) own = (typeof meta.instructions === "string" && meta.instructions.trim()) || channelSeed(meta.name || slug);
    // An untouched seed is the gateway's own stub: it follows a channel rename (QA CH-09) — only
    // while it is byte-equal to the seed for the name the gateway had stored (`renamedFrom`, from
    // conversation-name.ts). A heading a person edited is a seed for some OTHER name and is kept.
    else if (typeof renamedFrom === "string") own = refreshUntouchedSeed(own, renamedFrom || slug, meta.name || slug);
    const want = `${gatewayInstructionsBlock(meta)}\n\n${own.replace(/\s+$/, "")}\n`;
    if (cur !== want) await writeNoFollow(claude, want);
    await ensureMirrorSymlink(agents, "CLAUDE.md", claude);
  } else if (await projectInstructionsLayout(cwd)) {
    // Custom folder that is a git repository with a tracked AGENTS.md and no tracked CLAUDE.md:
    // the gateway-assembled CLAUDE.md (see ensureProjectInstructions) — AGENTS.md is never written.
    await ensureProjectInstructions(cwd);
  } else {
    // Custom project folder: respect whichever instruction file the project already has as the
    // real one and symlink the other to it. If neither exists, create CLAUDE.md (real) — matching
    // the default's CLAUDE.md-first orientation — and symlink AGENTS.md to it.
    const agentsKind = await pathKind(agents);
    const claudeKind = await pathKind(claude);
    if (claudeKind === null && agentsKind === null) {
      await writeNoFollow(claude, instructionsBody(meta));
      await ensureMirrorSymlink(agents, "CLAUDE.md", claude);
    } else if (claudeKind === null && agentsKind === "file") {
      await ensureMirrorSymlink(claude, "AGENTS.md", agents); // keep the project's AGENTS.md as source
    } else if (agentsKind === null && claudeKind === "file") {
      await ensureMirrorSymlink(agents, "CLAUDE.md", claude);
    }
    // both already present → leave as-is
  }
}

// Create `linkPath` as a symlink to a sibling `target` filename, but only when `linkPath` is
// absent and the target actually exists. Never clobbers an existing file/link.
async function ensureMirrorSymlink(linkPath, target, targetPath) {
  if ((await pathKind(linkPath)) !== null) return;
  if ((await pathKind(targetPath)) === null) return;
  try {
    await symlink(target, linkPath);
  } catch {
    /* race / unsupported — ignore */
  }
}

// Append to (or replace) the channel-owned section of the channel's CLAUDE.md. Used by the
// `update_channel_instructions` gateway MCP tool so "add a rule that X" works in every mode —
// the daemon-side MCP process writes the file on the daemon host, outside the run's container. The existing managed block is
// kept verbatim (default folders); a block-less file (custom project folder) is appended to
// as-is. Returns { path }.
export async function channelInstructionsSnapshot(slug, meta) {
  const cwd = effectiveWorkDir(slug, meta);
  let file = path.join(cwd, "CLAUDE.md");
  // A custom project folder may keep AGENTS.md as the real file with CLAUDE.md as the gateway's
  // mirror link (see ensureInstructionFiles). Follow ONLY that exact sibling shape; any other
  // symlink is agent-planted and treated as absent — never read or written through.
  if ((await pathKind(file)) === "link") {
    let target = "";
    try {
      target = await readlink(file);
    } catch {
      /* vanished */
    }
    const agents = path.join(cwd, LEGACY_MIRROR_TARGET);
    if (target === LEGACY_MIRROR_TARGET && (await pathKind(agents)) === "file") file = agents;
  }
  const cur = (await readNoFollow(file)) ?? "";
  // A pending approval reviewed the channel's OWN section, so that is what its fingerprint binds.
  // The gateway rewrites the rest on its own: a gateway-assembled project file refreshes its copied
  // guide whenever AGENTS.md changes (every landed commit), and a default folder's managed block
  // follows the mode/Auto/Clean/network switches, the admin's global instructions and every update
  // that rewords a hard rule. Binding the whole file let any of those refuse every pending durable
  // card in the channel. A custom folder's file is the project's own, markers or not: whole file.
  const project = splitProjectBlock(cur);
  const managed = isDefaultWorkDir(cwd, slug, meta) ? splitGatewayBlock(cur) : { found: false, rest: "" };
  const owned = project.found ? project.rest.trim() : managed.found ? managed.rest.trim() : cur;
  const fingerprint = instructionsFingerprint(file, owned);
  // What cards saved before 0.7.3 hold for a default folder. It still proves an UNCHANGED file,
  // so such a card applies until anything in the file moves; it cannot tell the managed block from
  // the channel's section, so after a block refresh it fails closed and a fresh request is needed.
  const legacyFingerprint = managed.found ? instructionsFingerprint(file, cur) : fingerprint;
  return { cwd, file, cur, fingerprint, legacyFingerprint };
}

function instructionsFingerprint(file, content) {
  return createHash("sha256").update(JSON.stringify([file, content])).digest("hex");
}

// Is `cwd` a gateway-owned workspace whose CLAUDE.md carries the managed block: the conversation's
// default workspace, or its Clean (clean-mode) workspace under the runtime root? The Clean workspace
// is the cwd of every Clean turn — Claude's --append-system-prompt-file and Codex's AGENTS.md are
// read there — so the switches and the hard rules must be written there too (they "ride clean
// mode"; gatewayInstructionsBlock already leaves the admin's global instructions out of it). Until
// 0.7.3 it fell to the custom-folder branch and got a create-once copy of the channel's seed, or
// of the admin's global instructions, with no managed block at all.
function isDefaultWorkDir(cwd, slug, meta) {
  if (cwd === workspaceFolder(meta?.workspaceLink?.slug || slug, meta?.workspaceLink?.platform || meta?.platform)) return true;
  return Boolean(meta?.cleanMode) && cwd === cleanWorkspaceFolder(slug, meta?.platform);
}

export async function assertChannelNotArchived(slug, meta) {
  const { getChannelMeta } = await import("../config/store.js");
  const current = await getChannelMeta(slug);
  const actual = current ?? meta;
  if (actual?.archived) {
    const { archivedExplanation } = await import("./conversation-presence.ts");
    throw Object.assign(new Error(archivedExplanation(actual, "configuration")), { code: "channel_archived", status: 409, statusCode: 409 });
  }
  // A code channel whose open was reported as failed (src/slack/code-channels.js): Slack created
  // it, the gateway archived it and said so, and nothing runs in it, also when a later membership
  // pass finds it open in Slack again (its archive there failed, or someone unarchived it).
  if (actual?.codeChannel?.openFailed) {
    throw Object.assign(new Error("This code channel could not be opened, so nothing runs in it. Ask in the channel it came from for a new one."),
      { code: "channel_archived", status: 409, statusCode: 409 });
  }
  assertChannelMembership(actual);
}

export async function updateChannelInstructions(slug, meta, options) {
  const release = await acquireKeyedLock("channel-instructions", effectiveWorkDir(slug, meta));
  try {
    await assertChannelNotArchived(slug, meta);
    return await writeChannelInstructions(slug, meta, options);
  } finally {
    release();
  }
}

async function writeChannelInstructions(slug, meta, { text, replace = false, expectedFingerprint = "" }) {
  const { cwd, file, cur, fingerprint, legacyFingerprint } = await channelInstructionsSnapshot(slug, meta);
  if (expectedFingerprint && expectedFingerprint !== fingerprint && expectedFingerprint !== legacyFingerprint) {
    throw new Error("The channel instructions changed while approval was pending. Submit a fresh request to review the current version.");
  }
  const isDefault = isDefaultWorkDir(cwd, slug, meta);
  const addition = text.replace(/\s+$/, "");
  let next;
  if (isDefault) {
    const hasBlock = splitGatewayBlock(cur).found;
    const block = hasBlock ? cur.slice(cur.indexOf(GW_START), cur.indexOf(GW_END) + GW_END.length) : gatewayInstructionsBlock({ ...meta, _slug: slug });
    const own = splitGatewayBlock(cur).rest.trim();
    const combined = replace || !own ? addition : `${own}\n\n${addition}`;
    next = `${block}\n\n${combined}\n`;
  } else if (splitProjectBlock(cur).found) {
    // Gateway-assembled project CLAUDE.md: the project block stays; only the channel's own section
    // is appended to or replaced.
    const { block, rest } = splitProjectBlock(cur);
    const own = rest.trim();
    const combined = replace || !own ? addition : `${own}\n\n${addition}`;
    next = `${block}\n\n${combined}\n`;
  } else {
    // Custom folder: the file's own content. When git TRACKS that file it is the project's own
    // (a contributor guide), so a replace would rewrite the whole project file — it once replaced a
    // 746-line guide with two bullets. Append only there; replace stays for channel-owned files.
    if (replace && cur.trim() && (await trackedInGit(cwd, path.basename(file))) !== false) {
      throw new Error("This conversation's instructions live in the project's own tracked instruction file, so they can only be appended to here. Remove or change a rule by editing that file.");
    }
    next = replace || !cur.trim() ? `${addition}\n` : `${cur.replace(/\s+$/, "")}\n\n${addition}\n`;
  }
  await mkdir(cwd, { recursive: true });
  await writeNoFollow(file, next);
  return { path: file };
}

// Read-only built-in tools we auto-approve for everyone. Writes/Bash are deliberately NOT
// here: a non-admin author runs headless (no way to answer a prompt), so anything not on this
// list is effectively denied for them. Admin authors bypass this via --dangerously-skip
// (only honored by the admin-run settings variant of an adminMode channel — see
// disableBypassPermissionsMode below).
const SAFE_BUILTIN_TOOLS = ["Read", "Glob", "Grep"];

// Unlocked per-channel by `allowBash` ("Allow shell"). Bash can write via redirection anyway, so
// the file-write tools are unlocked alongside it. Confinement is the channel container: the shell
// sees the container's own HOME volume and the mounted work folder, never the daemon's filesystem
// or another channel's. This is a capability grant, NOT the full escalation of admin mode.
//
// `Monitor` is the shell too: Claude Code's built-in "background monitor that streams events from a
// long-running script" takes a `command` it runs in a shell (or a websocket), checked against its
// OWN `Monitor(…)` rules, never Bash's — so a Worker channel that allowed Bash still posted an
// approval card for it, which nobody answered (QA: a refused blocking `sleep` moved to the
// background and watched with Monitor). It has exactly Bash's posture in every table below:
// allowed with Bash, asked with Bash, denied with Bash. Its companion `TaskStop` (and the retired
// `KillShell`/`KillBash` names it answers to) only stops a task the run started and asks Claude
// Code for no permission, so it is on no list; the pinned CLI ships no separate background-output
// tool (a background command's output is a file the run reads).
const SHELL_TOOLS = ["Bash", "Monitor", "Write", "Edit", "MultiEdit"];

// The shell tools a channel WITHOUT `allowBash`/`autoMode` must route through an approval card.
// Leaving Bash out of `allow` is not enough on its own: Claude Code answers a simple command whose
// argv head sits on its own built-in read-only list (`id`, `cat`, `head`, `tail`, `wc`, `strings`,
// `uname`, …) before it ever consults --permission-prompt-tool, so a read-mode turn executed
// `id -un` with no card and no approval row (QA, 2026-09-05) — arbitrary read-only shell inside the
// channel's container, sidestepping the Read tool's folder scoping. An `ask` rule is evaluated
// ahead of that layer, so naming Bash here sends EVERY command — simple or compound — to the
// permission prompt tool, i.e. the Slack approval card, which is what Read mode promises.
const ASK_WITHOUT_SHELL = ["Bash", "Monitor"];

// What a home-guarded run (buildSettings `homeGuard`) is REFUSED — deny, not ask. The operator-home
// mount is read-write for the whole container, so the only thing standing between a non-admin
// author and the operator's files is the tool policy; an `ask` would hand that decision to the
// run's own author, who may approve their own card (canResolveApproval).
const HOME_GUARD_DENY = ["Bash", "Monitor", "Write", "Edit", "MultiEdit", "NotebookEdit"];

// Trusted host sources for pre-catalog grants. First match wins; workspace copies track its bytes.
export function skillSourceDirs() {
  if (process.env.GATEWAY_SKILL_SOURCES) {
    return process.env.GATEWAY_SKILL_SOURCES.split(":").filter(Boolean);
  }
  return [
    path.join(os.homedir(), ".claude", "skills"),
    path.join(os.homedir(), ".agents", "skills"),
  ];
}

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

// Mechanical subagent-completion enforcement: a Stop hook the Claude CLI runs on every attempted
// turn end. It blocks the stop while background Agent/Task subagents or Workflows are still
// running, so their results can't be silently orphaned by the turn ending (process exit / idle-kill
// would take them down). The script is baked into the channel image at a fixed path
// (src/runtimes/container/image-paths.js); the checkout copy below is its source, and the daemon's
// own probes do not run it.
export const STOP_SUBAGENTS_HOOK = fileURLToPath(new URL("./hooks/stop-subagents.mjs", import.meta.url));

function stopHookCommand() {
  const { command, args = [] } = IMAGE_HELPERS["stop-subagents-hook"];
  return [command, ...args].map((part) => (/[\s"'\\$]/.test(String(part)) ? JSON.stringify(String(part)) : String(part))).join(" ");
}

export function subagentStopHooks() {
  return { Stop: [{ hooks: [{ type: "command", command: stopHookCommand() }] }] };
}

// The directories a Full-access channel's container mounts beyond its own folders — today only
// the operator home (lifecycle.js operatorHomeMounts). Read off the resolved target so the
// settings file can never name a host path the container does not actually have.
export function operatorHomeDirectories(target) {
  return (target?.container?.mounts || [])
    .filter((m) => m.kind === "operator-home" && m.target)
    .map((m) => m.target);
}

// The MCP half of the lockdown: the servers Claude Code may reach (`allowedMcpServers`) and the
// tool refs it runs without a card (whole namespaces, then the gateway's own tools one by one).
// Antigravity's approval hook admits a `call_mcp_tool` against exactly these refs
// (lockdownMcpToolRefs), so the two harnesses admit the same tools.
async function mcpLockdown(meta, target) {
  // Clean mode: run bare — no MCP servers reachable at all (the per-run --mcp-config is empty +
  // strict, and the allowlist is empty too), and no MCP tool namespaces pre-approved.
  const clean = Boolean(meta.cleanMode);
  const namespaces = clean ? [] : await namespacesFor(meta.allowedMcps);
  const gatewayTools = clean ? [] : gatewayToolRefs();
  // The injected remote servers need their URLs in the allowlist as well as their names — a picked
  // global server (a serverUrl entry) otherwise makes Claude Code drop them (mcp-catalog.js).
  const allowMatches = clean ? [] : await allowMatchesFor(meta.allowedMcps, {
    makeToolboxUrl: meta.makeToolboxUrl,
    composioSdk: getComposioMode() === "sdk",
  });
  // The managed research process has a fixed, research-only surface. It must be admitted here
  // as well as in the strict per-run payload, including channels whose shell is read-only.
  if (!clean) {
    const { perplexityResearchMcp } = await import("./perplexity-research.js");
    for (const name of Object.keys(perplexityResearchMcp(target))) {
      allowMatches.push({ serverName: name });
      namespaces.push(`mcp__${name}`);
    }
  }
  return { namespaces, gatewayTools, allowMatches };
}

/**
 * The MCP tool refs a channel's lockdown admits without a card (`mcp__<server>` admits the whole server).
 * @param {any} meta @param {{ target?: any }} [options]
 */
export async function lockdownMcpToolRefs(meta, { target = null } = {}) {
  const { namespaces, gatewayTools } = await mcpLockdown(meta, target);
  return [...namespaces, ...gatewayTools];
}

// Build the settings object for a channel from its meta. `allowBypass` is set ONLY for the
// admin-run settings variant (see ensureChannelFolder): the shared channel settings file always
// hard-disables the --dangerously-skip-permissions bypass. It is one switch with three linked
// effects — omit the bypass key, grant the shell (see `bashy`), and add the operator home when the
// container mounts it — because the run that receives this file is exactly the run that spawns
// with the bypass flag; a permission this file withholds from it is a contradiction the CLI
// resolves as a denial, not as the escalation the mode advertises.
//
// What this file carries is POLICY, not confinement: the tool permissions a mode grants, the MCP
// allowlist, memory-off and the Stop hook. Confinement is the channel container — its per-channel
// HOME volume, the mounted work folder, and its network mode — so there is no sandbox block here
// and no host path of any kind (the engine never sees the daemon's filesystem). The one path that
// can appear is the operator home in `permissions.additionalDirectories` of the ADMIN variant, and
// only when the channel's container actually mounts it (`target.container.mounts`, kind
// "operator-home"): Claude Code confines its file tools to the cwd plus these directories, so
// without the entry a Full-access channel could see the home in Bash but not Read/Edit it.
//
// `homeGuard` builds the variant for a channel whose container mounts the operator home (the
// gateway-wide containerFullAccessHome switch + Admin mode): every run there that is not an admin
// author's gets it. The mount is per CONTAINER, so read-write for every turn; this file is what
// keeps a member's turn to "can read the home" instead of "can rewrite it" (CTR-30, 2026-09-27):
// the read tools stay, the shell and every file-writing tool are denied outright.
export async function buildSettings(meta, { allowBypass = false, homeGuard = false, target = null } = {}) {
  if (allowBypass && homeGuard) throw new Error("buildSettings: allowBypass and homeGuard are mutually exclusive");
  const { namespaces, gatewayTools, allowMatches } = await mcpLockdown(meta, target);

  // Auto mode (autonomous: permission prompts auto-approved — see requestApproval) gets the same
  // file-writing tools as Allow Bash, so the agent can actually do file work without prompts.
  //
  // So does the admin-run variant (allowBypass), whatever the channel's own flags say. It is
  // handed ONLY to an admin author in an adminMode channel — the same turn that spawns with
  // --dangerously-skip-permissions — so the shell is already permitted there and granting it here
  // widens nothing. Saying otherwise in the file actively TOOK the shell away: the "full" profile
  // sets adminMode alone (never allowBash/autoMode), the variant inherited read mode's
  // `ask: ["Bash"]`, and Claude Code kept evaluating that rule for the bypassed run — a bare `pwd`
  // came back denied and the admin turn fell back to read-only (QA, 2026-09-07).
  //
  // The posture itself is decided once for every harness (gateway/tool-posture.ts).
  const posture = toolPosture({ allowBash: meta.allowBash, autoMode: meta.autoMode, adminMode: meta.adminMode, allowBypass: Boolean(allowBypass), homeGuard: Boolean(homeGuard), memoryEnabled: Boolean(memoryEnabled(meta)) });
  const bashy = posture.bashy;

  // Folder-scoped memory: when on (and the channel isn't already bash-enabled, which grants Write/
  // Edit broadly), grant a NARROW Write/Edit limited to MEMORY.md so the agent can persist memory
  // without unlocking general file writes.
  const memTools = posture.memoryWrite ? [`Write(${MEM_FILE})`, `Edit(${MEM_FILE})`] : [];

  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",

    // MCP allowlist: only these servers are reachable when running interactively in the
    // folder. (The headless runner additionally passes --strict-mcp-config.)
    allowedMcpServers: allowMatches,

    // Persistent memory fully disabled for gateway folders.
    autoMemoryEnabled: false,
    autoDreamEnabled: false,

    enableAllProjectMcpServers: false,
    enabledMcpjsonServers: [],

    permissions: {
      defaultMode: "default",
      // The --dangerously-skip-permissions bypass is hard-disabled in the SHARED settings file so
      // the flag can never escalate a non-admin context (even in an adminMode channel). Only the
      // separate admin-run variant (allowBypass, written alongside for adminMode channels and
      // passed per-spawn to admin authors only — see ensureChannelFolder + run.js) allows it, by
      // OMITTING this key: "disable"/absent are the only values Claude Code accepts here — any
      // other value (including "allow") makes the CLI silently discard the ENTIRE settings file,
      // which would strip the Stop hook, deny list and memory-off from the run.
      ...(allowBypass ? {} : { disableBypassPermissionsMode: "disable" }),
      disableAutoMode: "disable",
      // The admin-declared additional folders the container actually mounts (every variant: the
      // engine must be allowed to work where the folder is; a read-only mount stays read-only at
      // the kernel whatever this list says), plus the operator home for the admin variant.
      additionalDirectories: [
        ...extraFolderDirectories(target).map((entry) => entry.path),
        ...(allowBypass ? operatorHomeDirectories(target) : []),
      ],
      allow: [...SAFE_BUILTIN_TOOLS, ...(bashy ? SHELL_TOOLS : []), ...memTools, ...namespaces, ...gatewayTools],
      // Everything the mode did not grant asks (see ASK_WITHOUT_SHELL). Only when the shell is NOT
      // granted: `ask` outranks `allow`, so listing Bash here for a bash/auto channel — or for the
      // admin-run variant, which is bashy by definition — would put an approval card in front of
      // every command it is meant to run unattended, and headless there is nobody to answer it.
      ...(posture.askShell ? { ask: [...ASK_WITHOUT_SHELL] } : {}),
      // Never Write/Edit: `deny` outranks `allow`, and it would void the narrow
      // Write(MEMORY.md)/Edit(MEMORY.md) grant above that folder-scoped memory depends on.
      deny: ["mcp__claude-in-chrome", "mcp__computer-use", ...(posture.homeGuardDeny ? HOME_GUARD_DENY : [])],
    },

    // Refuse to end a turn while background subagents are still running (all modes, clean
    // included — the orphaned-subagent hazard is mode-independent). See hooks/stop-subagents.mjs.
    hooks: subagentStopHooks(),
  };
}

function metaSlug(meta) {
  // meta carries its slug under _slug (set by ensureChannelFolder) or is keyed externally.
  return meta._slug;
}

// Write only when content differs from what's on disk — ensureChannelFolder runs per message,
// and identical rewrites are the common case. No-follow on both sides: a symlink at the path
// reads as "missing" and is replaced as a node (exclusive temp + rename), never written through.
async function writeIfChanged(file, content) {
  if ((await readNoFollow(file)) === content) return;
  await writeNoFollow(file, content);
}

// Create/refresh the gateway channel folder + lockdown settings, enable granted skills, and
// return { cwd, settingsFile, adminSettingsFile }: the dir Claude runs in (custom or default)
// and the lockdown file(s) to pass via --settings. The settings files always live in the gateway
// folder, so a custom (real-project) work dir is never overwritten; skills are copied into the
// work dir.
// Backups live in daemon metadata, outside all engine discovery paths and normal mounts.
export function workspaceSkillBackupDir(cwd) {
  return path.join(gatewayRoot(), "skill-backups", createHash("sha256").update(path.resolve(cwd)).digest("hex").slice(0, 24));
}

// The archive of what a turn moved out of a conversation's container HOME skill folders
// (skills/displaced.ts displaceHomeSkills), one per HOME volume: per conversation AND lane, because
// the admin lane and the project lane each have a HOME of their own and a member must never read
// what was moved out of an admin's. Keyed like the runtime target that swept it.
export function homeSkillBackupDir({ slug, platform, runtimeScope }) {
  const lane = runtimeScope === "admin" ? "admin" : "project";
  const key = `home\0${platformOr(platform).id}\0${slug}\0${lane}`;
  return path.join(gatewayRoot(), "skill-backups", `home-${createHash("sha256").update(key).digest("hex").slice(0, 24)}`);
}

// The backup folders of the workspaces this conversation's turns reconcile, resolved as
// ensureChannelFolder resolves them: its durable work folder (a linked workspace's owner respected)
// and its clean-mode workspace; then the archive of its project lane's container HOME, and of its
// admin lane's only for `adminLane` (an organization admin now). `skill` create `from_displaced`
// reads moved skills from these only, so another conversation's archives are out of reach.
export async function conversationSkillBackupDirs(slug, meta, { adminLane = false } = {}) {
  const { getChannelMeta } = await import("../config/store.js");
  const { workspaceSetup } = await import("../config/workspace-links.js");
  const storedMeta = await getChannelMeta(slug);
  let current = meta || storedMeta || {};
  if (storedMeta?.workspaceLink) current = { ...current, ...storedMeta };
  current = workspaceSetup(current);
  const dirs = [effectiveWorkDir(slug, { ...current, cleanMode: false }), effectiveWorkDir(slug, { ...current, cleanMode: true })];
  const platform = (meta || storedMeta || {}).platform;
  const homes = [homeSkillBackupDir({ slug, platform, runtimeScope: "project" }), ...(adminLane ? [homeSkillBackupDir({ slug, platform, runtimeScope: "admin" })] : [])];
  return [...new Set([...dirs.map(workspaceSkillBackupDir), ...homes])];
}

// The engines a turn of this conversation may run: the turn's own, and every enabled license the
// conversation's approved-harness policy admits.
async function conversationEngines(meta, own) {
  const { ENGINE_IDS } = await import("../engines/registry.js");
  const { isEngineEnabled } = await import("../config/settings.js");
  const { isChannelEngineApproved } = await import("./channel-engines.js");
  const allowed = ENGINE_IDS.filter((id) => isEngineEnabled(id) && isChannelEngineApproved(meta, id));
  return [...new Set([...(own ? [String(own)] : []), ...allowed])];
}

async function entryInfo(file) {
  try { return await lstat(file); } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function prepareWorkspaceSkills(cwd, backupDir) {
  await mkdir(cwd, { recursive: true });
  for (const parts of [[".claude"], [".claude", "skills"]]) {
    const entry = path.join(cwd, ...parts);
    const info = await entryInfo(entry);
    if (info && !info.isDirectory()) await archiveWorkspaceEntry(entry, backupDir, { root: cwd });
    // Contained (safe-fs.js mkdirWithin): `.claude` swapped for a link after the check above can
    // draw neither the mkdir nor the replacing unlink of `skills` onto the host.
    await (await mkdirWithin(cwd, parts.join("/"))).close();
  }
  const skillsDir = path.join(cwd, ".claude", "skills");
  // These two protocols are injected independently of catalog grants. Preserve custom copies
  // before allowing their managed writers to take ownership, just like a selected catalog skill.
  for (const [name, marker] of [["gateway-usage", ".gateway-usage-skill"], ["channel-memory", ".gateway-memory-skill"]]) {
    const entry = path.join(skillsDir, name);
    const info = await entryInfo(entry);
    if (info && (!info.isDirectory() || (await readNoFollow(path.join(entry, marker))) === null)) {
      await archiveWorkspaceEntry(entry, backupDir, { root: cwd });
    }
  }
  return skillsDir;
}

// Codex also loads the skills in a workspace's own `.codex/skills` (verified with 0.174.0 and the
// pinned 0.177.4). The gateway delivers skills into `.claude/skills` only (`.agents/skills` links there),
// so whatever is in `.codex/skills` was put there by hand or by an agent and is unmanaged: every
// entry Codex would load (a dot-named one it does not) is archived into `backupDir` like an
// unmanaged `.claude/skills` entry, and comes back labelled with its folder. A `.codex` or
// `.codex/skills` that is a symbolic link is archived as the link when it points inside the work
// folder, and removed when it points outside it (Codex would follow it; its target is never
// touched — workspace-backup.js). The rest of `.codex` is left as it is. One entry that cannot be
// archived is logged and stays; it never fails the reconciliation.
export const WORKSPACE_CODEX_SKILLS = ".codex/skills";
async function archiveWorkspaceCodexSkills(cwd, backupDir) {
  const archived = [];
  const archive = async (entry, name) => {
    try {
      // A link out of the conversation's folder is removed, not archived ("" — nothing to report).
      const archivePath = await archiveWorkspaceEntry(entry, backupDir, { root: cwd });
      if (archivePath) archived.push({ name, archivePath, folder: WORKSPACE_CODEX_SKILLS });
    } catch (error) {
      console.warn(`[skills] could not move ${entry} aside: ${error?.message || error}`);
    }
  };
  const codexDir = path.join(cwd, ".codex");
  const top = await entryInfo(codexDir);
  if (top?.isSymbolicLink()) { await archive(codexDir, ".codex"); return archived; }
  if (!top?.isDirectory()) return archived;
  const skillsDir = path.join(codexDir, "skills");
  const info = await entryInfo(skillsDir);
  if (info?.isSymbolicLink()) { await archive(skillsDir, "skills"); return archived; }
  if (!info?.isDirectory()) return archived;
  let names;
  try {
    // Listed through a descriptor opened without following a link, as the archiver opens it.
    const handle = await openWorkspaceDirectory(skillsDir);
    try { names = await readdir(directoryPath(handle)); }
    catch (error) { throw respellDescriptors(error, skillsDir, [[handle, skillsDir]]); }
    finally { await handle.close(); }
  } catch (error) {
    console.warn(`[skills] could not read ${skillsDir}: ${error?.message || error}`);
    return archived;
  }
  for (const name of names.sort()) {
    if (!name.startsWith(".")) await archive(path.join(skillsDir, name), name);
  }
  return archived;
}

// `workspaceConflictsChecked` is set ONLY by the daemon's own sync pass, which has already checked
// every destination against every channel once; the per-channel assertion below scans the whole
// channel list, so running it again per channel makes a full pass quadratic in the deployment.
// `renamedFrom`: the stored name this message replaced (adoptConversationName in
// conversation-name.ts), so the channel's own untouched seed can follow the rename. Applies only to
// the channel's OWN default folder, never a linked owner's workspace.
// `takeDisplaced`: set by the turn's own provisioning (run-stages/runtime.ts) only. The returned
// `displaced` then lists every skill moved out of these workspaces that no turn has announced yet
// (an earlier call — intake, a settings save, the sync pass — may have moved it), and clears that
// list; any other caller gets the skills it moved itself, kept pending for the next turn. With a
// `target` whose runtime has a persistent HOME, that turn also moves aside what was written into
// the HOME skill folders an engine loads on its own (skills/displaced.ts displaceHomeSkills),
// announcing a slow container start through `announce` and stopping on `signal`.
// Whatever provisioning throws leaves with no /proc/self/fd path in it (descriptor-paths.ts): the
// helpers re-spell their own errors with the path they were asked about, and anything that still
// names a descriptor is re-spelled here with the conversation's work folder. Callers log it, wrap it
// ("Saved, but workspace skills could not be synchronized", the admin API's 503) or reply with it.
export async function ensureChannelFolder(slug, meta, options = {}) {
  try {
    return await ensureChannelFolderInner(slug, meta, options);
  } catch (error) {
    let folder = "the conversation's folder";
    try { folder = effectiveWorkDir(slug, meta || {}); } catch { /* keep the words */ }
    throw respellDescriptors(error, folder);
  }
}

async function ensureChannelFolderInner(slug, meta, { runMeta = meta, target = null, workspaceConflictsChecked = false, renamedFrom = /** @type {string | undefined} */ (undefined), takeDisplaced = false, announce = null, signal = null } = {}) {
  const { assertWorkspaceSkillsCompatible } = await import("./skills/workspace-sync.js");
  const { getChannelMeta } = await import("../config/store.js");
  const { workspaceSetup } = await import("../config/workspace-links.js");
  await assertChannelNotArchived(slug, meta);
  const storedMeta = await getChannelMeta(slug);
  if (storedMeta?.workspaceLink) meta = { ...meta, ...storedMeta };
  meta = workspaceSetup(meta);
  if (!workspaceConflictsChecked) await assertWorkspaceSkillsCompatible(slug, meta);
  // Every per-channel path is namespaced by the channel's platform; an unknown/missing one
  // resolves to Slack in the registry, which is what keeps pre-multi-platform rows working.
  const platform = meta?.platform;
  // Gateway channel folder always exists (holds meta.json, sessions.json, the lockdown file).
  await mkdir(channelFolder(slug, platform), { recursive: true });
  await mkdir(path.dirname(channelSettingsFile(slug, platform)), { recursive: true });

  // The two host directories an isolated runtime bind-mounts at identical absolute paths: the
  // bare clean workspace (so `/clean` works in-container) and this channel's per-run artifact dir
  // (the --settings copy, the --mcp-config file, plugin dirs — see run-grant-artifacts.js). A
  // bind mount of a missing source is either an error or a root-owned directory conjured by the
  // container daemon, so they are created HERE, 0700, before any backend is asked to start.
  // Host targets carry neither, so this is a no-op for them.
  if (target?.cleanWorkDir) await mkdir(target.cleanWorkDir, { recursive: true, mode: 0o700 });
  // static-check: allow-shared-path — the base itself, a daemon-derived path; nothing below it is touched here
  if (target?.artifactDir) await mkdir(target.artifactDir, { recursive: true, mode: 0o700 });

  // Build ONCE per message; skip the write when on-disk content is already identical.
  const settings = await buildSettings({ ...meta, _slug: slug });
  await writeIfChanged(channelSettingsFile(slug, platform), JSON.stringify(settings, null, 2) + "\n");

  // Admin-run settings variant: the same generator with allowBypass on, which is what decides the
  // whole delta (the omitted bypass key AND the shell grant that goes with it) in ONE place —
  // buildSettings. It used to be a structuredClone with the bypass key deleted, and that quietly
  // left read mode's `ask: ["Bash"]` in a file whose entire point is that the shell is permitted.
  // It exists ONLY while the channel is in admin mode (removed the moment adminMode goes off, so
  // no stale allowance lingers) and is passed via --settings solely for admin-author runs —
  // run.js requires an admin author AND adminMode before selecting it, so a non-admin run never
  // sees a file that would honor --dangerously-skip-permissions.
  const adminSettingsFile = channelAdminSettingsFile(slug, platform);
  if (meta.adminMode) {
    const adminSettings = await buildSettings({ ...meta, _slug: slug }, { allowBypass: true });
    await writeIfChanged(adminSettingsFile, JSON.stringify(adminSettings, null, 2) + "\n");
  } else {
    await rm(adminSettingsFile, { force: true });
  }

  const configureWorkspace = async (cwd, workspaceMeta, skills, workspaceSlug = slug, seedRenamedFrom = /** @type {string | undefined} */ (undefined)) => {
    const release = await acquireKeyedLock("workspace-skills", cwd);
    try {
      await assertChannelNotArchived(slug, meta);
      // Recreate the managed skill tree as REAL directories — a symlink swapped in at .claude/ or
      // skills/ would otherwise route every managed write below to wherever the agent pointed it.
      const backupDir = workspaceSkillBackupDir(cwd);
      const skillsDir = await prepareWorkspaceSkills(cwd, backupDir);
      await ensureCodexSkillsLink(cwd, { authoritative: true, backupDir });
      // Stub folders the retired Skills Manager integration generated are removed on sight: the
      // catalog delivers real files now, and a leftover stub would shadow a same-named skill.
      await pruneLegacyLibraryStubs(skillsDir);
      await renameLegacyManagedSkills(skillsDir);
      const skillSync = await enableSkills(skillsDir, skills, { authoritative: true, backupDir, workspaceRoot: cwd });
      // The gateway-usage skill (the chat operating manual) is injected in every mode but clean:
      // a clean workspace offers no skill at all, so the gateway's copy is removed from it.
      // Resolved for the channel's PLATFORM, so a Teams channel is never told to post a Slack
      // List. Marker-guarded + write-on-change, so a channel that changes surface re-materializes
      // on its next message.
      if (workspaceMeta?.cleanMode) await removeGatewayGuide(cwd);
      else await applyGatewayGuide(cwd, { platform: workspaceMeta?.platform || DEFAULT_PLATFORM, target });
      await ensureInstructionFiles(cwd, workspaceSlug, workspaceMeta, seedRenamedFrom);
      await applyChannelMemory(cwd, { ...workspaceMeta, _slug: slug });
      if (skillSync.missing.length) console.warn(`[skills] ${slug}: unavailable selected skills: ${skillSync.missing.join(", ")}`);
      const codexArchived = await archiveWorkspaceCodexSkills(cwd, backupDir);
      const moved = [...skillSync.displaced, ...(codexArchived.length ? await displacedSkillsOf(codexArchived) : [])];
      return { ...skillSync, displaced: await settleDisplacedSkills(backupDir, moved, { take: takeDisplaced }) };
    } finally { release(); }
  };

  // The durable workspace always reflects organization+channel grants. A run-specific clean/mode
  // override may select a different cwd, but must not prune or rewrite this shared baseline.
  // The channel tier: the assigned skill template's current skills plus the conversation's own.
  // A personal skill (or a grant requiring one) never materializes here: this folder is every
  // member's, and a personal skill loads only from its author's own grants (access-grants.js).
  const sharedGrants = sharedSkillGrants({ organization: getOrgAccessGrants().skills || [], channel: channelSkillGrants(meta), lookupSkill: getCatalogSkill });
  if (sharedGrants.skipped.length) console.warn(`[skills] ${slug}: skipped personal skills granted to a shared tier: ${sharedGrants.skipped.map((entry) => `${entry.name} (${entry.tier})`).join(", ")}`);
  const channelSkills = sanitizeSkillGrantNames([...sharedGrants.organization, ...sharedGrants.channel]);
  const ownerMeta = workspaceSetup(meta.workspaceLink ? await getChannelMeta(meta.workspaceLink.slug) : meta);
  const durableMeta = { ...(ownerMeta || meta), workDir: effectiveWorkDir(slug, { ...meta, cleanMode: false }), cleanMode: false };
  const durableCwd = effectiveWorkDir(slug, { ...meta, cleanMode: false });
  const skillSync = await configureWorkspace(durableCwd, durableMeta, channelSkills, meta.workspaceLink?.slug || slug, meta.workspaceLink ? undefined : renamedFrom);

  const cwd = effectiveWorkDir(slug, runMeta);
  let displaced = skillSync.displaced;
  if (cwd !== durableCwd) {
    const runSync = await configureWorkspace(cwd, runMeta, runMeta.cleanMode ? [] : channelSkills);
    displaced = [...displaced, ...runSync.displaced];
  }
  // The turn's own lane only: its HOME volume is the one this target names. Only when an engine
  // this conversation may run (the turn's own, or any enabled and approved here, which a failover
  // or a pick may reach) loads a HOME skill folder: otherwise nothing there is ever loaded, and
  // the backend skips the sweep without touching the container.
  if (takeDisplaced && target) {
    const engines = await conversationEngines(runMeta, target.meta?.engine);
    displaced = [...displaced, ...await displaceHomeSkills(target, homeSkillBackupDir(target), { announce, signal, engines })];
  }

  return {
    cwd,
    skillSync,
    displaced,
    settingsFile: channelSettingsFile(slug, platform),
    // Present only for adminMode channels; run.js swaps it in for admin-author runs.
    adminSettingsFile: meta.adminMode ? adminSettingsFile : "",
  };
}

// List all skill names available to grant for the admin UI: every live catalog skill (the
// canonical set — bundled, authored, synced and imported host folders) plus, for a deployment
// that has not imported its host folders yet, the names found there directly.
export async function listAvailableSkills() {
  const names = new Set();
  try {
    for (const skill of listCatalogSkills()) names.add(skill.slug);
  } catch {
    /* catalog unavailable (no database yet) — fall back to the host folders alone */
  }
  for (const dir of skillSourceDirs()) {
    try {
      for (const d of await readdir(dir, { withFileTypes: true })) {
        // Include real dirs and symlinks (the user's skills are often symlinks).
        if (d.isDirectory() || d.isSymbolicLink()) names.add(d.name);
      }
    } catch {
      /* source dir absent — skip */
    }
  }
  return [...names].sort();
}

// Bundled skills renamed with the product. A channel materialised before the rename still holds
// the old folder in its workspace, and a stored grant still names it. Both are mapped here so the
// rename is invisible to an existing channel.
export const RENAMED_MANAGED_SKILLS = Object.freeze({ "claude-gateway": "channelgate" });

// Marker-guarded rename of a renamed bundled skill's materialised folder. ONLY a copy this daemon
// created (it carries MANAGED_SKILL_MARKER) is ever touched — a hand-made folder that happens to
// share the old name belongs to the channel and is left exactly where it is. When the new name is
// already materialised the stale copy is simply dropped: it is a gateway-owned duplicate.
async function renameLegacyManagedSkills(skillsDir) {
  for (const [from, to] of Object.entries(RENAMED_MANAGED_SKILLS)) {
    const src = path.join(skillsDir, from);
    if (!(await exists(path.join(src, MANAGED_SKILL_MARKER)))) continue;
    const dst = path.join(skillsDir, to);
    try {
      if (await exists(dst)) await rm(src, { recursive: true, force: true });
      else await rename(src, dst);
    } catch {
      /* best effort — a failed rename just leaves the old copy for the next message to retry */
    }
  }
}

// Materialize each granted skill into the given .claude/skills dir. The catalog is the source
// (real files of the skill's effective revision, write-on-change — see skills/materialize.js); a
// grant that names nothing in the catalog falls back to the pre-catalog host-folder copy so an
// un-imported folder keeps working. Managed copies whose grant ended are pruned; a project-owned
// folder of the same name is preserved only for callers that opt out of authoritative mirroring.
// `containRoot`: the trusted folder `skillsDir` lies in when a component between them is writable
// by a container (a run plugin under the artifact dir): the host-folder copy below is contained in
// it (safe-fs.js), so a component swapped for a link never redirects the copy onto the host.
// `workspaceRoot`: the conversation's folder, when `skillsDir` is its `.claude/skills` — an entry
// moved aside that is a link out of it is removed instead of archived (workspace-backup.js).
export async function enableSkills(skillsDir, skillNames, { authoritative = false, backupDir = "", recordMaterializationTime = true, generatedProtocolsFromWorkspace = false, containRoot = "", workspaceRoot = "" } = {}) {
  const contain = containRoot || skillsDir;
  const sources = skillSourceDirs();
  // Defense at the filesystem sink: web writes and run-time grant resolution already normalize
  // names, but legacy/manual config and direct callers must not turn a grant into `../` traversal.
  // A grant stored under a renamed bundled skill's OLD name resolves to the new one, so an
  // existing channel keeps the skill it was granted without an admin re-granting it.
  const reserved = new Set(["gateway-usage", "channel-memory"]);
  const grantNames = sanitizeSkillGrantNames(skillNames).map((n) => RENAMED_MANAGED_SKILLS[n] || n)
    .filter((name) => !authoritative || !reserved.has(name.toLowerCase()));
  // Dependencies (`requires:` in a catalog skill's frontmatter) are resolved HERE, at every
  // materialization, not only when a grant is written: a dependency that was still awaiting
  // review when the grant was made arrives the moment it is approved. Unknown names pass through
  // untouched for the host-folder fallback below.
  let safeSkillNames = grantNames;
  try {
    const { names, profile } = withDependencies(grantNames);
    // Dependencies that cannot be materialized yet (awaiting review, tombstoned, not in the
    // catalog) still go through the loop below so they are REPORTED as missing, never dropped.
    const pending = [
      ...profile.staged.map((e) => e.slug),
      ...profile.removed.map((e) => e.slug),
      ...profile.missingDependencies.map((m) => m.slug),
    ];
    safeSkillNames = [...new Set([...names, ...pending])];
  } catch {
    /* catalog unavailable — materialize the grants as given */
  }
  const enabled = [];
  // A run plugin must get these generated protocols from its own workspace. A catalog or host
  // folder copy can be stale or belong to another channel, so report the dependency as missing
  // until materializePlugin has verified and copied the workspace source.
  const missing = generatedProtocolsFromWorkspace ? safeSkillNames.filter((name) => reserved.has(name.toLowerCase())) : [];
  const states = {};

  for (const name of safeSkillNames) {
    if ((authoritative || generatedProtocolsFromWorkspace) && reserved.has(name.toLowerCase())) continue;
    let result;
    try {
      result = await materializeSkill(skillsDir, name, { authoritative, backupDir, recordMaterializationTime, workspaceRoot });
    } catch (err) {
      if (authoritative) throw new Error(`Could not synchronize skill "${name}": ${err?.message || err}`, { cause: err });
      result = { state: "error", slug: name, error: err?.message || String(err) };
    }
    states[name] = result.state;
    if (result.state === "written" || result.state === "unchanged" || result.state === "project") {
      enabled.push(result.slug);
      continue;
    }
    if (result.state === "staged" || result.state === "removed") {
      missing.push(name);
      continue;
    }
    // Not in the catalog (or the catalog failed): the original host-folder copy path.
    const dest = path.join(skillsDir, name);
    if (!authoritative && await exists(dest)) {
      // A real granted skill wins over a library stub of the same name — replace the stub with it.
      if (!(await isLibraryStub(dest))) {
        enabled.push(name);
        continue;
      }
      await removeWithin(contain, path.relative(contain, dest));
    }
    let copied = false;
    for (const dir of sources) {
      const src = path.join(dir, name);
      if (path.resolve(src) !== path.resolve(dest) && await exists(src)) {
        if (authoritative && (await realpath(src)) === (await realpath(dest).catch(() => path.resolve(dest)))) continue;
        if (authoritative) {
          // A legacy grant may name a parent folder instead of a skill. Leave its source
          // and grant intact; the per-run artifacts report the missing manifest. Do not
          // materialize its children or abort before that warning can reach the reply.
          const manifest = await lstat(path.join(src, "SKILL.md")).catch((error) => {
            if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
            throw error;
          });
          if (!manifest?.isFile()) break;
          const files = normalizeSkillFiles(await readSkillDirectory(src));
          const hash = hashSkillFiles(files);
          const revision = { id: `host:${hash}`, contentHash: hash, revisionNo: 1, version: "" };
          const fallback = await materializeSkill(skillsDir, name, {
            authoritative, backupDir, recordMaterializationTime, workspaceRoot, lookup: () => ({ slug: name }), bundleFor: () => ({ revision, files }),
          });
          states[name] = fallback.state;
          enabled.push(name);
          copied = true;
          break;
        }
        // The user's skills are often symlinks into an available_skills/ store, so the skill
        // folder itself is resolved and its real content copied (no broken relative links). A
        // symlink INSIDE the skill is followed only while it stays inside that skill's real root:
        // one pointing anywhere else on the host is skipped with a warning, never copied into a
        // folder the channel's container can read.
        await copyTreeContained(src, skillsDir, [name], {
          root: contain,
          onSkip: (rel) => console.warn(`[skills] ${name}: skipped symlink ${rel} in host skill folder ${src} — its target is outside the skill folder (or missing), so it is not copied`),
        });
        await writeNoFollowWithin(contain, path.join(path.relative(contain, dest), MANAGED_SKILL_MARKER), "gateway-owned\n");
        enabled.push(name);
        copied = true;
        break;
      }
    }
    if (!copied) missing.push(name);
  }

  // Revoke stale grants. Authoritative workspaces archive unmarked local entries; other callers
  // remove only copies bearing our marker. Reserved injected protocols are managed separately.
  // Runs AFTER materialization so a skill whose catalog slug differs from its grant name (a name
  // grant resolving to a slug) is kept under the slug it was written to.
  // The archived entries that were skills come back as `displaced` (skills/displaced.ts), so the
  // turn can say they were moved instead of letting them vanish silently.
  const archived = [];
  await pruneManagedSkills(skillsDir, authoritative ? [...enabled, ...reserved] : enabled, { authoritative, backupDir, workspaceRoot, onArchived: (entry) => archived.push(entry) });
  const displaced = archived.length ? await displacedSkillsOf(archived) : [];
  return { enabled, missing, states, displaced };
}
