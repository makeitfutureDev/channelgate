// Skills tools for the gateway control MCP server: what is active in this conversation, the
// catalog, templates, personal and channel grants, authoring, proposals, usage, and (admins)
// sources, organization grants and publishing. Registered via register(server, ctx).
//
// Who may change what (operator decision 2026-09-27): a PERSONAL skill is its author's, a CHANNEL
// skill (one in a channel's own section) and the channel's skill set are its members', and
// neither needs anyone's approval — no card, the change is announced in the reply instead. Admins
// moderate only the ORGANIZATION tier: an admin creates and edits shared library skills directly;
// anyone else's organization request becomes a channel skill here plus a proposal an admin
// decides. Deleting a skill from the whole catalog is an admin's call too (a member's "delete"
// deactivates it in their conversation). A skill whose source this gateway cannot write to is
// never edited in place: it is extended with a companion skill. The organization-wide admin tools
// (org grants, governance, sources, proposal decisions) keep their control-plane card.
import { z } from "zod";
import { readFileSync } from "node:fs";
import { getUser, isApproved, getChannelMeta, getChannelEntry } from "../../config/store.js";
import { isAdminAuthorNow } from "../../gateway/principal.ts";
import { getOrgAccessGrants, getSkillsContextWarnTokens, getSkillsPublish, getEngine, getPublicUrl } from "../../config/settings.js";
import { createUserAccessToken, listUserAccessTokens, revokeUserAccessToken } from "../../gateway/skills/tokens.js";
import { announceCredential, credentialOriginRefusal, CREDENTIAL_NOTICE_MISSING, relayToPerson } from "../../gateway/credential-tools.ts";
import { isForeignPersonalSkill, resolveAccessGrants, resolveRunAccessGrants } from "../../gateway/access-grants.js";
import { getSkill, listSkills, listCategories, skillBundle, revisionFile, listProposals, getProposal, listSources, addSource, updateSource, removeSource, excludeSkill, restoreSkill, effectiveRevisionFor, listRevisions, usageCountsBySlug, setSkillDiscoverable, getTemplate, SOURCE_KINDS, SOURCE_MODES } from "../../gateway/skills/catalog.js";
import { resolveSkillProfile, checkCompatibility, skillGrantContextChange } from "../../gateway/skills/resolve.js";
import { listTemplateSummaries, previewTemplate, assignTemplateToChannel, withTemplateSkills, templateOfMeta, channelScopedSkills } from "../../gateway/skills/templates.js";
import { skillUsageReport, formatSkillUsageReport } from "../../gateway/skills/usage.js";
import { fileToApi } from "../../gateway/skills/files.js";
import { listDisplacedSkills, readDisplacedSkill } from "../../gateway/skills/displaced.ts";
import { conversationSkillBackupDirs } from "../../gateway/folders.js";
import {
  createLocalSkill,
  updateLocalSkill,
  skillEditability,
  skillTier,
  addSkillsToTemplate,
  removeSkillsFromTemplate,
  deleteOwnSkill,
  grantSkillsToChannel,
  revokeSkillsFromChannel,
  grantSkillsToUser,
  revokeSkillsFromUser,
  grantSkillsToOrg,
  validateSkillGovernanceChange,
  revokeSkillsFromOrg,
  proposeSkillChange,
  proposalDecider,
  decideSkillProposal,
  describeOwner,
  canSeeSkill,
  moveSkillScope,
} from "../../gateway/skills/authoring.js";
import { publishRevision, publishTarget } from "../../gateway/skills/publish.js";
import { USE_SKILL_TOOL, skillSwapReply, setSkillModelFrontmatter, skillModelPreference } from "../../gateway/skill-runtime.js";
import { syncOneSource, runScheduledSkillSync } from "../../gateway/skills/index.js";
// A conversation's granted skills and its skill template are policy: they decide what loads into
// every future run here. The admin UI's grant/revoke/template routes already wrote these rows; the
// chat path wrote nothing at all until now.
import { logEvent } from "../../util/logger.js";
import { auditSkillGovernance } from "../../gateway/skills/governance-audit.ts";
import { patchSkillRoi, getSkillRoi, getDefaultRoiRate, roiMinutes, roiRate, ROI_MAX_MINUTES, ROI_MAX_RATE } from "../../gateway/roi.js";
import { audience } from "../tool-audience.ts";
import { DepartmentError, departmentSkillsAuthority, departmentSkillsOf, departmentsOf, getDepartment, listDepartments, managedDepartments, setDepartmentSkills } from "../../gateway/departments.ts";
import { personalGrantsInForce } from "../../gateway/skills/grants-in-force.ts";
import { isPersonMessageOrigin, originFacts } from "../../gateway/origins.ts";
import { actionTool } from "../tool-actions.ts";
import { retiredMentionsWarning, retiredToolMentions } from "../tool-names.ts";

const MAX_TEXT = 12000;
const FILE_INPUT = z.object({
  path: z.string().describe("Path inside the skill folder, e.g. SKILL.md or references/ids.md"),
  content: z.string().describe("File content (text), or base64 when encoding is base64"),
  encoding: z.enum(["utf8", "base64"]).optional(),
});

// A skill whose files still name a retired gateway tool (../tool-names.ts) is saved as given, and
// the answer says so in one line: an agent following it would be refused. "" when it names none.
function retiredNamesLine(files = []) {
  const body = files.map((file) => {
    const content = String(file?.content ?? "");
    return file?.encoding === "base64" ? Buffer.from(content, "base64").toString("utf8") : content;
  }).join("\n");
  const warning = retiredMentionsWarning(retiredToolMentions(body), "This skill");
  return warning ? `\n${warning}` : "";
}

// The optional `model` argument of skill `create` / `update`: write (or clear, with "") the
// `model:` frontmatter key of the skill's SKILL.md so the author never hand-edits YAML. The file
// comes from the call when it carries one, otherwise from the skill's current revision (an update
// that changes only the model). Returns the files to store; throws when there is no SKILL.md to
// edit or the model is one no engine recognizes.
function withModelFrontmatter(files, model, skill = null) {
  if (model === undefined || model === null) return files;
  const index = files.findIndex((f) => f?.path === "SKILL.md");
  let current = "";
  if (index >= 0) {
    const f = files[index];
    current = f.encoding === "base64" ? Buffer.from(String(f.content || ""), "base64").toString("utf8") : String(f.content ?? "");
  } else if (skill) {
    const revision = effectiveRevisionFor(skill);
    const stored = revision ? revisionFile(revision.id, "SKILL.md") : null;
    if (!stored) throw new Error("this skill has no SKILL.md to set a model on");
    current = Buffer.from(stored.content).toString("utf8");
  } else {
    throw new Error("files must include SKILL.md when a model is given");
  }
  const next = { path: "SKILL.md", content: setSkillModelFrontmatter(current, model), encoding: "utf8" };
  return index >= 0 ? files.map((f, i) => (i === index ? next : f)) : [...files, next];
}

// The optional ROI inputs of skill `create` / `update` (src/gateway/roi.js): minutes one
// successful use saves and the hourly rate of that work, the same organization-wide record the
// ROI board edits. Omitted keeps the stored value, 0 clears it.
const ROI_INPUT = {
  roi_minutes_saved: z.number().min(0).max(ROI_MAX_MINUTES).optional().describe("ROI: minutes of manual work ONE successful use of this skill saves (ask the user before creating the skill). 0 clears it; omit to keep the stored value."),
  roi_hourly_rate: z.number().min(0).max(ROI_MAX_RATE).optional().describe("ROI: hourly rate in US dollars of the work the skill saves. 0 (or omitted on create) uses the gateway's default rate; omit on update to keep the stored value."),
};
const roiGiven = (a) => a.roi_minutes_saved !== undefined || a.roi_hourly_rate !== undefined;
// Validate before anything is written (`create` must not create a skill and then refuse).
const roiCheck = (a) => { if (a.roi_minutes_saved !== undefined) roiMinutes(a.roi_minutes_saved); if (a.roi_hourly_rate !== undefined) roiRate(a.roi_hourly_rate); };

function roiDescription({ minutes, rate }) {
  if (!(minutes > 0) && !(rate > 0)) return "not set";
  const fallback = getDefaultRoiRate();
  const rateText = rate > 0 ? `$${rate}/h` : fallback > 0 ? `the gateway default rate ($${fallback}/h)` : "no hourly rate yet (the gateway has no default rate)";
  return minutes > 0 ? `saves ${minutes} min per use at ${rateText}` : `hourly rate $${rate}/h, minutes saved per use not set`;
}

async function applySkillRoi(skillSlug, args, by) {
  const stored = patchSkillRoi(skillSlug, { minutes: args.roi_minutes_saved, rate: args.roi_hourly_rate }, by);
  await logEvent("skill_roi_set", { skill: skillSlug, by: String(by || "").slice(0, 64), minutes: stored.minutes, rate: stored.rate, via: "mcp" }).catch(() => {});
  return `\nROI: ${roiDescription(stored)}.`;
}

function packageVersion() {
  try {
    return JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")).version || "";
  } catch {
    return "";
  }
}

function clipText(s, n = MAX_TEXT) {
  const str = String(s ?? "");
  return str.length > n ? `${str.slice(0, n)}\n… (${str.length - n} more characters)` : str;
}

function skillLine(skill, { detail = true } = {}) {
  const bits = [];
  if (skill.version) bits.push(`v${skill.version}`);
  if (skill.category) bits.push(skill.category);
  const preferred = skillModelPreference(skill);
  if (preferred) bits.push(`prefers ${preferred.model}`);
  bits.push(skill.ownerKind === "git" ? "synced" : skill.ownerKind === "local" ? "gateway-owned" : skill.ownerKind);
  if (skill.visibility === "personal") bits.push("personal");
  const desc = skill.description ? ` — ${skill.description.length > 140 ? `${skill.description.slice(0, 137)}…` : skill.description}` : "";
  return `• \`${skill.slug}\`${detail ? ` (${bits.join(", ")})` : ""}${desc}`;
}

