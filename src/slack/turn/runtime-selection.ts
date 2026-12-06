// How one Slack message selects the runtime of its thread, after the typed in-thread commands:
// the busy-thread dedupe of a redelivered message, the `:shortcut [:effort]` prefix, the
// conversation's approved-harness refusal, a harness-switch card's choice, the explicit `claude` /
// `codex` directive, the `ask #channel` routing (which keeps its place between the directive and
// /clean), `/clean` on and off, and the session-stamp check that notices a harness switched out
// of band. Moved out of slackMessages.admitted in src/slack/message-pipeline.js, which still
// decides /sudo and the in-thread commands before it and queues and runs the turn after it.
//
// The pins a message writes go through the settings layer by Slack's runtime doors
// (../runtime-door.ts) and the card's shared pin (platforms/harness-switch-choice.ts), so a pin
// stays a pin. What it must keep: the answer texts and refusals, the pins written, the order of
// the steps, the replay trigger (engineSwitched) and that an unacked redelivery never becomes a
// second paid turn.
import { applyEngineDirective } from "../../gateway/engine-directive.ts";
import { dispatchMessageText } from "../../gateway/chat-feature.ts";
import { effectiveMeta as effectiveMetaJs } from "../../gateway/effective-meta.js";
import { channelEngineRefusal as channelEngineRefusalJs } from "../../gateway/channel-engines.js";
import { impliedLicensePool as impliedLicensePoolJs } from "../../gateway/license-pool.js";
import { clearSession, getSessionEngine } from "../../gateway/sessions.js";
import { forgetSessionContext } from "../../gateway/session-context.ts";
import { forgetStoppedTurn as clearStoppedTurn } from "../../gateway/stopped-turn-context.ts";
import { getThreadEngine, resolveThreadEngine, getThreadModel, getThreadClean, setThreadClean } from "../../gateway/thread-engine.js";
import { getDefaultModel, getModelShortcuts as getModelShortcutsJs, isEngineEnabled } from "../../config/settings.js";
import { parseModelShortcut, effortShortcut, EFFORT_SHORTCUT_NAMES } from "../../config/model-shortcuts.js";
import { engineLabel, ENGINE_IDS, modelBelongsToEngine, effortBelongsToModel, effortsForModel } from "../../engines/registry.js";
import { assertEngineSelectable as assertEngineSelectableJs } from "../../engines/selection.js";
import { abortPooled } from "../../engines/session-pool.js";
import { pinHarnessChoice } from "../../platforms/harness-switch-choice.ts";
import { slackRuntimeDoor, storeSlackRuntime } from "../runtime-door.ts";
import { selectionLabel as selectionLabelJs } from "../license-controls.js";
import { busyThreadChoices } from "../busy-thread-choice.js";
import { runQueue } from "../message-lifecycle.js";

type SlackMessage = { channel: string; text?: string; [key: string]: unknown };
/** The Slack Web API call the selection makes (the pipeline's Bolt client). */
export type RuntimeSelectionClient = { chat: { postMessage: (message: SlackMessage) => Promise<unknown> } };
type SlackEvent = { channel: string; user: string; ts: string; thread_ts?: string; [key: string]: unknown };
type Meta = Record<string, unknown>;
// The parts of JavaScript modules this stage uses. The types TypeScript infers from their
// destructuring defaults are narrower than what they accept.
const effectiveMeta = effectiveMetaJs as unknown as (meta: unknown) => Meta;
const channelEngineRefusal = channelEngineRefusalJs as unknown as (meta: unknown, engine: string) => string;
const impliedLicensePool = impliedLicensePoolJs as unknown as (engine: string, meta: Meta) => string;
const getModelShortcuts = getModelShortcutsJs as unknown as () => Record<string, { engine: string; model: string }>;
const assertEngineSelectable = assertEngineSelectableJs as unknown as (engine: string, options: { meta?: unknown }) => Promise<void>;
const selectionLabel = selectionLabelJs as unknown as (selection: { engine: string; pool?: string; meta?: Meta }) => string;

/** A queued task's own selection: what a shortcut picked, kept even if later messages repin. */
export type ShortcutRuntimeOverrides = { engine?: string; licensePool?: string; model?: string; effort: string };

