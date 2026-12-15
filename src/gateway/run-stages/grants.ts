// Stages 22 and 23 of a turn: the run's own grant artifacts (its skills, its private settings
// copy) and the preambles a fresh session's first prompt leads with, with the skills this turn
// offers (what a resumed session is compared with, ../skills/session-offers.ts).
import path from "node:path";
import { fallbackTargets, engineSupports } from "../../engines/registry.js";
import { isEngineEnabled } from "../../config/settings.js";
import { isChannelEngineApproved } from "../channel-engines.js";
import { createRunGrantArtifacts } from "../run-grant-artifacts.js";
import { skippedSkillGrantsWarning } from "../access-grants.js";
import { skillGrantLists, stableUserSkillPlugin } from "../skill-grant-lists.ts";
import { memorySnapshotPrefix } from "../channel-memory.js";
import { linkedWorkspaceGuidePreamble } from "../guide.js";
import { displacedSkillPreamble, displacedSkillWarning } from "../skills/displaced.ts";
import { turnSkillOffer } from "../skills/session-offers.ts";
import { approvalDecisionNote } from "../approval-decision-notes.ts";
import type { AfterGrants, AfterPosture, GrantsFacts, PreambleFacts, Untyped } from "./types.ts";

export async function prepareGrantArtifacts(ctx: AfterPosture): Promise<GrantsFacts> {
  const { authorId, entry, meta, channelMeta, runGrants, engine, target, cwd, clean, userSkills, customMcps, dangerouslySkip, homeGuarded, sharedRunSettingsFile, licenseWarning, displacedSkills } = ctx;
  // Every Claude run gets a private settings copy because its explicit skill plugin lives under
  // the otherwise read-denied runtime root and needs one narrow read allowance.
  //
  // Provisioned for the whole FAILOVER ROUTE rather than just the primary engine, for the same
  // reason as the MCP config above: the fallback harness is chosen long after this point, and
  // Codex declares no settings file at all — so a Codex-primary turn that fell over to Claude used
  // to spawn with no --settings, losing the channel lockdown and the plugin read allowance. The
  // file is content-addressed and shared, so provisioning one this turn never uses costs nothing.
  const needsClaudeSettings = [engine, ...fallbackTargets(engine).filter((id: string) => isEngineEnabled(id) && isChannelEngineApproved(channelMeta, id))]
    .some((id: string) => engineSupports(id, "settingsFile"));
  const grantArtifacts: Record<string, any> = await (createRunGrantArtifacts as Untyped)({
    slug: entry.slug,
    meta,
    userSkills,
    // A department person's user-only skills that anyone here could read anyway are published
    // content-addressed, so their Claude turns stay warm (skill-grant-lists.ts).
    stableUserSkills: stableUserSkillPlugin(runGrants, userSkills as string[]),
    sharedSkills: skillGrantLists(runGrants, { clean }).sharedSkills,
    // Gateway-generated operating skills remain part of every Slack turn, including clean mode;
    // clean only removes org/channel/user/library grants and MCPs. The artifact copier imports
    // fixed gateway-usage/channel-memory names from this directory, never arbitrary project skills.
    workspaceSkillsDir: path.join(cwd, ".claude", "skills"),
    // Channel-owned custom agents. `--setting-sources ""` hides `.claude/agents` from the CLI, so
    // the plugin is the only delivery path that keeps them working (see materializePlugin).
    workspaceAgentsDir: path.join(cwd, ".claude", "agents"),
    needsClaudeSettings,
    // This run's custom MCP connections must be on the Claude lockdown's server allowlist, or the
    // CLI drops them before connecting (src/gateway/custom-mcps.js). Per run: the personal ones
    // belong to this author only. Every custom server uses a relay bridge matched by name,
    // including host turns; query credentials must never reach a settings artifact.
    customMcpServers: Object.keys(customMcps).map((name) => ({ name })),
    allowBypass: dangerouslySkip,
    homeGuard: homeGuarded,
    // Decides both WHERE the artifacts land and WHICH of them exist: an isolated runtime gets no
    // host plumbing of any kind — everything lands under the channel's mounted artifact dir.
    target,
  });
  // The channel folder's shared file is NOT guarded, so a guarded run may never fall back to it.
  if (homeGuarded && needsClaudeSettings && !grantArtifacts.settingsFile) throw new Error("this channel mounts the operator home but no home-guard settings were generated; refusing to run a non-admin turn unguarded");
  const runSettingsFile = grantArtifacts.settingsFile || sharedRunSettingsFile;
  const skillWarning = grantArtifacts.missingSkills.length
    ? `⚠️ Some granted skills could not be loaded: ${grantArtifacts.missingSkills.map((name: string) => grantArtifacts.invalidSkillFolders.includes(name) ? `${name} (skill folder has no regular SKILL.md)` : name).join(", ")}. Continuing with the available skills.\n\n`
    : "";
  // A stored personal grant naming someone else's personal skill is skipped, not fatal
  // (access-grants.js); the person is told which one so an admin can clean it up.
  const skippedGrantWarning = clean ? "" : skippedSkillGrantsWarning(runGrants.skippedSkills);
  if (runGrants.skippedSkills.length) console.warn(`[gateway] skipped personal skill grants for ${authorId || "(no author)"}: ${runGrants.skippedSkills.map((entry: { name: string; tier: string }) => `${entry.name} (${entry.tier})`).join(", ")}`);
  // The orchestrator appends what bringing the runtime up had to do about a full container
  // (process-limit.js). A skill written straight into the workspace and moved aside before this
  // turn is said once, here (skills/displaced.ts).
  const runWarning = licenseWarning + skippedGrantWarning + skillWarning + displacedSkillWarning(displacedSkills);
  const grantFingerprint = JSON.stringify({
    allowedMcps: clean ? [] : runGrants.effective.allowedMcps,
    userSkills,
  });
  return { needsClaudeSettings, grantArtifacts, runSettingsFile, skillWarning, skippedGrantWarning, runWarning, grantFingerprint };
}