// Dependencies a grant pulls in are NOT grants of that tier: name them as what they are so this
// reads the same way skill_grants `show` will ("required by …").
function dependencyLine(deps) {
  if (!deps?.length) return "";
  return `\nLoading with them as dependencies (not grants of their own, so they leave with the skill that needs them): ${deps.map((d) => `\`${d.slug}\`${d.requiredBy?.length ? ` (required by ${d.requiredBy.join(", ")})` : ""}`).join(", ")}`;
}

// Something asked to be removed that is no grant here at all — it loads because another skill
// requires it, and it goes when that skill goes.
function stillRequiredLine(entries) {
  if (!entries?.length) return "";
  return `\nNot a grant here, so nothing to remove: ${entries.map((e) => `\`${e.slug}\` loads because ${e.requiredBy.join(" and ")} requires it`).join("; ")}.`;
}

function publishLine(p) {
  if (!p) return "";
  if (p.published) return `\nPublished to ${p.repo}@${p.branch} under ${p.path}${p.adopted ? " (now owned by that source)" : ""}.`;
  if (p.failed) return `\n⚠️ Git publishing failed: ${p.reason}`;
  return "";
}

// The HTTP run API principal ranks as an admin (its key is an admin credential), but it is not a
// person: it has no personal grants and cannot own a personal skill (or a personal skill token).
// A run the gateway did not vouch for (ctxFromClaims `unvouchedPrincipal`) names a person who
// did not write the turn: that person's rank and approval are not its own. The control server
// does not register these tools for it; this is the second refusal behind that.
function authorChecks(ctx) {
  const { createdBy } = ctx;
  const isAdminUser = async () => Boolean(createdBy) && !ctx.unvouchedPrincipal && (await isAdminAuthorNow(createdBy));
  const approvedAuthor = async () => Boolean(createdBy) && !ctx.unvouchedPrincipal && ((await isAdminUser()) || (await isApproved(createdBy)));
  const personalAuthor = async () => !ctx.apiPrincipal && (await approvedAuthor());
  return { isAdminUser, approvedAuthor, personalAuthor };
}

export function register(server, ctx) {
  const { channelId, slug, createdBy, text, requireAdmin, requireManage, loadMeta, threadKey, daemon } = ctx;
  // This tool server as a door of the skill governance record (src/gateway/skills/governance-audit.ts).
  const toolDoor = () => ({ author: createdBy, source: "gateway-mcp", channel: channelId, slug });

  // ── Model-specific skills (src/gateway/skill-runtime.js) ─────────────────────────────────
  // The explicit "I am now following this skill" signal. A materialized skill that declares a
  // preferred model carries one line asking for this call; the LIVE TURN (found by this
  // capability's thread key) decides, so reading a skill never switches anything.
  server.registerTool(
    "use_skill", // USE_SKILL_TOOL — spelled out so the registered-vs-catalog tripwire can read it
    audience("everyone", {
      description:
        "Call this when you START FOLLOWING a skill whose SKILL.md asks for it (skills that declare a preferred " +
        "model). Not for reading or comparing skills. The gateway decides how to honor the skill's preferred " +
        "engine/model for THIS turn and answers with exactly what to do next: continue as you are, stop so the " +
        "same session is resumed on the preferred model, or delegate to a background agent on the other engine. " +
        "Follow the reply literally.",
      inputSchema: { name: z.string().describe("The skill's name/slug exactly as its SKILL.md states it") },
    }),
    async ({ name }) => {
      if (!slug || !threadKey) return text("No live conversation context — continue with the current model.");
      if (!daemon?.available?.("skill-swap")) return text("Skill model swapping is unavailable right now — continue with the current model.");
      try {
        const data = await daemon.call("skill-swap", { slug, threadKey, name: String(name || "").slice(0, 200) }, { timeoutMs: 15_000 });
        if (!data?.ok) return text(`Couldn't evaluate the skill's preferred model (${data?.error || "unknown error"}) — continue with the current model.`);
        return text(data.decision?.reply || skillSwapReply(data.decision));
      } catch (error) {
        return text(`Couldn't evaluate the skill's preferred model (${error.message}) — continue with the current model.`);
      }
    }
  );
  // Anyone this conversation admits may change ITS skills (the handler re-checks the verified
  // author against the channel's access policy; the run itself was already authorized).
  const memberHere = async () => (ctx.requireChannelAccess ? ctx.requireChannelAccess() : requireManage());
  const ANNOUNCE = "Mention this skill change in your reply so the conversation sees it.";
  // Is this conversation the channel that owns a proposal's skill, and may the author act for it?
  // The same test skill `update` applies to a channel skill.
  const decidesHere = async (proposal) => {
    const decider = proposalDecider(proposal);
    if (decider.tier !== "channel") return false;
    return decider.channelId === ((await loadMeta())?.channelId || channelId) && (await approvedAuthor()) && (await memberHere());
  };

  // Who the author is here: a person, an approved one, one with a personal scope (authorChecks).
  const { isAdminUser, approvedAuthor, personalAuthor } = authorChecks(ctx);
  // What the author's departments give them (gateway/departments.ts), read live: only for a person
  // the gateway vouched for, never the HTTP API principal (the same rule as personal grants).
  const NO_DEPARTMENT_SKILLS = { active: [], available: [] };
  const vouchedPerson = () => Boolean(createdBy) && !ctx.apiPrincipal && !ctx.unvouchedPrincipal;
  const myDepartmentSkills = async () => (vouchedPerson() ? departmentSkillsOf(createdBy) : NO_DEPARTMENT_SKILLS);
  const lower = (value) => String(value).toLowerCase();
  // Which catalog skills the author may see, read ONCE per tool call (the departments included)
  // and asked per skill with `see`:
  //   shared  what this conversation has: the organization and channel (with its template) tiers.
  //           Every decision about what OTHER people receive — adding to this conversation,
  //           moving a skill to a channel, editing, publishing, deleting — is judged on this and
  //           the author's rank alone, never on what the author holds for themself, so a skill a
  //           department shows its people (always active or available) never leaves that way.
  //   own     `shared` plus the author's personal grants in force now (gateway/skills/
  //           grants-in-force.ts: a grant made through a department's availability that no
  //           department offers any more is not) and their departments' always active skills;
  //   available  hidden skills their departments let them switch on.
  // `see(key, { forMe: true })` is the author's own reading and choosing (list, info, file, scope
  // `personal`); without it, the conversation's.
  const skillSight = async () => {
    const admin = await isAdminUser();
    const stored = (await loadMeta()) || {};
    const shared = new Set(resolveAccessGrants({ organization: getOrgAccessGrants(), channel: withTemplateSkills(stored) }).skills.map(lower));
    const personal = vouchedPerson() ? await personalGrantsInForce(createdBy, { isAdmin: admin }) : { inForce: [], departments: NO_DEPARTMENT_SKILLS };
    const own = new Set([...shared, ...personal.inForce.map(lower), ...personal.departments.active.map((grant) => lower(grant.name))]);
    const available = new Set(personal.departments.available.map((grant) => lower(grant.name)));
    const see = (key, { forMe = false } = {}) => {
      const skill = getSkill(key);
      if (!skill) return null;
      const slugKey = lower(skill.slug);
      return canSeeSkill(skill, { userId: createdBy, isAdmin: admin, active: forMe ? own.has(slugKey) : shared.has(slugKey), available: forMe && available.has(slugKey) }) ? skill : null;
    };
    return { admin, shared, own, available, see };
  };
  const visibleSkill = async (key, options) => (await skillSight()).see(key, options);

  // The conversation's profile: organization + channel grants (durable) plus the requester's own.
  const channelProfile = async () => {
    const stored = (await loadMeta()) || {};
    const meta = withTemplateSkills(stored);
    const template = templateOfMeta(stored);
    const user = createdBy ? (await getUser(createdBy)) || {} : {};
    // The same resolution a run uses, so personal skills that would be skipped are not shown active.
    const { shared, effective, skippedSkills, department } = await resolveRunAccessGrants({ organization: getOrgAccessGrants(), channel: meta, authorId: createdBy, loadUser: async () => user, loadDepartmentSkills: myDepartmentSkills, lookupSkill: getSkill });
    const warnTokens = getSkillsContextWarnTokens();
    return {
      meta,
      template,
      user,
      shared,
      effective,
      skippedSkills,
      // Skill (lower-case) → the names of the author's departments that make it always active.
      departmentSkills: new Map((department?.sources || []).map((source) => [source.name.toLowerCase(), source.departments.map((entry) => entry.name)])),
      profile: resolveSkillProfile(effective.skills, { warnTokens }),
      sharedProfile: resolveSkillProfile(shared.skills, { warnTokens }),
      orgSkills: new Set((getOrgAccessGrants().skills || []).map((s) => String(s).toLowerCase())),
      channelSkills: new Set((stored.skills || []).map((s) => String(s).toLowerCase())),
      sectionSkills: new Set(channelScopedSkills(stored.channelId).map((s) => s.toLowerCase())),
      templateSkills: new Set(template ? (meta.skills || []).filter((s) => !(stored.skills || []).some((o) => String(o).toLowerCase() === String(s).toLowerCase()) && !channelScopedSkills(stored.channelId).some((o) => o.toLowerCase() === String(s).toLowerCase())).map((s) => String(s).toLowerCase()) : []),
      channelId: stored.channelId || "",
    };
  };

  // ── The catalog and grants: skill_catalog and skill_grants (src/mcp/tool-actions.ts) ──────
  // Each action's handler is the body of the tool it replaced (the old names are retired:
  // src/mcp/tool-names.ts), and still checks who the author is itself.

  const listSkillsAction = async ({ query = "", category = "", source = "", limit = 60 }) => {
    const sight = await skillSight();
    const admin = sight.admin;
    // What the author may see for themself: hidden skills they hold in force, or that one of their
    // departments makes always active or available, are theirs to find.
    const active = new Set([...sight.own, ...sight.available]);
    const sourceRow = source ? listSources().find((s) => String(s.id) === source || s.label.toLowerCase() === source.toLowerCase()) : null;
    if (source && !sourceRow) return text(`No skill source named "${source}".`);
    const usage = usageCountsBySlug({ since: new Date(Date.now() - 30 * 86400000).toISOString() });
    const matching = listSkills({ query, category, sourceId: sourceRow?.id ?? null, viewer: admin ? "*" : createdBy || "" })
      .filter((s) => admin || s.discoverable || active.has(s.slug.toLowerCase()))
      .sort((a, b) => (usage.get(b.slug.toLowerCase())?.total || 0) - (usage.get(a.slug.toLowerCase())?.total || 0) || a.slug.localeCompare(b.slug));
    const skills = matching.slice(0, limit);
    // An unfiltered list is how "show the skills here" is usually asked: it leads with what is
    // active in this conversation (exactly the slugs skill_grants `show` lists for this caller),
    // so a page ordered by catalog-wide usage cannot leave one of them out.
    const filtered = Boolean(query || category || source);
    const here = filtered ? null : (await channelProfile()).profile.active.map((entry) => entry.slug);
    const hereLine = here === null ? "" : here.length
      ? `Active in this conversation (${here.length}): ${here.map((s) => `\`${s}\``).join(", ")}. Tiers and details: skill_grants action \`show\`.\n\n`
      : "No skills are active in this conversation (skill_grants action `show`).\n\n";
    if (!skills.length) return text(`${hereLine}${filtered ? "No catalog skill matches that." : "The catalog is empty — an admin adds sources or skills in the admin UI under Skills, or create one here with skill action `create`."}`);
    const cats = listCategories().slice(0, 12).map((c) => `${c.category} (${c.count})`).join(", ");
    const shown = matching.length > skills.length
      ? `Catalog: ${skills.length} of ${matching.length} skill(s)${query ? ` matching "${query}"` : ""}${category ? ` in ${category}` : ""}, most used first; ${matching.length - skills.length} more not shown — narrow with \`query\` or \`category\`, or raise \`limit\` (up to 200)`
      : `${skills.length} skill(s)${query ? ` matching "${query}"` : ""}${category ? ` in ${category}` : ""}`;
    return text(clipText(`${hereLine}${shown}:\n${skills.map((s) => skillLine(s)).join("\n")}${cats ? `\n\nCategories: ${cats}` : ""}\nRead one with skill_catalog action \`file\`; activate it here with skill_grants action \`add\` (scope \`channel\`) or for yourself (scope \`personal\`).`));
  };

  const skillInfoAction = async ({ skill: key }) => {
    const skill = await visibleSkill(key, { forMe: true });
    if (!skill) return text(`No catalog skill named "${key}". See skill_catalog action \`list\`.`);
    const rev = effectiveRevisionFor(skill);
    const revs = listRevisions(skill.id);
    const currentRev = revs.find((r) => r.id === skill.currentRevisionId);
    const files = rev ? skillBundle(skill).files.map((f) => f.path) : [];
    return text(clipText([
      `\`${skill.slug}\` — ${skill.name}${skill.deleted ? " (removed)" : ""}`,
      skill.description,
      `Owner: ${describeOwner(skill)} · visibility: ${skill.visibility} · category: ${skill.category || "—"} · version: ${skill.version || "—"} · tags: ${skill.tags.join(", ") || "—"} · preferred model: ${skillModelPreference(skill)?.model || "—"}`,
      `Requires: ${skill.requires.join(", ") || "—"}`,
      `ROI: ${roiDescription(getSkillRoi(skill.slug))}`,
      `Current revision: ${currentRev ? `#${currentRev.revisionNo}` : "none"}`,
      `Pin: ${skill.pinnedRevisionId == null ? "none (following current)" : skill.pinReason === "publication" ? "publication recovery — clears after successful publication" : skill.pinReason === "proposal" ? "approved source override — cleared only by an admin" : "manual or legacy — cleared only by an admin"}`,
      rev ? `Effective revision: #${rev.revisionNo}${skill.pinnedRevisionId ? " (pinned)" : ""} · ${files.length} file(s): ${files.join(", ")}${rev.publishedRef ? ` · published ${rev.publishedRef.slice(0, 7)}` : ""}` : `No approved revision yet${skill.stagedCount ? ` (${skill.stagedCount} staged for review)` : ""}.`,
      `Revisions: ${revs.map((r) => `#${r.revisionNo} ${r.status}${r.version ? ` v${r.version}` : ""}`).join(", ")}`,
    ].join("\n")));
  };

  const skillFileAction = async ({ skill: key, file = "SKILL.md" }) => {
    const skill = await visibleSkill(key, { forMe: true });
    if (!skill) return text(`No catalog skill named "${key}". See skill_catalog action \`list\`.`);
    const bundle = skillBundle(skill);
    if (!bundle) return text(`\`${skill.slug}\` has no approved revision yet${skill.stagedCount ? ` (${skill.stagedCount} staged for admin review)` : ""}.`);
    const f = revisionFile(bundle.revision.id, file);
    if (!f) return text(`\`${skill.slug}\` has no file "${file}". Files: ${bundle.files.map((x) => x.path).join(", ")}`);
    const api = fileToApi(f, { includeContent: true });
    if (api.encoding === "base64") return text(`${skill.slug}/${api.path} is binary (${api.contentType}, ${api.size} bytes).`);
    return text(clipText(`${skill.slug}/${api.path} (revision ${bundle.revision.revisionNo}${skill.pinnedRevisionId ? ", pinned" : ""}, ${describeOwner(skill)}):\n\n${api.content}`));
  };

  const skillUsageAction = async ({ days = 30 }) => {
    const { shared } = await channelProfile();
    const r = skillUsageReport({ channelSlug: slug, days, grants: shared.skills, includeAttribution: true });
    const entry = await getChannelEntry(channelId);
    const ids = [...new Set(r.attribution.rows.map((row) => row.userId).filter(Boolean))];
    const userNames = new Map(await Promise.all(ids.map(async (id) => [id, (await getUser(id))?.name || ""])));
    return text(clipText(formatSkillUsageReport(r, { conversationId: channelId, conversationName: entry?.name || "", userNames })));
  };

  actionTool(server, ctx, {
    name: "skill_catalog",
    header: "The governed skills catalog: search it, read a skill's metadata or files without granting it, and see this conversation's skill usage. Ordinary members see discoverable skills plus skills already active here; admins see all. What is active HERE: skill_grants action `show`.",
    actions: {
      list: {
        audience: "everyone",
        fields: { query: z.string().optional(), category: z.string().optional(), source: z.string().optional().describe("Source id or label"), limit: z.number().int().min(1).max(200).optional() },
        line: "search the catalog by slug, name, description, tags, category or source (`query`, `category`, `source`, `limit`)",
        handler: listSkillsAction,
      },
      info: {
        audience: "everyone",
        fields: { skill: z.string() },
        line: "one skill's metadata (`skill`): description, owner, version, revisions, files, dependencies, publication state — without the body",
        handler: skillInfoAction,
      },
      file: {
        audience: "everyone",
        fields: { skill: z.string(), file: z.string().optional() },
        line: "read a file of a skill (`skill`, `file`, default SKILL.md) — its effective revision — without granting it; binary files are described, not dumped",
        handler: skillFileAction,
      },
      usage: {
        audience: "everyone",
        fields: { days: z.number().int().min(1).max(365).optional() },
        line: "this conversation's skill usage over `days` (default 30): one total per skill, recorded user/channel attribution, exact time window, inferred-read provenance and granted skills never used; missing historical identities stay unknown",
        handler: skillUsageAction,
      },
    },
  });

  const showGrants = async ({ department: departmentKey } = {}) => {
    if (departmentKey !== undefined) return showDepartmentGrants(departmentKey);
    const { meta, template, profile, orgSkills, channelSkills, templateSkills, sectionSkills, departmentSkills, effective, skippedSkills } = await channelProfile();
    if (!effective.skills.length) return text("No skills are granted here yet. Any member can make it follow a template (skill_templates action `list`, then `apply`) or add skills by slug (skill_grants action `add`, scope `channel`); you can add skills for your own runs with scope `personal`.");
    const tier = (e) => {
      const k = e.slug.toLowerCase();
      if (e.via === "dependency") return `required by ${e.requiredBy.join(", ")}`;
      if (orgSkills.has(k)) return "organization";
      if (channelSkills.has(k)) return "added to this channel";
      if (sectionSkills.has(k)) return "this channel's section of the skills repository";
      if (templateSkills.has(k)) return `template ${template?.name || meta.skillTemplate}`;
      // Always active for you through your departments: yours only, never switched off by you.
      if (departmentSkills.has(k)) return `always active for you from your department${departmentSkills.get(k).length === 1 ? "" : "s"} ${departmentSkills.get(k).join(", ")}`;
      return "your personal grant";
    };
    const lines = profile.active.map((e) => `• \`${e.slug}\` — ${tier(e)}${e.revision?.version ? `, v${e.revision.version}` : ""}${skillModelPreference(e.skill) ? `, prefers ${skillModelPreference(e.skill).model}` : ""} (~${e.tokens} tokens)`);
    const extra = [];
    const skippedLabel = (s) => s.tier === "user" ? "your personal grant" : s.tier === "department" ? `from your department${(s.departments || []).length === 1 ? "" : "s"} ${(s.departments || []).map((d) => d.name).join(", ")}` : s.tier;
    const foreignSkips = skippedSkills.filter((s) => s.reason !== "department-unavailable");
    const lapsedSkips = skippedSkills.filter((s) => s.reason === "department-unavailable");
    if (foreignSkips.length) extra.push(`Not loaded — a personal skill loads only for its author: ${foreignSkips.map((s) => `\`${s.name}\` (${skippedLabel(s)}${s.dependency ? `, requires ${s.dependency}` : ""})`).join(", ")}. Remove it from that tier, or have the author make it an organization skill.`);
    if (lapsedSkips.length) extra.push(`Not loaded — you added ${lapsedSkips.length === 1 ? "it" : "them"} while one of your departments made ${lapsedSkips.length === 1 ? "it" : "them"} available, and none does now: ${lapsedSkips.map((s) => `\`${s.name}\``).join(", ")}. ${lapsedSkips.length === 1 ? "It loads" : "They load"} again if a department makes ${lapsedSkips.length === 1 ? "it" : "them"} available to you; skill_grants \`remove\` (scope \`personal\`) drops ${lapsedSkips.length === 1 ? "it" : "them"}.`);
    if (profile.unknown.length) extra.push(`Not in the catalog (materialized from a host folder if one exists): ${profile.unknown.map((s) => `\`${s}\``).join(", ")}`);
    if (profile.staged.length) extra.push(`Awaiting admin review, not active yet: ${profile.staged.map((s) => `\`${s.slug}\``).join(", ")}`);
    if (profile.removed.length) extra.push(`Removed from their source (tombstoned): ${profile.removed.map((s) => `\`${s.slug}\``).join(", ")}`);
    if (profile.missingDependencies.length) extra.push(`Missing dependencies: ${profile.missingDependencies.map((m) => `\`${m.slug}\` (for ${m.requiredBy})`).join(", ")}`);
    const engine = meta.engine || getEngine();
    const compat = profile.active.flatMap((e) => checkCompatibility(e.skill, { engine, platform: meta.platform || "", gatewayVersion: packageVersion(), mcpServers: (meta.allowedMcps || []).map((m) => m?.name).filter(Boolean) }));
    if (compat.length) extra.push(`Compatibility: ${compat.join("; ")}`);
    const cost = `Always-on context: ~${profile.contextTokens} tokens across ${profile.active.length} skill(s)${profile.contextTokens > profile.warnTokens ? ` — above the ${profile.warnTokens}-token soft cap; consider removing skills that never fire (skill_catalog action \`usage\`)` : ""}.`;
    const overlaps = profile.overlaps.length ? `\nOverlapping triggers: ${profile.overlaps.map((o) => `\`${o.a}\` ↔ \`${o.b}\``).join(", ")}` : "";
    const head = template ? `This channel follows the **${template.name}** template (${templateSkills.size} skill(s) from it; skill_grants \`add\` adds on top).\n` : "This channel follows no template (skill_templates action `apply` assigns one).\n";
    return text(clipText(`${head}${lines.join("\n")}\n\n${cost}${overlaps}${extra.length ? `\n\n${extra.join("\n")}` : ""}`));
  };

  // ── Department scope: a department's skills (gateway/departments.ts) ──────────────────────
  // Chosen by a current manager of that department or an organization admin, from a person's own
  // message: setDepartmentSkills checks that again, live, right before it writes. Always active
  // skills load in every run its people start, anywhere; available ones are theirs to switch on.
  const DEPARTMENT_PERSON_ONLY = "Department skills are chosen by a person — a manager of the department or an organization admin — from their own message.";
  const findDepartment = async (key) => {
    const wanted = String(key || "").trim();
    if (!wanted) return null;
    return (await listDepartments()).find((entry) => entry.id === wanted || entry.name.toLowerCase() === wanted.toLowerCase()) || null;
  };
  const departmentBy = () => ({ actor: createdBy, source: "gateway-mcp", userId: createdBy, via: "gateway-mcp" });
  const departmentSummary = (department) => `**${department.name}** — always active: ${department.activeSkills.map((s) => `\`${s}\``).join(", ") || "(none)"}; available: ${department.availableSkills.map((s) => `\`${s}\``).join(", ") || "(none)"}.`;
  // The department named, when the author may see its skills: its people, and its managers and admins.
  const openDepartment = async (key, { manage }) => {
    if (!createdBy || ctx.apiPrincipal || ctx.unvouchedPrincipal) return { refusal: DEPARTMENT_PERSON_ONLY };
    const department = await findDepartment(key);
    const mine = department ? (await departmentsOf(createdBy)).some((entry) => entry.id === department.id) : false;
    const authority = department ? await departmentSkillsAuthority(department.id, departmentBy()) : null;
    // A department the author may not see is answered like one that does not exist.
    if (!department || !(authority || (!manage && mine))) {
      const managed = await managedDepartments(createdBy);
      return { refusal: manage
        ? `You cannot choose skills for a department named "${String(key || "")}": only its managers and organization admins can.${managed.length ? ` You manage: ${managed.map((entry) => entry.name).join(", ")}.` : ""}`
        : `No department named "${String(key || "")}" that you are in or manage.` };
    }
    return { department };
  };
  const showDepartmentGrants = async (key) => {
    const opened = await openDepartment(key, { manage: false });
    if (opened.refusal) return text(opened.refusal);
    return text(`${departmentSummary(opened.department)}\nAlways active skills load in every run its people start, in any conversation; available ones they can switch on for themselves (scope \`personal\`).`);
  };
  // Changing a department's skills changes what every one of its people's runs load, so it is done
  // only from a turn a person's own message started (the run capability's signed origin,
  // gateway/origins.ts `personMessage`, as my_conversations `send` requires), by a person the
  // gateway vouched for. A schedule, a background agent or job, a loop, a continuation, a
  // diagnosis, a memory review, a voice call's task, a request sent from another conversation and
  // the run API are refused in words; reading a department's skills (`show`) stays open to them.
  const departmentChangeRefusal = () => {
    if (!vouchedPerson() || ctx.principalTrusted !== true) return DEPARTMENT_PERSON_ONLY;
    if (isPersonMessageOrigin(ctx.origin)) return "";
    const startedBy = originFacts(ctx.origin)?.startedBy;
    return `A department's skills change only when its manager or an organization admin asks for it in a message of their own. ${startedBy ? `This turn was started by ${startedBy}` : "This turn was not started by your own message"}, so nothing changed. Ask for it in a message of your own, or change it on the Activity page (Settings → Skills, the department's tab).`;
  };
  const changeDepartment = async ({ department: key, slugs, level }, adding) => {
    const refusal = departmentChangeRefusal();
    if (refusal) return text(`🚫 ${refusal}`);
    if (adding && level !== "active" && level !== "available") return text("Say how the department gets these skills: `level: \"active\"` (always active for its people, they cannot switch it off) or `level: \"available\"` (each person can switch it on for themselves).");
    const opened = await openDepartment(key, { manage: true });
    if (opened.refusal) return text(opened.refusal);
    const department = opened.department;
    const named = new Set(slugs.map((slug) => (getSkill(slug)?.slug || slug).toLowerCase()).concat(slugs.map((slug) => String(slug).toLowerCase())));
    const keep = (list) => list.filter((name) => !named.has(name.toLowerCase()));
    const next = { active: keep(department.activeSkills), available: keep(department.availableSkills) };
    if (adding) next[level].push(...slugs);
    try {
      const updated = await setDepartmentSkills(department.id, next, departmentBy());
      return text(`✅ ${departmentSummary(updated)}\nIts people get the change on their next message, in any conversation.`);
    } catch (error) {
      if (error instanceof DepartmentError) return text(`🚫 ${error.message}`);
      throw error;
    }
  };

  // Channel scope: any member of this conversation.
  const addChannelGrants = async ({ slugs }) => {
    if (!(await memberHere())) return text("Only people allowed in this conversation can change its skills.");
    const known = [];
    const unknown = [];
    // Judged on what this conversation already has (skillSight `shared`), never on the author's own.
    const sight = await skillSight();
    for (const s of slugs) {
      const skill = sight.see(s);
      if (skill && !skill.deleted && skill.visibility !== "personal") known.push(skill.slug);
      else unknown.push(s);
    }
    if (!known.length) return text(`None of those are grantable catalog skills: ${unknown.join(", ")}. See skill_catalog action \`list\` (personal skills are granted with scope \`personal\`).`);
    const { sharedProfile: beforeProfile } = await channelProfile();
    const r = await grantSkillsToChannel(slug, known);
    if (!r) return text("Channel isn't set up yet — send a normal message first.");
    // Same audit row the admin UI's grant route writes — the chat path used to change what every
    // future run here loads and leave nothing behind. Slugs only; a skill name is not a secret.
    if (r.added.length) await logEvent("skill_granted", { channel: channelId, slug, skills: r.added, author: createdBy });
    // Cost and warnings over the conversation's whole DURABLE tier (organization + template +
    // its own grants), not just the names this call stored: that is what every future run here
    // loads. The soft-cap warning was computed and thrown away, so the person who pushed the
    // channel over the cap was the one person who never heard about it.
    const { sharedProfile: profile } = await channelProfile();
    const { warnings } = skillGrantContextChange(beforeProfile, profile);
    const changed = [...r.added, ...(r.reactivated || []).filter((x) => !r.added.some((a) => a.toLowerCase() === x.toLowerCase()))];
    return text(`✅ Active here: ${changed.map((s) => `\`${s}\``).join(", ") || "(nothing new)"}${r.reactivated?.length ? ` (turned back on: ${r.reactivated.join(", ")})` : ""}${dependencyLine(r.dependencies)}${unknown.length ? `\nUnknown or personal (ignored): ${unknown.join(", ")}` : ""}${profile.staged.length ? `\nAwaiting admin review before they activate: ${profile.staged.map((s) => s.slug).join(", ")}` : ""}\nActive on the next message. Always-on context now ~${profile.contextTokens} tokens.${warnings.length ? `\n⚠️ ${warnings.join("\n⚠️ ")}` : ""}${changed.length ? `\n${ANNOUNCE}` : ""}`);
  };

  const removeChannelGrants = async ({ slugs }) => {
    if (!(await memberHere())) return text("Only people allowed in this conversation can change its skills.");
    const r = await revokeSkillsFromChannel(slug, slugs, { deactivate: true });
    if (!r) return text("Channel isn't set up yet.");
    if (r.removed.length) await logEvent("skill_revoked", { channel: channelId, slug, skills: r.removed, deactivated: r.deactivated, author: createdBy });
    const org = new Set((getOrgAccessGrants().skills || []).map((s) => String(s).toLowerCase()));
    const stillOrg = slugs.filter((s) => org.has(String(s).toLowerCase()));
    return text(`🗑️ Deactivated here: ${r.removed.map((s) => `\`${s}\``).join(", ") || "(nothing)"}.${r.deactivated?.length ? ` (${r.deactivated.join(", ")} stay in the catalog and in other conversations; skill_grants \`add\` turns them back on here.)` : ""}${stillOrg.length ? `\nStill active from the organization tier (an admin changes that with skill_grants \`remove\`, scope \`organization\`): ${stillOrg.join(", ")}` : ""}${stillRequiredLine(r.stillRequired)}\nNow granted here: ${r.names.join(", ") || "(none)"}. Active on the next message.${r.removed.length ? `\n${ANNOUNCE}` : ""}`);
  };

  // Personal scope: the verified author's own tier (any approved member; only their own runs
  // change). Never the HTTP API principal or a run the gateway did not vouch for.
  const addPersonalGrants = async ({ slugs }) => {
    if (!(await personalAuthor())) return text("Only approved members have personal skill grants.");
    const known = [];
    const unknown = [];
    const sight = await skillSight();
    const throughDepartment = [];
    for (const s of slugs) {
      const skill = sight.see(s, { forMe: true });
      // An admin can SEE everyone's personal skills, but may only hold their own.
      if (skill && !skill.deleted && !isForeignPersonalSkill(skill, createdBy)) {
        known.push(skill.slug);
        // Visible to the author only because a department makes it available (access-grants.js).
        // A name they already hold keeps whatever it was (authoring.js grantSkillsToUser).
        if (!sight.admin && skill.visibility !== "personal" && !skill.discoverable && !sight.own.has(lower(skill.slug))) throughDepartment.push(skill.slug);
      } else unknown.push(s);
    }
    if (!known.length) return text(`None of those are catalog skills you can add: ${unknown.join(", ")}. Another person's personal skill must be made an organization skill first.`);
    const r = await grantSkillsToUser(createdBy, known, { throughDepartment });
    // Match the personal picker audit: verified owner and actual grant delta only, never
    // skill contents or caller-supplied identity. Retries that change nothing add no receipt.
    if (r.added.length) await logEvent("user_skills_updated", { user: createdBy, author: createdBy, channel: channelId, slug, source: "gateway-mcp", added: r.added, removed: [] });
    return text(`✅ Added to your skills: ${r.added.map((s) => `\`${s}\``).join(", ") || "(nothing new)"}${dependencyLine(r.dependencies)}${unknown.length ? `\nUnknown (ignored): ${unknown.join(", ")}` : ""}\nYours now (${r.names.length}): ${r.names.join(", ")}. Active on your next message.`);
  };

  const removePersonalGrants = async ({ slugs }) => {
    if (!createdBy || ctx.apiPrincipal || ctx.unvouchedPrincipal) return text("No verified user context — personal skill grants can only be changed from your own message.");
    const r = await revokeSkillsFromUser(createdBy, slugs);
    if (r.removed.length) await logEvent("user_skills_updated", { user: createdBy, author: createdBy, channel: channelId, slug, source: "gateway-mcp", added: [], removed: r.removed });
    return text(`🗑️ Removed ${r.removed.length} of your grant(s)${r.removed.length ? `: ${r.removed.join(", ")}` : ""}. Yours now: ${r.names.join(", ") || "(none)"}.${stillRequiredLine(r.stillRequired)}`);
  };

  // Organization scope: admins (the gate refuses anyone else first, and keeps the card on adding).
  const addOrganizationGrants = async ({ slugs }) => {
    if (!(await requireAdmin())) return text("Only admins change the organization tier.");
    const known = slugs.map((s) => getSkill(s)).filter((s) => s && !s.deleted && s.visibility !== "personal").map((s) => s.slug);
    if (!known.length) return text("None of those are grantable catalog skills.");
    const r = await auditSkillGovernance(known, toolDoor(), () => grantSkillsToOrg(known));
    return text(`✅ Organization-wide now: +${r.added.length} (${r.added.join(", ") || "nothing new"}). Total ${r.names.length}: ${r.names.join(", ")}. Every conversation gets them on its next message.${dependencyLine(r.dependencies)}`);
  };

  const removeOrganizationGrants = async ({ slugs }) => {
    if (!(await requireAdmin())) return text("Only admins change the organization tier.");
    const r = await auditSkillGovernance(slugs, toolDoor(), () => revokeSkillsFromOrg(slugs));
    if (r.removed.length) await logEvent("skill_revoked", { scope: "organization", author: createdBy, channel: channelId, slug, source: "gateway-mcp", skills: r.removed });
    return text(`🗑️ Removed ${r.removed.length} organization grant(s)${r.removed.length ? `: ${r.removed.join(", ")}` : ""}. Organization-wide now: ${r.names.join(", ") || "(none)"}.${stillRequiredLine(r.stillRequired)}`);
  };

  const ADD_GRANTS = { channel: addChannelGrants, personal: addPersonalGrants, organization: addOrganizationGrants, department: (args) => changeDepartment(args, true) };
  const REMOVE_GRANTS = { channel: removeChannelGrants, personal: removePersonalGrants, organization: removeOrganizationGrants, department: (args) => changeDepartment(args, false) };
  const GRANT_SLUGS = z.array(z.string()).min(1).describe("Skill slugs (skill_catalog action `list`)");
  const GRANT_SCOPE = z.enum(["channel", "personal", "organization", "department"]).describe("channel: this conversation (any member). personal: your own runs in every conversation. organization: every conversation (organization admins). department: the people of one department, in every conversation (its managers and organization admins, only from a message of their own; name it in `department`).");
  const GRANT_DEPARTMENT = z.string().max(200).optional().describe("Scope `department` only: the department's id (dep-…) or its exact name.");
  const GRANT_LEVEL = z.enum(["active", "available"]).optional().describe("Scope `department`, action `add` only: `active` = always active for every person of the department (they cannot switch it off); `available` = each of them can switch it on for themselves. Adding a skill at the other level moves it.");
  // An organization grant is an admin's: offered (listed) to admins only. The gate decides it.
  const ORGANIZATION_ADMINS = { scope: { organization: "admin" } };
  // `department` belongs to scope `department` alone, and that scope needs it.
  const withDepartment = (handler) => (args) => {
    if (args.scope === "department" && !String(args.department || "").trim()) return text("Name the department in `department` (its id or exact name).");
    if (args.scope !== "department" && (args.department !== undefined || args.level !== undefined)) return text("`department` and `level` belong to scope `department` only.");
    return handler(args);
  };

  actionTool(server, ctx, {
    name: "skill_grants",
    header: "Which catalog skills load: in this conversation (scope `channel`, any member), in your own runs everywhere (scope `personal`), for the people of a department everywhere (scope `department`, its managers and admins), or in every conversation (scope `organization`, admins; adding one asks an admin to approve). Whatever a granted skill requires loads with it as a dependency, not as a grant of its own. Changes take effect on the next message; nothing else needs an approval.",
    actions: {
      show: {
        audience: "everyone",
        fields: { department: GRANT_DEPARTMENT.describe("Optional: a department you are in or manage (id or exact name) — shows its always-active and available skills instead of what is active here.") },
        line: "the skills active here: grants by tier (organization / this channel / your departments / your personal), dependencies pulled in automatically, anything missing or awaiting review, compatibility notes and the estimated always-on context cost; with `department`, that department's always-active and available skills",
        handler: showGrants,
      },
      add: {
        audience: "everyone",
        fields: { scope: GRANT_SCOPE, slugs: GRANT_SLUGS, department: GRANT_DEPARTMENT, level: GRANT_LEVEL },
        values: ORGANIZATION_ADMINS,
        line: "grant skills (`slugs`) in a `scope`; at channel scope it also turns a deactivated template or channel skill back on; at department scope name the `department` and the `level` (`active` or `available`)",
        handler: withDepartment(({ scope, ...args }) => ADD_GRANTS[scope]({ ...args })),
      },
      remove: {
        audience: "everyone",
        fields: { scope: GRANT_SCOPE, slugs: GRANT_SLUGS, department: GRANT_DEPARTMENT },
        values: ORGANIZATION_ADMINS,
        line: "remove skills (`slugs`) from a `scope`. At channel scope an explicit grant is removed, and a skill this channel's template or its own section brings in is turned off for this conversation only — it stays in the catalog (what \"delete this skill\" means for a channel member); organization grants, and skills that load only because another one requires them, are not removed there. At department scope the skills are switched off for the `department` (neither active nor available)",
        handler: withDepartment(({ scope, ...args }) => REMOVE_GRANTS[scope]({ ...args })),
      },
    },
  });

  // ── Templates: skill_templates (src/mcp/tool-actions.ts) ─────────────────────────────────
  // Each action's handler is the body of the tool it replaced (list_skill_templates,
  // preview_skill_template, set_channel_skill_template, update_skill_template; the old names are
  // retired: src/mcp/tool-names.ts).

  const listTemplatesAction = async () => {
    const templates = listTemplateSummaries();
    if (!templates.length) return text("No templates are defined yet (an admin creates them in the admin UI under Skills).");
    return text(clipText(templates.map((t) => `• **${t.name}** (\`${t.slug}\`)${t.description ? ` — ${t.description}` : ""}\n  ${t.resolved.length ? `${t.resolved.length} skill(s): ${t.resolved.join(", ")}` : "resolves to no skills yet"}${t.categories.length ? `\n  categories: ${t.categories.join(", ")}` : ""}${t.missing.length ? `\n  missing: ${t.missing.join(", ")}` : ""}`).join("\n")));
  };

  const previewTemplateAction = async ({ template }) => {
    const meta = (await loadMeta()) || {};
    const p = previewTemplate(template, meta);
    if (!p) return text(`No template named "${template}". See skill_templates action \`list\`.`);
    // Two numbers, both labelled: this tier alone, and what the conversation actually pays once
    // the organization tier (always on, whatever the template says) is counted with it.
    return text(`Following **${p.template.name}** here would give:\n• gain: ${p.add.join(", ") || "(nothing)"}\n• keep: ${p.keep.join(", ") || "(nothing)"}\n• drop: ${p.remove.join(", ") || "(nothing)"}${p.missing.length ? `\n• template names skills not in the catalog: ${p.missing.join(", ")}` : ""}\nChannel tier (${p.names.length}): ${p.names.join(", ") || "(none)"}\nAlways-on context: this tier adds ~${p.context.tier} tokens; effective total ~${p.context.effective} tokens per turn (organization tier ~${p.context.organization}, loaded in every conversation)${p.context.warnings.length ? `\nWarnings: ${p.context.warnings.join("; ")}` : ""}`);
  };

  const updateTemplateAction = async ({ template, add = [], remove = [] }) => {
    if (!(await requireAdmin())) return text("Only admins edit skill templates. Ask for it with skill_proposals action `propose` (kind template).");
    if (!add.length && !remove.length) return text("Name skills to add or remove.");
    try {
      const out = [];
      if (add.length) {
        const r = addSkillsToTemplate(template, add, { actor: createdBy });
        out.push(`Added: ${r.added.map((s) => `\`${s}\``).join(", ") || "(nothing new)"}${r.refused.length ? ` · not added (unknown, deleted or personal): ${r.refused.join(", ")}` : ""}`);
      }
      if (remove.length) {
        const r = removeSkillsFromTemplate(template, remove, { actor: createdBy });
        out.push(`Removed: ${r.removed.map((s) => `\`${s}\``).join(", ") || "(none of those were in it)"}`);
      }
      const tpl = listTemplateSummaries().find((t) => t.slug === (getTemplate(template)?.slug || template));
      return text(`✅ **${tpl?.name || template}** template updated. ${out.join("\n")}\nNow ${tpl?.resolved.length ?? 0} skill(s): ${tpl?.resolved.join(", ") || "(none)"}. Conversations following it get the change on their next message.\n${ANNOUNCE}`);
    } catch (err) {
      return text(`🚫 ${err?.message || err}`);
    }
  };

  const applyTemplateAction = async ({ template }) => {
    if (!(await memberHere())) return text("Only people allowed in this conversation can change its skills.");
    const r = await assignTemplateToChannel(slug, template);
    if (!r) return text(`Could not assign "${template}": unknown template, or this channel isn't set up yet.`);
    // Same event kind the admin UI's template route writes, so both surfaces read alike.
    await logEvent("skill_template_assigned", { channel: channelId, slug, template: r.template?.slug || "none", author: createdBy });
    if (!r.template) return text(`✅ This channel follows no template now. Its own added skills stay (${r.names.length}): ${r.names.join(", ") || "(none)"}.`);
    return text(`✅ This channel now follows **${r.template.name}**: +${r.add.length} skill(s)${r.remove.length ? `, −${r.remove.length}` : ""}. Channel tier (${r.names.length}): ${r.names.join(", ") || "(none)"}\nAlways-on context ~${r.context.effective} tokens per turn (this tier ~${r.context.tier} + the organization tier ~${r.context.organization}).${r.profile.staged.length ? `\nAwaiting admin review: ${r.profile.staged.map((s) => s.slug).join(", ")}` : ""} Template edits follow automatically; skill_grants \`add\` adds on top. Active on the next message.`);
  };

  const TEMPLATE = z.string().describe("Template slug or name (skill_templates action `list`)");
  const TEMPLATE_SKILLS = z.array(z.string()).optional();

  actionTool(server, ctx, {
    name: "skill_templates",
    header: "Channel skill templates (Development, Sales, Marketing, Management, and any custom ones): a conversation that follows one gets the template's CURRENT skills, live, plus whatever skill_grants `add` (scope `channel`) adds on top.",
    actions: {
      list: {
        audience: "everyone",
        fields: {},
        line: "the templates with the skills each currently resolves to",
        handler: listTemplatesAction,
      },
      preview: {
        audience: "everyone",
        fields: { template: TEMPLATE },
        line: "what this conversation's skills would be if it followed `template` (its own added skills kept): skills gained/kept/dropped, dependencies, context cost. Nothing changes",
        handler: previewTemplateAction,
      },
      apply: {
        audience: "everyone",
        fields: { template: TEMPLATE },
        line: "any member of this conversation: make it follow `template`; `template: \"none\"` stops following. No approval needed; active on the next message",
        handler: applyTemplateAction,
      },
      update: {
        audience: "admin",
        fields: { template: TEMPLATE, add: TEMPLATE_SKILLS, remove: TEMPLATE_SKILLS },
        line: "admins: add skills to (`add`) or remove skills from (`remove`) a template; every conversation following it gets the change on its next message, and adding asks an admin to approve. Anyone else asks with skill_proposals action `propose` (kind template)",
        handler: updateTemplateAction,
      },
    },
  });

  // ── Authoring: skill (src/mcp/tool-actions.ts) ────────────────────────────────────────────
  // Each action's handler is the body of the tool it replaced (create_skill, update_skill,
  // delete_skill, publish_skill, set_skill_scope, set_skill_governance), and still checks who the
  // author is itself.

  // `from_displaced`: the files of a skill written straight into this conversation's skill folder,
  // or into a skill folder of its container's HOME, and moved aside by the turn's reconciliation
  // (gateway/skills/displaced.ts). Read by the daemon from its own archive of THIS conversation's
  // workspaces and container HOMEs; the archive stays, so a refused create can be retried.
  // Returns { files, skippedLine } or { refusal }.
  const displacedFiles = async (name) => {
    // An admin's turns run in the admin lane, whose container HOME a member never reads.
    const dirs = slug ? await conversationSkillBackupDirs(slug, await loadMeta(), { adminLane: await isAdminUser() }) : [];
    let found;
    try {
      found = dirs.length ? await readDisplacedSkill(dirs, name) : null;
    } catch (err) {
      return { refusal: `🚫 Could not read the moved copy of \`${name}\`: ${err?.message || err}. Nothing was changed.` };
    }
    if (!found) {
      const available = dirs.length ? await listDisplacedSkills(dirs) : [];
      return { refusal: `🚫 No skill named \`${name}\` was moved out of this conversation's skill folder. ${available.length ? `Moved skills here, newest first: ${available.map((n) => `\`${n}\``).join(", ")}.` : "No skill has been moved out of it."} Nothing was changed.` };
    }
    const skippedLine = found.skipped.length ? `\nSkipped ${found.skipped.length === 1 ? "a symbolic link" : "symbolic links"} in the moved copy (not part of the skill): ${found.skipped.map((p) => `\`${p}\``).join(", ")}.` : "";
    const nestedLine = found.nested.length ? `\nLeft out ${found.nested.length === 1 ? "a folder that is a skill of its own" : "folders that are skills of their own"} in the moved copy: ${found.nested.map((p) => `\`${p}/\``).join(", ")}.` : "";
    return { files: found.files, skippedLine: `${skippedLine}${nestedLine}` };
  };

  const createSkillAction = async (args) => {
    const { slug: requested = "", files: givenFiles, from_displaced: displacedName, model, note = "", grant_here = true, personal = false, scope } = args;
    if ((givenFiles === undefined) === (displacedName === undefined)) return text("🚫 Could not create the skill: pass exactly one of `files` (the new skill's files) or `from_displaced` (the name of a skill moved out of this conversation's skill folder). Nothing was changed.");
    if (!(await approvedAuthor())) return text("Only approved members can add skills.");
    let inputFiles = givenFiles;
    let wanted = requested;
    let skippedLine = "";
    if (displacedName !== undefined) {
      const loaded = await displacedFiles(displacedName);
      if (loaded.refusal) return text(loaded.refusal);
      inputFiles = loaded.files;
      skippedLine = loaded.skippedLine;
      wanted = requested || displacedName;
    }
    let files;
    try {
      if (!inputFiles?.length) throw new Error("files must include at least SKILL.md");
      roiCheck(args);
      files = withModelFrontmatter(inputFiles, model);
    } catch (err) {
      return text(`🚫 Could not create the skill: ${err?.message || err}`);
    }
    if (personal && ctx.apiPrincipal) return text("An HTTP API run has no personal catalog — create a shared skill instead (personal: false).");
    const { channelId, meta: scopeMeta } = await channelProfile();
    const inChannel = Boolean(channelId) && !scopeMeta.isDM;
    const admin = await isAdminUser();
    const wantsOrg = scope === "organization" || scope === "library";
    // A personal skill with scope channel is still refused by createLocalSkill, with its reason.
    let tier = personal ? "personal" : wantsOrg ? "organization" : scope === "channel" ? "channel" : inChannel ? "channel" : ctx.apiPrincipal ? "organization" : "personal";
    if (tier === "channel" && !personal && !inChannel) return text("A channel skill needs a channel: create it from that channel, make it personal, or ask for an organization skill.");
    // Admins moderate the organization tier: anyone else's organization skill starts life where
    // they are (a channel skill here, or personal in a DM) with a promotion request for an admin.
    let promoteRequest = false;
    if (tier === "organization" && !admin) {
      promoteRequest = true;
      tier = inChannel ? "channel" : "personal";
      if (tier === "personal" && !(await personalAuthor())) return text("Only admins can add organization skills from here.");
    }
    try {
      const r = await createLocalSkill({
        slug: wanted,
        files,
        note,
        createdBy,
        grantTo: tier === "organization" && grant_here ? slug : "",
        personal: tier === "personal",
        channelId: tier === "channel" || (personal && scope === "channel") ? channelId : "",
      });
      let proposalLine = "";
      if (promoteRequest) {
        try {
          const { proposal } = proposeSkillChange({ skill: r.skill.slug, kind: "promote", note: note || `Requested as an organization skill by ${createdBy}.`, proposedBy: createdBy, channelSlug: slug });
          proposalLine = `\n📝 Organization-wide use needs an admin: promotion request #${proposal.id} is filed (skill_proposals action \`list\` / \`decide\`, or the admin UI under Skills → Review). Until then it works ${tier === "channel" ? "in this conversation" : "in your own runs"}.`;
        } catch (err) {
          proposalLine = `\n⚠️ Could not file the promotion request: ${err?.message || err}`;
        }
      }
      // The author may always set the inputs of a skill they just created.
      let roiLine = "";
      if (roiGiven(args)) {
        try { roiLine = await applySkillRoi(r.skill.slug, args, createdBy); } catch (err) { roiLine = `\n⚠️ ROI not saved: ${err?.message || err}`; }
      } else {
        roiLine = "\nROI: not set — ask how many minutes one use saves (and the hourly rate) and save it with skill action `update` and roi_minutes_saved / roi_hourly_rate.";
      }
      const label = tier === "personal" ? "personal skill" : tier === "channel" ? "channel skill" : "organization skill";
      const where = tier === "personal" ? "active in your own runs" : tier === "channel" ? "active in this conversation automatically; any member here can edit or deactivate it" : r.granted ? `in the shared library and active here${r.granted.dependencies?.length ? ` (it requires ${r.granted.dependencies.map((d) => d.slug).join(", ")}, which load with it)` : ""}` : "in the shared library, not active anywhere yet";
      return text(`✅ Created ${label} \`${r.skill.slug}\` (revision ${r.revision.revisionNo}, ${r.revision.fileCount} file(s)) — ${where}. Takes effect on the next message.${publishLine(r.published)}${skippedLine}${roiLine}${proposalLine}${retiredNamesLine(files)}\n${ANNOUNCE}`);
    } catch (err) {
      return text(`🚫 Could not create the skill: ${err?.message || err}`);
    }
  };

  const updateSkillAction = async (args) => {
    const { skill: key, files: inputFiles = [], model, remove = [], note = "" } = args;
    const skill = await visibleSkill(key);
    if (!skill || skill.deleted) return text(`No catalog skill named "${key}".`);
    const fileChange = inputFiles.length > 0 || model !== undefined || remove.length > 0;
    if (!fileChange && !roiGiven(args)) return text("Nothing to change: pass the files that change, a `model`, files to remove, or ROI inputs.");
    let files;
    try {
      roiCheck(args);
      files = withModelFrontmatter(inputFiles, model, skill);
    } catch (err) {
      return text(`🚫 Could not update the skill: ${err?.message || err}`);
    }
    const tier = skillTier(skill);
    const admin = await isAdminUser();
    let allowed = admin;
    if (!allowed && tier === "personal") allowed = Boolean(createdBy) && skill.createdBy === createdBy;
    if (!allowed && tier === "channel") allowed = skill.channelScope === ((await loadMeta())?.channelId || channelId) && (await memberHere());
    // ROI inputs are gateway metadata, not files: whoever may edit the skill sets them, even on a
    // skill whose source this gateway cannot write to. They never ride a change proposal.
    let roiLine = "";
    if (roiGiven(args)) {
      if (!allowed) roiLine = `\n⚠️ ROI not changed: only ${tier === "channel" ? "that channel's members or an admin" : tier === "personal" ? "its author or an admin" : "an admin"} set \`${skill.slug}\`'s ROI inputs (admins also on the ROI board).`;
      else {
        try { roiLine = await applySkillRoi(skill.slug, args, createdBy); } catch (err) { return text(`🚫 Could not update the skill: ${err?.message || err}`); }
      }
      if (!fileChange) return text(allowed ? `✅ \`${skill.slug}\` ROI inputs saved.${roiLine}` : roiLine.trim());
    }
    const reply = (s) => text(`${s}${roiLine}`);
    const edit = skillEditability(skill);
    if (!edit.editable) {
      return reply(`\`${skill.slug}\` is ${describeOwner(skill)} — this gateway cannot write to that source, so it is not edited in place (a sync would bring the old files back). Extend it instead: create a companion skill (skill action \`create\`, e.g. \`${skill.slug}-extras\`, a channel skill by default) whose SKILL.md says when to use it together with \`${skill.slug}\`, lists \`requires: [${skill.slug}]\` in its frontmatter so the original loads with it, and carries the additional references/scripts.`);
    }
    if (!allowed) {
      if (tier === "organization" && (await approvedAuthor())) {
        try {
          const { proposal } = proposeSkillChange({ skill: skill.slug, kind: "change", files, note: note || `Edit requested by ${createdBy}.`, proposedBy: createdBy, channelSlug: slug });
          return reply(`📝 \`${skill.slug}\` is an organization skill, so an admin approves edits to it: change proposal #${proposal.id} is filed with your files${remove.length ? " (file removals cannot ride a proposal — mention them to the admin)" : ""}. Nothing changes until an admin approves it.${retiredNamesLine(files)}`);
        } catch (err) {
          return reply(`🚫 Could not file the change proposal: ${err?.message || err}`);
        }
      }
      if (tier === "channel") return reply(`\`${skill.slug}\` belongs to another channel; its members (or an admin) change it. File your edit with skill_proposals action \`propose\` — that channel's members (or an admin) approve it there with skill_proposals action \`decide\`.`);
      return reply(`\`${skill.slug}\` is someone else's; propose a change (skill_proposals action \`propose\`).`);
    }
    try {
      const r = await updateLocalSkill({ skill, files, remove, note, createdBy });
      if (!r.changed && !r.published?.published) return reply(`\`${skill.slug}\` is unchanged — those files match the current revision.${r.skill.pinReason === "publication" ? `${publishLine(r.published)} Publication recovery is still pending; retry skill action \`update\` or \`publish\`.` : ""}`);
      const pinNote = r.skill.pinReason === "publication" ? " A publication recovery pin protects this edit from source sync; it clears after successful publication." : r.pinned ? " The existing intentional pin is retained on this revision." : r.published?.publicationPinCleared ? " Publication recovery pin cleared; following current again." : "";
      return reply(`✅ \`${skill.slug}\` is now revision ${r.revision.revisionNo} (${r.revision.fileCount} file(s)). Conversations that use it get the new files on their next message.${publishLine(r.published)}${pinNote}${retiredNamesLine(files)}\n${ANNOUNCE}`);
    } catch (err) {
      return reply(`🚫 Could not update the skill: ${err?.message || err}`);
    }
  };

  const deleteSkillAction = async ({ skill: key }) => {
    const skill = await visibleSkill(key);
    if (!skill || skill.deleted) return text(`No catalog skill named "${key}".`);
    const admin = await isAdminUser();
    const ownPersonal = skill.visibility === "personal" && Boolean(createdBy) && skill.createdBy === createdBy;
    if (admin || ownPersonal) {
      try {
        deleteOwnSkill({ skill, userId: createdBy, isAdmin: admin });
        return text(`🗑️ Removed \`${skill.slug}\` from the catalog. Conversations that used it drop it on their next message; an admin can restore it in the admin UI.\n${ANNOUNCE}`);
      } catch (err) {
        return text(`🚫 ${err?.message || err}`);
      }
    }
    if (!(await approvedAuthor())) return text("Only approved members can ask for a skill to be deleted.");
    let here = "";
    if (await memberHere()) {
      const r = await revokeSkillsFromChannel(slug, [skill.slug], { deactivate: true });
      if (r?.removed?.length) {
        await logEvent("skill_revoked", { channel: channelId, slug, skills: r.removed, deactivated: r.deactivated, author: createdBy });
        here = `Deactivated \`${skill.slug}\` in this conversation. `;
      }
    }
    try {
      const { proposal } = proposeSkillChange({ skill: skill.slug, kind: "delete", note: `Delete requested by ${createdBy}.`, proposedBy: createdBy, channelSlug: slug });
      return text(`🗑️ ${here}Deleting it from the whole catalog is an admin's decision: delete request #${proposal.id} is filed.${here ? `\n${ANNOUNCE}` : ""}`);
    } catch (err) {
      return text(`🚫 ${here}Could not file the delete request: ${err?.message || err}`);
    }
  };

  const setScopeAction = async ({ skill: key, scope, channel = "" }) => {
    const skill = await visibleSkill(key);
    if (!skill) return text(`No catalog skill named "${key}".`);
    let channelId = "";
    if (scope === "channel") {
      const stored = channel ? await getChannelMeta(channel) : await loadMeta();
      channelId = stored?.channelId || "";
      if (!channelId || stored?.isDM) return text(channel ? `No channel "${channel}".` : "A channel section needs a channel: run this from the customer's channel or name it with channel.");
    }
    // Either direction changes the organization tier (a skill joins or leaves the shared library),
    // which admins moderate; a member asks for it with skill_proposals action `propose`, kind promote.
    if (!(await requireAdmin())) return text("Only admins move skills between the shared library and a channel (a member can ask with skill_proposals action `propose`, kind promote).");
    try {
      const r = await moveSkillScope({ slug: skill.slug, channelId, actor: createdBy });
      if (!r.moved) return text(`\`${skill.slug}\` is already ${scope === "channel" ? "in that channel's section" : "in the shared library"}.`);
      const repo = r.repo?.moved ? ` Repository: ${r.repo.from} → ${r.repo.path}.` : r.repo === null ? " (not published yet — it moves in the repository when it is)" : "";
      const kept = r.kept?.added?.length ? ` The channel keeps it as an explicit grant.` : "";
      return text(`✅ \`${skill.slug}\` is now ${scope === "channel" ? "channel-specific (granted there automatically)" : "in the shared library"}.${repo}${kept} Active on the next message.`);
    } catch (err) {
      return text(`🚫 Could not move the skill: ${err?.message || err}`);
    }
  };

  const publishSkillAction = async ({ skill: key }) => {
    if (!(await requireManage())) return text("Only this channel's managers (or an admin) can publish skills.");
    const target = publishTarget();
    if (!target) return text("Git publishing is not configured (Admin → Skills → Sources → Publishing).");
    const skill = await visibleSkill(key);
    if (!skill || skill.deleted) return text(`No catalog skill named "${key}".`);
    try {
      const r = await publishRevision({ slug: skill.slug, actor: createdBy });
      return text(r.published ? `✅ Published \`${skill.slug}\` to ${r.repo}@${r.branch} under ${r.path} (${r.files.length} file(s)${r.deleted.length ? `, ${r.deleted.length} removed` : ""}).${r.adopted ? " It is now owned by that source." : ""}${r.publicationPinCleared ? " Publication recovery pin cleared; following current again." : ""}` : `Not published: ${r.reason}`);
    } catch (err) {
      return text(`🚫 Publishing failed: ${err?.message || err}`);
    }
  };

  const setGovernanceAction = async ({ skill: key, enabled, discoverable, mandatory }) => {
    if (!(await requireAdmin())) return text("Only admins change catalog governance.");
    const skill = getSkill(key);
    if (!skill) return text(`No catalog skill named "${key}".`);
    validateSkillGovernanceChange(skill, { enabled, mandatory });
    await auditSkillGovernance([skill.slug], toolDoor(), () => {
      if (enabled === false) {
        revokeSkillsFromOrg([skill.slug]);
        excludeSkill(skill.slug);
      } else if (enabled === true) restoreSkill(skill.slug);
      const mandatoryNow = (getOrgAccessGrants().skills || []).some((s) => String(s).toLowerCase() === skill.slug.toLowerCase());
      if (typeof discoverable === "boolean" && !(mandatoryNow && discoverable === false && mandatory !== false)) setSkillDiscoverable(skill.slug, discoverable);
      if (typeof mandatory === "boolean") {
        if (mandatory) {
          restoreSkill(skill.slug);
          setSkillDiscoverable(skill.slug, true);
          grantSkillsToOrg([skill.slug]);
        } else revokeSkillsFromOrg([skill.slug]);
      }
    });
    const next = getSkill(skill.slug);
    const isMandatory = (getOrgAccessGrants().skills || []).some((s) => String(s).toLowerCase() === next.slug.toLowerCase());
    return text(`✅ \`${next.slug}\`: ${next.deleted ? "disabled" : "enabled"}, ${next.discoverable ? "discoverable" : "admin/current-channel only"}, ${isMandatory ? "mandatory in every conversation" : "optional"}. Active on the next message.`);
  };

  const SKILL = z.string().describe("The skill's slug (skill_catalog action `list`)");
  const FILES = z.array(FILE_INPUT).describe("Skill files. create: every file of the new skill, SKILL.md (name + description frontmatter) included. update: only the files that change (optional when only `model`, removals or the ROI inputs change)");
  const MODEL = z.string().optional().describe("Preferred model for this skill (e.g. \"sonnet\", \"claude-opus-5-5\", \"gpt-6.1-sol\"); the engine is derived. Written as `model:` in the SKILL.md frontmatter. Omit when the user did not ask for one; on update, \"\" removes the preference.");
  const NOTE = z.string().optional();

  actionTool(server, ctx, {
    name: "skill",
    header: "Author skills in the governed catalog. Where a skill lives: a CHANNEL skill of a conversation (its members edit it; the default in a channel), a PERSONAL skill (its author's own runs), or an ORGANIZATION skill in the shared library (admins edit it directly; anyone else's edit or new organization skill is filed as a proposal for an admin). Personal and channel changes need no approval card. A skill whose source this gateway cannot write to (bundled, another repository, a host folder, a peer gateway) is never edited in place: create a companion skill instead. Read the skill-authoring skill first.",
    actions: {
      create: {
        audience: "everyone",
        fields: {
          slug: z.string().optional().describe("Folder name; defaults to the frontmatter name, slugified (with from_displaced, the moved folder's name)"),
          files: FILES.optional(),
          from_displaced: z.string().optional().describe("Instead of `files`: the name of a skill folder that was written straight into this conversation's skill folder and moved aside (a gateway note names it); the gateway reads the moved copy. Exactly one of `files` / `from_displaced`"),
          model: MODEL,
          note: NOTE,
          grant_here: z.boolean().optional().describe("For an organization skill an admin creates, also activate it in this conversation (default true). Channel and personal skills are active automatically."),
          personal: z.boolean().optional().describe("Private to you and active in your own runs everywhere (default false). Cannot be combined with scope channel."),
          scope: z.enum(["channel", "organization", "library"]).optional().describe("Omit unless the user said where it belongs. channel (the default in a channel): this conversation's own skill. organization (alias library): the shared library for every conversation — only when the user explicitly asked for an organization-level skill."),
          ...ROI_INPUT,
        },
        line: "create a NEW skill from `files` (SKILL.md with name + description frontmatter is required; add references/*, scripts/* as needed), or from `from_displaced`: a skill written straight into this conversation's skill folder and moved aside, which the gateway reads from the moved copy. By default a channel skill of this conversation (in a direct message, a personal skill); `personal: true` keeps it private to you; `scope: \"organization\"` only when the user explicitly asked for an organization-wide skill (an admin's goes straight into the shared library, anyone else's is created here and an admin is asked to promote it). Optional `model` writes the preferred model into the SKILL.md frontmatter. Optional `roi_minutes_saved` / `roi_hourly_rate` feed the ROI board — ask the user for them BEFORE creating and wait for the answer, unless the request already gave them or declined",
        handler: createSkillAction,
      },
      update: {
        audience: "everyone",
        fields: {
          skill: SKILL,
          files: FILES.optional(),
          model: MODEL,
          remove: z.array(z.string()).optional().describe("Paths of files to delete from the skill"),
          note: NOTE,
          ...ROI_INPUT,
        },
        line: "publish a new revision of `skill` (pass only the `files` that change; the rest is kept; `remove` deletes files). Personal skills: their author; channel skills: any member of that channel; organization skills: admins directly, anyone else's edit is filed as a change proposal. `model` sets (or, with \"\", clears) the preferred model; the ROI inputs update the skill's ROI record — either may be the only change, and the ROI inputs work on synced skills too",
        handler: updateSkillAction,
      },
      delete: {
        audience: "everyone",
        fields: { skill: SKILL },
        line: "delete `skill` from the WHOLE catalog (tombstone; an admin can restore it). Admins: any gateway-owned skill; anyone: their own personal skill. For anyone else it deactivates the skill in this conversation and files a delete request for an admin. When a member says \"delete this skill\" about a channel skill they usually mean skill_grants `remove` at scope `channel` (deactivate it here)",
        handler: deleteSkillAction,
      },
      publish: {
        audience: "manager",
        fields: { skill: SKILL },
        line: "admins and this channel's managers: push a gateway-owned or writable publishing-repository skill's current revision to the configured Git repository now (normally automatic on create, update and approval)",
        handler: publishSkillAction,
      },
      set_scope: {
        audience: "admin",
        fields: {
          skill: SKILL,
          scope: z.enum(["library", "channel"]).describe("library: available to every conversation (the channel it leaves keeps it as an explicit grant). channel: one customer/project only."),
          channel: z.string().optional().describe("Channel slug for scope channel (default: this conversation)"),
        },
        line: "admins: move `skill` between the shared library and a channel's section of the skills repository (`scope` library or channel, `channel`); moves the files in the repository too",
        handler: setScopeAction,
      },
      set_governance: {
        audience: "admin",
        fields: { skill: SKILL, enabled: z.boolean().optional(), discoverable: z.boolean().optional(), mandatory: z.boolean().optional() },
        line: "admins: enable/disable `skill`, approve/revoke its organization-wide discoverability, or make/unmake it mandatory in every conversation (`enabled`, `discoverable`, `mandatory`; mandatory implies enabled and discoverable)",
        handler: setGovernanceAction,
      },
    },
  });

  // ── Proposals: skill_proposals (src/mcp/tool-actions.ts) ──────────────────────────────────
  // From propose_skill_change, list_skill_proposals and decide_skill_proposal: a change someone
  // cannot make themself, decided by the owning channel's members (an edit of a channel skill) or
  // by an admin (everything else, behind the gate's card when it approves).

  const proposeAction = async ({ skill: key, note, files = [], kind = "change", template = "" }) => {
    if (!(await approvedAuthor())) return text("Only approved members can file proposals.");
    try {
      const { proposal, skill } = proposeSkillChange({ skill: key, kind, files, note, proposedBy: createdBy, channelSlug: slug, template });
      const decider = proposalDecider(proposal);
      const owner = decider.tier === "channel" ? (await getChannelEntry(decider.channelId).catch(() => null)) : null;
      const reviewer = decider.tier === "channel"
        ? `A member of ${owner?.name || owner?.slug ? `#${String(owner.name || owner.slug).replace(/^#+/, "")}` : "the channel that owns it"} (or an admin) reviews it there with skill_proposals action \`list\` / \`decide\`.`
        : "An admin reviews it (skill_proposals action `list` / `decide`, or the admin UI under Skills → Review).";
      return text(`📝 Proposal #${proposal.id} filed for \`${proposal.slug}\` (${kind}${proposal.target ? ` → template ${proposal.target}` : ""}${skill ? `, ${describeOwner(skill)}` : ", new skill"}). ${reviewer}`);
    } catch (err) {
      return text(`🚫 Could not file the proposal: ${err?.message || err}`);
    }
  };

  const listProposalsAction = async ({ status = "pending" }) => {
    const admin = await requireAdmin();
    let rows = listProposals({ status: status === "all" ? "" : status });
    if (!admin) {
      if (!(await approvedAuthor()) || !(await memberHere())) return text("Only admins, or members of the channel that owns a skill, can review skill proposals.");
      const here = (await loadMeta())?.channelId || channelId;
      rows = rows.filter((p) => proposalDecider(p).channelId === here);
      if (!rows.length) return text(`No ${status === "all" ? "" : `${status} `}proposals for this channel's skills. Proposals for organization skills are decided by an admin.`);
    }
    if (!rows.length) return text(`No ${status === "all" ? "" : `${status} `}proposals.`);
    return text(clipText(rows.map((p) => `• #${p.id} ${p.kind} \`${p.slug}\` by ${p.proposedBy || "?"}${p.channelSlug ? ` in ${p.channelSlug}` : ""} — ${p.status}${p.files.length ? `, ${p.files.length} file(s): ${p.files.map((f) => f.path).join(", ")}` : ""}${p.note ? `\n  ${p.note.slice(0, 300)}` : ""}`).join("\n")));
  };

  const decideAction = async ({ id, decision, note = "" }) => {
    const admin = await requireAdmin();
    const proposal = getProposal(id);
    const asChannelMember = !admin && Boolean(proposal) && (await decidesHere(proposal));
    if (!admin && !asChannelMember) {
      const decider = proposal ? proposalDecider(proposal) : null;
      return text(decider?.tier === "channel"
        ? `Proposal #${id} edits a skill of another channel; its members (or an admin) decide it there.`
        : "Only admins can decide this skill proposal: it changes an organization skill, a template or the whole catalog.");
    }
    try {
      const r = await decideSkillProposal(id, { decision, decidedBy: createdBy, note, asChannelMember });
      if (r.unchanged) return text(`✅ Proposal #${id} approved — \`${r.proposal.slug}\` already had those files, so nothing changed.`);
      if (decision === "reject") return text(`Proposal #${id} rejected.`);
      return text(`✅ Proposal #${id} approved${r.revision ? ` — \`${r.proposal.slug}\` is now revision ${r.revision.revisionNo}${r.pinned ? " (pinned as a gateway override of its source; unpin in the admin UI to follow the source again)" : ""}` : ""}${r.promoted ? ` — \`${r.proposal.slug}\` promoted` : ""}${r.deleted ? ` — \`${r.proposal.slug}\` removed from the catalog (restorable in the admin UI)` : ""}${r.templated ? ` — \`${r.proposal.slug}\` added to the ${r.proposal.target} template (every conversation following it gets it on its next message)` : ""}.${publishLine(r.published)}${asChannelMember && r.revision ? `\n${ANNOUNCE}` : ""}`);
    } catch (err) {
      return text(`🚫 ${err?.message || err}`);
    }
  };

  actionTool(server, ctx, {
    name: "skill_proposals",
    header: "Skill proposals: a change someone cannot make themself. A change or feedback for another channel's skill is decided by that channel's members (or an admin); everything else by an admin, here or in the admin UI under Skills → Review.",
    actions: {
      propose: {
        audience: "everyone",
        fields: {
          skill: SKILL,
          note: z.string(),
          files: FILES.optional(),
          kind: z.enum(["change", "feedback", "promote", "delete", "template"]).optional(),
          template: z.string().optional().describe("For kind template: the template slug or name (skill_templates action `list`)"),
        },
        line: "ask for a change to `skill` you cannot make yourself, with a `note`: `kind` change (the changed `files`) for an organization skill or another channel's skill, feedback (note only), promote (a personal or channel skill becomes an organization skill; an organization skill gets granted everywhere), delete (remove a shared skill from the whole catalog), or template (add the skill to the skill template named in `template`)",
        handler: proposeAction,
      },
      list: {
        audience: "everyone",
        fields: { status: z.enum(["pending", "approved", "rejected", "all"]).optional() },
        line: "the proposals (`status`, default pending). Admins see all of them; a channel's members see the edits proposed for that channel's own skills, which they decide",
        handler: listProposalsAction,
      },
      decide: {
        audience: "everyone",
        fields: { id: z.number().int(), decision: z.enum(["approve", "reject"]), note: NOTE },
        line: "approve or reject proposal `id` (`decision`). Admins decide any; a member of the channel that owns a channel skill decides the edits and feedback filed for it (from that channel). Approving a change publishes a new revision (pinned as a gateway override when the skill comes from a source); approving a promotion makes a personal skill an organization skill or grants an organization skill everywhere; approving feedback closes it",
        handler: decideAction,
      },
    },
  });

  // ── Sources and exclusions: skill_sources (admins, src/mcp/tool-actions.ts) ───────────────
  // From list_skill_sources, add_skill_source, set_skill_source, remove_skill_source,
  // sync_skill_sources and set_skill_excluded. Adding a source keeps its admin card, and the
  // token of a peer gateway is never saved with that card (SECRET_ARGS,
  // src/gateway/control-plane-approvals.js).

  const listSourcesAction = async () => {
    if (!(await requireAdmin())) return text("Only admins see skill sources.");
    const sources = listSources();
    if (!sources.length) return text("No sources yet. Add one with skill_sources action `add` (or the admin UI → Skills → Sources).");
    return text(clipText(sources.map((s) => `• #${s.id} ${s.kind} ${s.label ? `**${s.label}** ` : ""}${s.url}${s.ref ? ` @${s.ref}` : ""}${s.subpath ? ` /${s.subpath}` : ""} — mode ${s.mode}${s.enabled ? "" : ", disabled"}${s.pinnedRef ? `, pinned ${s.pinnedRef.slice(0, 7)}` : ""}${s.lastSyncAt ? `, last sync ${s.lastSyncAt.slice(0, 16).replace("T", " ")} (${s.lastSyncStats?.discovered ?? "?"} skills)` : ", never synced"}${s.lastSyncError ? `\n  ⚠️ ${s.lastSyncError}` : ""}`).join("\n")));
  };

  const addSourceAction = async ({ kind, url, label = "", ref = "", subpath = "", mode = "review", token = "" }) => {
    if (!(await requireAdmin())) return text("Only admins add skill sources.");
    try {
      const source = addSource({ kind, url, label, ref, subpath, mode, secret: token, createdBy });
      const r = await syncOneSource(source.id, { log: () => {} });
      return text(r.ok ? `✅ Source #${source.id} added and synced: ${r.discovered} skill(s) — ${r.created} new, ${r.updated} updated, ${r.staged} staged for review${r.conflicts?.length ? `, conflicts: ${r.conflicts.map((c) => c.slug).join(", ")}` : ""}.` : `Source #${source.id} added, but the first sync failed: ${r.error}`);
    } catch (err) {
      return text(`🚫 ${err?.message || err}`);
    }
  };

  const setSourceAction = async ({ id, mode, enabled, pinned_ref, label }) => {
    if (!(await requireAdmin())) return text("Only admins change skill sources.");
    try {
      const s = updateSource(id, { ...(mode ? { mode } : {}), ...(typeof enabled === "boolean" ? { enabled } : {}), ...(pinned_ref !== undefined ? { pinnedRef: pinned_ref } : {}), ...(label !== undefined ? { label } : {}) });
      return text(`✅ Source #${s.id}: mode ${s.mode}${s.enabled ? "" : ", disabled"}${s.pinnedRef ? `, pinned ${s.pinnedRef.slice(0, 7)}` : ""}.`);
    } catch (err) {
      return text(`🚫 ${err?.message || err}`);
    }
  };

  const removeSourceAction = async ({ id }) => {
    if (!(await requireAdmin())) return text("Only admins remove skill sources.");
    try {
      const r = removeSource(id);
      return text(`🗑️ Source #${id} removed; ${r.tombstoned} skill(s) tombstoned.`);
    } catch (err) {
      return text(`🚫 ${err?.message || err}`);
    }
  };

  const syncSourcesAction = async ({ id } = {}) => {
    if (!(await requireAdmin())) return text("Only admins can sync skill sources.");
    let results;
    try {
      results = id ? [await syncOneSource(id, { log: () => {} })] : await runScheduledSkillSync({ log: () => {} });
    } catch (err) {
      return text(`🚫 ${err?.message || err}`);
    }
    if (!results.length) return text("No sources are configured (skill_sources action `add`, or admin UI → Skills → Sources).");
    return text(results.map((r) => (r.ok ? `✅ ${r.url}: ${r.discovered} skill(s) — ${r.created} new, ${r.updated} updated, ${r.staged} staged for review, ${r.unchanged} unchanged${r.tombstoned ? `, ${r.tombstoned} removed` : ""}${r.conflicts?.length ? `, conflicts: ${r.conflicts.map((c) => c.slug).join(", ")}` : ""}` : `🚫 ${r.url}: ${r.error}`)).join("\n"));
  };

  const excludeAction = async ({ skill: key, excluded }) => {
    if (!(await requireAdmin())) return text("Only admins exclude skills.");
    const skill = getSkill(key);
    if (!skill) return text(`No catalog skill named "${key}".`);
    await auditSkillGovernance([skill.slug], toolDoor(), () => (excluded ? excludeSkill(skill.slug) : restoreSkill(skill.slug)));
    return text(excluded ? `🚫 \`${skill.slug}\` excluded — it stays out of the catalog across syncs. Include it again with excluded: false.` : `✅ \`${skill.slug}\` included again.`);
  };

  const SOURCE_ID = z.number().int().describe("Source id (action `list`)");
  const SOURCE_MODE = z.enum(SOURCE_MODES).optional();
  const SOURCE_LABEL = z.string().optional();

  actionTool(server, ctx, {
    name: "skill_sources",
    header: "ADMINS. The skill sources the catalog syncs from (GitHub repositories, folders on the gateway host, peer gateways), and the synced or bundled skills kept out of it.",
    actions: {
      list: {
        audience: "admin",
        fields: {},
        line: "the configured sources with their mode and last sync",
        handler: listSourcesAction,
      },
      add: {
        audience: "admin",
        fields: {
          kind: z.enum(SOURCE_KINDS),
          url: z.string(),
          label: SOURCE_LABEL,
          ref: z.string().optional(),
          subpath: z.string().optional(),
          mode: SOURCE_MODE,
          token: z.string().optional().describe("gateway kind: the peer's access token (never echoed, never saved with the approval card)"),
        },
        line: "add a source of `kind`: a GitHub repository (`url`, optionally a /tree/<branch>/<folder> link), a folder on the gateway host, or a peer gateway (its `url` + a `token` minted there with the sync scope). Asks an admin to approve; syncs once approved, and review `mode` stages new skills for approval",
        handler: addSourceAction,
      },
      set: {
        audience: "admin",
        fields: { id: SOURCE_ID, mode: SOURCE_MODE, enabled: z.boolean().optional(), pinned_ref: z.string().optional(), label: SOURCE_LABEL },
        line: "change source `id`: `mode` (review/auto), `enabled`, pinned commit (`pinned_ref`), `label`",
        handler: setSourceAction,
      },
      remove: {
        audience: "admin",
        fields: { id: SOURCE_ID },
        line: "remove source `id`; its skills are tombstoned (restorable) and no longer granted",
        handler: removeSourceAction,
      },
      sync: {
        audience: "admin",
        fields: { id: SOURCE_ID.optional() },
        line: "pull the sources now (all, or one by `id`); review-mode sources stage new revisions for approval",
        handler: syncSourcesAction,
      },
      exclude: {
        audience: "admin",
        fields: { skill: SKILL, excluded: z.boolean() },
        line: "exclude a synced or bundled `skill` from the catalog (`excluded: true`: it stays out across syncs and imports; conversations drop it) or include it again (`excluded: false`)",
        handler: excludeAction,
      },
    },
  });

  // Publishing status is useful context for authors without being a tool of its own.
  void getSkillsPublish;
}