/** The fields of a Slack turn (slackMessages.admitted) the selection reads. */
export type RuntimeSelectionTurn = {
  client: RuntimeSelectionClient;
  event: SlackEvent;
  /** The card handlers' re-entry: a busy-thread choice, or a harness-switch card's pick. */
  options: { busyChoice?: string; engineChoice?: string; engineChoiceSwitch?: boolean; [key: string]: unknown };
  entry: { slug: string; [key: string]: unknown };
  meta: Meta;
  threadKey: string;
  threadOpts: Record<string, unknown>;
  runKey: string;
  files: unknown[];
  /** A fork's first message, re-entering the pipeline: it keeps the fork's own selection. */
  syntheticFork: boolean;
  /** Native /compact passed to the engine: it keeps the thread's selection. */
  compactPassthrough: boolean;
  prompt: string;
};
/**
 * `refused`: the message was answered or dropped here and does not run. Otherwise the turn goes on
 * with `text`; `engineSwitched` makes it replay the earlier thread to a harness that did not mint
 * the thread's session, and `cleanChanged` says this message turned /clean on or off.
 */
export type RuntimeSelection = { refused: true } | {
  refused: false;
  text: string;
  engineSwitched: boolean;
  cleanChanged: boolean;
  threadClean: boolean;
  shortcutRuntimeOverrides: ShortcutRuntimeOverrides | null;
};

const REFUSED: RuntimeSelection = { refused: true };