export async function resolvePreambles(ctx: AfterGrants): Promise<PreambleFacts> {
  const { meta, target, cwd, displacedSkills, authorId, untrustedPrincipal, runGrants, clean, userSkills, entry, threadKey } = ctx;
  // Recall at session start (Hermes' frozen-snapshot pattern): a FRESH session — first turn of a
  // thread, a heal, a cross-engine fallback — gets the channel's memory index in front of its
  // first message; a resumed session already carries it in its history. Empty when memory is off
  // for this run (clean mode included) or the channel has saved nothing yet.
  const memoryPrefix = await memorySnapshotPrefix(cwd, meta);
  const linkedGuidePrefix = await linkedWorkspaceGuidePreamble(meta, target);
  // Unlike the memory catalog, this note rides every attempt of THIS turn, resumed sessions and
  // takeovers included: the agent must know a moved skill can be saved from the moved copy.
  const displacedSkillPrefix = displacedSkillPreamble(displacedSkills);
  // The skills this turn offers its author. Each attempt that continues an existing session
  // compares them with what that session was offered before and names what was withdrawn
  // (run-attempts/attempt.ts); an author whose rank was never authenticated owns no personal grants.
  const skillOffer = turnSkillOffer({
    authorId: untrustedPrincipal || ctx.projectAudience ? "" : authorId,
    sharedSkills: skillGrantLists(runGrants, { clean }).sharedSkills,
    userSkills,
    threadSkills: runGrants?.thread?.skills || [],
    clean,
  });
  // What people decided on the approval cards this thread's session asked for since it last heard
  // (../approval-decision-notes.ts). Read once for the turn, so every attempt of it (a retry, a
  // takeover) carries the same block; marked told when the first attempt starts.
  // Stored approval rows are keyed by chat thread and can include a private action's raw
  // result. Only the delivered chat answer may carry that outcome into a shared transcript.
  const approvalDecisions = ctx.sessionAudience ? { text: "", ids: [] } : approvalDecisionNote(entry.slug, threadKey);
  return { memoryPrefix, linkedGuidePrefix, displacedSkillPrefix, skillOffer, approvalDecisions };
}