// ── Personal access tokens for the catalog's MCP endpoint ─────────────────────────────────────
// A person's own bearer for `POST <public URL>/mcp/skills` from a laptop (Claude Code, Codex, any
// MCP client). It is THEM: what it reaches is resolved live from their rank, their channels and
// their personal skills (skills/token-scope.js), never a fixed grant — so a revoked approval kills
// it. Only a verified person mints one (never the HTTP API principal); only the owner lists or
// revokes theirs; admins see every token in the admin UI. The tools are `add_credential`,
// `list_credentials` and `remove_credential` with type `skill_token` (./credentials.ts).

/** The handlers of type `skill_token` (./credentials.ts): add, list and remove. */
export function skillTokenHandlers(ctx) {
  const { createdBy, text } = ctx;
  const { personalAuthor } = authorChecks(ctx);
  const tokenEndpoint = () => (getPublicUrl() ? `${getPublicUrl()}/mcp/skills` : "<the gateway's public URL>/mcp/skills");

  const add = async ({ name }) => {
    if (!(await personalAuthor())) return text("Only an approved person can mint a personal skill token from their own message (not an HTTP API run).");
    // A person's own foreground turn only, announced in the thread (gateway/credential-tools.ts).
    const unattended = credentialOriginRefusal(ctx);
    if (unattended) return text(unattended);
    try {
      const { token, record } = createUserAccessToken({ ownerId: createdBy, name });
      await logEvent("skill_token_created", { token: record.id, kind: "user", scopes: record.scopes, author: createdBy });
      const announced = await announceCredential(ctx, { kind: "skill_token", name: record.name, id: record.id });
      return text(relayToPerson(
        `✅ Personal skill token **${record.name}** (id ${record.id}) created. ` +
        (announced ? "The gateway announced it in the thread by name and id, never the value." : CREDENTIAL_NOTICE_MISSING.trim()),
        `🔑 Personal skill token **${record.name}** (id ${record.id}) — copy it now, it is not shown again:
\`${token}\`

Use it with any MCP client, e.g. Claude Code:
\`claude mcp add --transport http channelgate-skills ${tokenEndpoint()} --header "Authorization: Bearer ${token}"\`

It acts as you: organization skills, the skills of channels that admit you, your personal skills; edits follow the same rules as here. Revoke it any time with remove_credential (type skill_token).`,
      ));
    } catch (err) {
      return text(`🚫 ${err?.message || err}`);
    }
  };

  const list = async () => {
    if (!(await personalAuthor())) return text("Only an approved person has personal skill tokens.");
    const rows = listUserAccessTokens(createdBy);
    if (!rows.length) return text("You have no personal skill tokens. Create one with add_credential (type skill_token).");
    return text(rows.map((t) => `• #${t.id} **${t.name}** (${t.prefix}…) — created ${t.createdAt.slice(0, 10)}${t.lastUsedAt ? `, last used ${t.lastUsedAt.slice(0, 10)}` : ", never used"}${t.revoked ? ", revoked" : ""}`).join("\n"));
  };

  const remove = async ({ id }) => {
    if (!(await personalAuthor())) return text("Only an approved person has personal skill tokens.");
    try {
      const record = revokeUserAccessToken(id, createdBy);
      await logEvent("skill_token_revoked", { token: record.id, kind: "user", author: createdBy });
      return text(`✅ Token #${record.id} **${record.name}** is revoked.`);
    } catch (err) {
      return text(`🚫 ${err?.message || err}`);
    }
  };

  return { add, list, remove };
}