export async function selectRuntime(turn: RuntimeSelectionTurn): Promise<RuntimeSelection> {
  const { client, event, options, entry, meta, threadKey, threadOpts, runKey, files, syntheticFork, compactPassthrough } = turn;
  const { busyChoice = "", engineChoice = "", engineChoiceSwitch = false } = options;
  let prompt = turn.prompt;
  const post = (text: string) => client.chat.postMessage({ channel: event.channel, ...threadOpts, text });

  // Busy follow-ups are accepted automatically. Keep exact-message dedupe ahead of hydration:
  // an unacked Slack redelivery must not create another paid turn after recovery or reconnect.
  if (runQueue.hasRun(runKey, `${runKey}::${event.ts}`) || (!busyChoice && busyThreadChoices.pendingFor(event.channel, event.ts))) return REFUSED;

  // Set true when this turn switches the thread to a different engine (see the gate below,
  // which replays thread context so the freshly-started engine isn't blind). Fed by TWO
  // signals: the explicit directive here (also covers pre-v4 session rows with no engine
  // stamp), and the session-stamp comparison after the directive blocks (covers switches made
  // out-of-band — the /model wizard, the admin UI, a flipped gateway default).
  let engineSwitched = false;
  let shortcutRuntimeOverrides: ShortcutRuntimeOverrides | null = null;
  // A colon immediately after the bot mention selects a configured model shortcut. The
  // setting is read for each message, so admins can repoint names without restarting Slack.
  // Persist the resolved target on this thread; later edits to the shortcut affect new picks.
  const shortcut = !syntheticFork && !compactPassthrough ? parseModelShortcut(prompt) : null;
  // Anyone who may talk here may pick the license and model for a thread; the channel's allow
  // list is what bounds the pick. A pick outside it is ANSWERED with what is approved here and
  // changes nothing — the thread keeps its selection and the message does not run elsewhere.
  const answeredRefusedPick = async (engine: string) => {
    const refusal = channelEngineRefusal(meta, engine);
    if (refusal) await post(refusal);
    return Boolean(refusal);
  };
  // A retry/switch card already selected the runtime. Keep its choice, but remove the
  // original shortcut prefix before replaying the task to the engine.
  if (shortcut && engineChoice) prompt = shortcut.task;
  const effortOnly = shortcut && !engineChoice ? effortShortcut(shortcut.name) : "";
  // A shortcut's pin: this message's author, admitted above, changing this thread.
  const shortcutDoor = () => slackRuntimeDoor("shortcut", { actor: event.user });
  const pinTarget = { scope: "thread" as const, channelId: event.channel, slug: entry.slug, threadKey, meta };
  if (shortcut && effortOnly) {
    // `:low` / `:mid` / `:medium` / `:high` alone: keep the thread's engine and model, pin effort.
    if (shortcut.effort !== undefined) {
      await post(`\`:${shortcut.name}\` is an effort. Put a model shortcut first (\`:opus :high\`) or use one effort alone.`);
      return REFUSED;
    }
    const engine = await resolveThreadEngine(entry.slug, threadKey, meta);
    const model = [await getThreadModel(entry.slug, threadKey), effectiveMeta(meta).model, getDefaultModel(engine)]
      .find((m) => m && modelBelongsToEngine(m, engine)) || "";
    if (!effortBelongsToModel(effortOnly, engine, model)) {
      const offered = effortsForModel(engine, model).filter((value: string) => EFFORT_SHORTCUT_NAMES.includes(value));
      await post(`Effort \`${effortOnly}\` is not offered by ${model ? `\`${model}\`` : engineLabel(engine)}.${offered.length ? ` Choose ${offered.map((value: string) => `\`:${value}\``).join(", ")}.` : ""}`);
      return REFUSED;
    }
    await storeSlackRuntime(shortcutDoor(), pinTarget, { effort: effortOnly });
    // A queued task keeps the effort it was accepted with, like a model shortcut.
    shortcutRuntimeOverrides = { effort: effortOnly };
    prompt = shortcut.task;
    if (!prompt && files.length === 0) {
      await post(`✅ This thread now uses effort \`${effortOnly}\`${model ? ` with \`${model}\`` : ""}.`);
      return REFUSED;
    }
  } else if (shortcut && !engineChoice) {
    const shortcuts = getModelShortcuts();
    const target = Object.hasOwn(shortcuts, shortcut.name) ? shortcuts[shortcut.name] : null;
    if (!target) {
      await post(`Unknown model shortcut \`:${shortcut.name}\`. Ask an admin to add it in Settings → Model shortcuts.`);
      return REFUSED;
    }
    if (!isEngineEnabled(target.engine) || !modelBelongsToEngine(target.model, target.engine)) {
      await post(`Model shortcut \`:${shortcut.name}\` needs an enabled engine and valid model. Update it in Settings.`);
      return REFUSED;
    }
    if (shortcut.effort !== undefined && (!shortcut.effort || !effortBelongsToModel(shortcut.effort, target.engine, target.model))) {
      await post(`Invalid effort \`:${shortcut.effort}\` for \`${target.model}\`. Choose ${effortsForModel(target.engine, target.model).map((value: string) => `\`:${value}\``).join(", ")}.`);
      return REFUSED;
    }
    await assertEngineSelectable(target.engine, { meta });
    if (await answeredRefusedPick(target.engine)) return REFUSED;
    // Each accepted task keeps its selection even if later queued messages change the pins.
    // A shortcut on a harness's own sign-in asks for the model, not for that one account: the
    // harness's other sign-ins that can serve the model may answer when it cannot. A shortcut
    // on any other license names that license alone.
    const shortcutPool = impliedLicensePool(target.engine, effectiveMeta(meta));
    shortcutRuntimeOverrides = { engine: target.engine, licensePool: shortcutPool, model: target.model, effort: shortcut.effort || "" };
    engineSwitched = (await getThreadEngine(entry.slug, threadKey)) !== target.engine;
    // Effort is model-specific. A prior thread pin must not leak into a new shortcut.
    await storeSlackRuntime(shortcutDoor(), pinTarget, { selection: { engine: target.engine, licensePool: shortcutPool }, model: target.model, effort: shortcut.effort || "" });
    prompt = shortcut.task;
    if (!prompt && files.length === 0) {
      await post(`✅ This thread now uses *${engineLabel(target.engine)}* · \`${target.model}\`${shortcut.effort ? ` · \`${shortcut.effort}\`` : ""}.`);
      return REFUSED;
    }
  }
  // A harness-switch card click: the person chose where this message runs. "Switch" pins the
  // thread there (the same per-thread choice the `claude` / `codex` directive makes); "try
  // again" leaves the thread as it is. Any engine directive in the text was already applied
  // when the message first ran, so it is stripped below but not re-applied over this choice.
  if (!compactPassthrough && engineChoice && ENGINE_IDS.includes(engineChoice) && engineChoiceSwitch) {
    await assertEngineSelectable(engineChoice, { meta });
    if (await answeredRefusedPick(engineChoice)) return REFUSED;
    engineSwitched = (await getThreadEngine(entry.slug, threadKey)) !== engineChoice;
    // The card offers a harness, so its other sign-ins come with it (license-pool.js).
    await pinHarnessChoice({ slug: entry.slug, threadKey, engine: engineChoice, meta: effectiveMeta(meta), actor: event.user, channelId: event.channel });
  }
  // Fork tasks, native compact commands and model shortcuts retain their own selection.
  // Direct and recovered files do not suppress a user's explicit engine directive.
  if (!syntheticFork && !compactPassthrough && !shortcut) {
    const directive = await applyEngineDirective({
      text: prompt, slug: entry.slug, threadKey, meta: effectiveMeta(meta), skipSelection: Boolean(engineChoice),
      actor: event.user, channelId: event.channel,
      validate: async (eng: string) => {
        await assertEngineSelectable(eng, { meta });
        return !await answeredRefusedPick(eng);
      },
    });
    if (directive?.refused) return REFUSED;
    if (directive) {
      if (!engineChoice) engineSwitched = directive.switched;
      prompt = directive.text;
      if (!prompt && files.length === 0) {
        await post(`✅ This thread now uses *${selectionLabel({ engine: directive.engine, pool: directive.licensePool, meta: effectiveMeta(meta) })}*. What would you like me to do?`);
        return REFUSED;
      }
    }
  }

  if (!syntheticFork && files.length === 0 && await dispatchMessageText({
    text: prompt, channelId: event.channel, slug: entry.slug, actor: event.user, threadKey, platform: "slack",
    usage: "Use `ask #channel <your question or request>`.", formatName: (name: string) => "#" + String(name).replace(/^#+/, ""),
  }, (text) => post(text))) return REFUSED;

  // Clean directive: "@bot /clean <message>" runs THIS thread super clean — bare folder, empty
  // strict MCP config (no gateway/Composio/Skills schemas), no skills, no provenance line, no
  // thread replay: just Claude Code's own baseline + the message. Sticky for the thread (the
  // session is built on the bare context, so resumed turns must stay bare); "/clean off"
  // reverts — the NEXT message then starts a re-provisioned turn in the same thread.
  let cleanChanged = false;
  if (!syntheticFork) {
    const cm = /^\/clean\b[\s:,.;–—-]*([\s\S]*)$/i.exec(prompt.trim());
    if (cm) {
      const rest = cm[1].trim();
      // Crossing the clean boundary in EITHER direction rotates the thread's session. The old
      // session was built on the other side's context (bare vs. fully provisioned) — resuming
      // it would bleed that context across the boundary a clean thread exists to enforce. The
      // clearSession tombstone also suppresses thread-history replay and (via clearStoppedTurn)
      // any stopped-turn context, so the next message truly starts fresh; abortPooled evicts a
      // warm process still bound to the old session id.
      const rotateAcrossCleanBoundary = async (targetClean: boolean) => {
        if (targetClean === Boolean(await getThreadClean(entry.slug, threadKey))) return; // no boundary crossed
        await clearSession(entry.slug, threadKey);
        clearStoppedTurn(entry.slug, threadKey);
        abortPooled(runKey);
        forgetSessionContext(event.channel, threadKey);
      };
      if (/^off$/i.test(rest)) {
        await rotateAcrossCleanBoundary(false);
        await setThreadClean(entry.slug, threadKey, false);
        await post("✅ Clean mode is *off* for this thread — the next message starts a fresh session with the channel's normal tools again.");
        return REFUSED;
      }
      await rotateAcrossCleanBoundary(true);
      await setThreadClean(entry.slug, threadKey, true);
      cleanChanged = true;
      prompt = rest;
      if (!prompt && files.length === 0) {
        await post("🧼 This thread is now *clean* — a fresh session with no MCP servers, skills, or gateway context; just the base model + your message. Send the message (or `/clean off` to revert).");
        return REFUSED;
      }
    }
  }
  const threadClean = await getThreadClean(entry.slug, threadKey);

  // Harness-switch detection beyond the explicit directive: the /model wizard's THREAD scope
  // sets the per-thread override out-of-band, so the next message must replay the thread
  // context (run.js starts a fresh session — the new engine can't resume the old one's
  // conversation). Only an explicit per-thread override switches an existing thread; a
  // channel/global harness change does NOT — the thread sticks to the engine that minted its
  // session (run.js decideThreadEngine) and resumes normally, so no replay for those.
  if (!engineSwitched && event.thread_ts) {
    const threadEng = await getThreadEngine(entry.slug, threadKey);
    const mintedEngine = await getSessionEngine(entry.slug, threadKey);
    engineSwitched = Boolean(threadEng && mintedEngine && mintedEngine !== threadEng);
  }

  return { refused: false, text: prompt, engineSwitched, cleanChanged, threadClean, shortcutRuntimeOverrides };
}
