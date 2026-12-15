// Stages 3 and 4 of a turn: the settings this run works under, and its sudo authority, both
// re-derived now from the stored records and the author's current role.
import { selectSessionBinding } from "../session-audience.ts";
import { effectiveMeta } from "../effective-meta.js";
import { getChannelMeta, defaultChannelMeta, isAdmin } from "../../config/store.js";
import { withTemplateSkills } from "../skills/templates.js";
import { syncCodeChannelMeta } from "../code-channels.js";
import { principalAccessGrants } from "../skill-grant-lists.ts";
import { threadConnectionMeta, threadGrantTier, threadSettingsForRun } from "../thread-settings.js";
import { getThreadClean, getThreadSudo } from "../thread-engine.js";
import { authorizedSudoSchedule } from "../schedule-sudo.js";
import { authorModeMeta, sudoModeMeta } from "../modes.js";
import { isDelegatedOrigin } from "../origins.ts";
import { applyRunOverrides } from "./overrides.ts";
import type { AfterPrincipal, AfterSettings, Meta, SettingsFacts, SudoFacts, Untyped } from "./types.ts";

export async function resolveEffectiveSettings(ctx: AfterPrincipal): Promise<SettingsFacts> {
  const { channelId, authorId, threadKey, overrides, entry, settingsKey, untrustedPrincipal, apiKeyPrincipal, rankUntrusted } = ctx;
  // The channel tier is the assigned skill template's CURRENT skills plus the conversation's own
  // additions (skills/templates.js) — resolved live, so a template edit reaches every follower.
  // A code channel's policy, secrets, skills and folder are its ORIGIN channel's, re-projected
  // at every spawn so a change there (a rotated secret, a narrowed access) reaches this run.
  const channelMeta: Meta = withTemplateSkills(effectiveMeta(await syncCodeChannelMeta(entry.slug,
    (await getChannelMeta(entry.slug)) ??
      (defaultChannelMeta as Untyped)({ channelId, name: entry.name, type: entry.type, isDM: entry.isDM })
  )));

  // Resolve the durable org+channel baseline separately from this run's trusted user tier. The
  // HTTP run API authenticates only its API key; its caller-supplied Slack author id must never
  // read a stored user record or inherit that person's grants.
  // This thread's own settings: variables, MCP connections and skill/MCP additions. They never
  // touch channelMeta (folder provisioning, mounts and policy keep reading the channel's).
  const threadSettings = threadSettingsForRun(entry.slug, settingsKey);
  const runGrants = await principalAccessGrants({ channelMeta, thread: threadGrantTier(threadSettings), authorId, untrustedPrincipal: untrustedPrincipal || ctx.projectAudience });
  let meta: Meta = threadConnectionMeta({ ...channelMeta, ...runGrants.effective }, threadSettings.mcp);

  // Per-run overrides (the HTTP run API can pass engine/model/effort/mode per request). Applied
  // after effectiveMeta so they win over the channel/DM-template config, and before folder
  // provisioning + the clean check so `mode:lean`→cleanMode is honored everywhere. `mode` expands
  // to the capability flags.
  //
  // An override may only REDUCE capability, never introduce adminMode: like an admin's message, an
  // API run works within the channel's configured mode, which only the channel's settings change.
  const trustedAdminAuthor = apiKeyPrincipal || (!rankUntrusted && await isAdmin(authorId));
  selectSessionBinding(entry.slug, threadKey, ctx.sessionAudience, trustedAdminAuthor && Boolean(meta.adminMode));
  meta = authorModeMeta(meta, { isAdminAuthor: trustedAdminAuthor && !ctx.projectAudience, untrustedPrincipal: rankUntrusted });
  // An admitted admin may write a shared project turn. Its grants, including the posture
  // signed for approval cards, come from the project. Keep the actual author for admission.
  if (ctx.projectAudience) meta = { ...meta, adminMode: false };
  // What the channel's container is built from is the CHANNEL's posture, not this run's: a per-run
  // `mode` only narrows tools. Resolving mounts from the overridden view dropped an Admin channel's
  // operator-home grant for one API run, which changed the container's mounts — so it waited for
  // every run inside, rebuilt it (killing detached jobs), and the next ordinary turn rebuilt it
  // back. See the runtime resolution below.
  const channelAdminMode = Boolean(meta.adminMode);
  meta = applyRunOverrides(meta, overrides);

  // Per-thread clean override (the "/clean" directive): this thread runs with channel-cleanMode
  // semantics regardless of the channel's own mode. Resolved here (not just in the Slack layer)
  // so folder provisioning, MCP config, and skills all see the same effective meta — and so
  // scheduler/background/recovery turns that land in a clean thread stay clean too.
  if (!meta.cleanMode && (await getThreadClean(entry.slug, threadKey))) meta = { ...meta, cleanMode: true };
  return { channelMeta, threadSettings, runGrants, trustedAdminAuthor, channelAdminMode, meta };
}

export async function recheckSudoAuthority(ctx: AfterSettings): Promise<SudoFacts> {
  const { channelId, authorId, threadKey, origin, untrustedPrincipal, sudoSourceThreadKey, sudoScheduleId, scheduledQuestion, entry, trustedAdminAuthor } = ctx;
  let { meta } = ctx;
  // `/sudo` is sticky to one thread but authority is deliberately NOT sticky: an organization
  // admin must still be an admin on every turn. Background agents may inherit the launching
  // thread's flag through sudoSourceThreadKey, but the same author check applies. A request asked
  // through an intermediary (a delegated origin) never gets the host: refuseUnauthorizedSudo ends
  // that turn with a refusal (../delegated-sudo.ts).
  const sudoKey = sudoSourceThreadKey || threadKey;
  const sudoThread = Boolean(sudoKey && await getThreadSudo(entry.slug, sudoKey));
  const sudoSchedule = Boolean(sudoScheduleId && await (authorizedSudoSchedule as Untyped)({ id: sudoScheduleId, channelId, authorId, origin, untrustedPrincipal }));
  const sudoQuestion = scheduledQuestion?.sourceSudo === true;
  if (ctx.sessionAudience && (sudoThread || sudoSchedule || sudoQuestion)) {
    throw new Error("This turn was admitted to a container before the thread changed to direct-host access. Send a new request under the current settings.");
  }
  if ((sudoThread || sudoSchedule || sudoQuestion) && trustedAdminAuthor && !isDelegatedOrigin(origin)) meta = sudoModeMeta(meta);
  return { sudoKey, sudoThread, sudoSchedule, sudoQuestion, meta };
}
