// The settings service: the five functions every door calls to show and change settings.
//
//   describeSettings       what a door may show, as views
//   settingOptions         the choices of one setting, under a draft of the form
//   doorRuleFor            what this door does with one change (does it need a card?)
//   prepareSettingsChange  everything short of the write, as a plan the door can read back
//   changeSettings         prepare, then commit
//
// The order of the checks is fixed here and is the same for every door; a door contributes facts
// (./types.ts DoorContext), never an order of its own.
//
// Reading (describe and options): the door rule (a definition excluded on this door is not
// returned) → the door's admission (a read it refuses throws SettingsReadRefused) → the
// definition's `readable` rule (default: its change authority) → `optionsReadable` for options.
// At person scope the target is the actor's own account unless the actor is the admin console.
// A choice's options and a toggle's two values are then each judged the way a change to them
// would be (see choicesOf): the door rule of that direction, authority, and the deployment's
// `withheld`. A view lists only what this actor could choose through this door (`accepts`, and
// the values a card would accept), and the stored value, marked `locked`, when they could not
// choose it again; a form draws its choices from that and decides none itself. A form's draft
// shapes a list only through the entries the actor could have set themselves (draftOf).
//
// Preparing: unknown key → the door rule as far as it is known without the stored values (the tool door's
// origin, a definition this door never offers) → the door's admission → the door rule that
// depends on the change (excluded; a card rule without an approved card) → authority, with the
// door's stricter rule when it has one → `withheld` (the deployment refuses the value whoever
// asks) → `appliesTo` → each raw value parsed → each writer plans
// its changes → every setting the plan would move judged like a submitted one → outcomes and the
// read-back sentence. Nothing stored is looked at before the door's admission: from there on
// what a refusal says can depend on the stored values. Each value is parsed early, to know the
// direction of the change, except a value whose parse reads the host (a path): that one is read
// only for an actor the setting's own authority admits (`parseReadsHost`), so a refused actor
// never learns whether a path exists.
//
// Committing, the same at every scope: the door's admission AGAIN → the actor's roles read again
// and authority judged again → the write (thread: one transaction over
// the session's rows; conversation: ONE audited write whose `admit` judges authority on the
// stored record; person: the user store; a setting kept outside the record, the VPN: its control,
// handed both checks again as its `authorize`, see WriterPlan.external) → the audit row, the
// declared side effects, the notice.
// A change is never refused because the session works, on any door: the request that is running
// finishes on what it started with, requests already queued for the session and every later
// message use the new setting, and the result says so (`working`, and the sentence in `notes`).
// Inside the write's transaction, on the rows or record being replaced: what is stored is
// compared with what the door showed (the request's `expected`) or, when the request carried
// none, with what the change was planned on, and a write that finds something else is refused as
// stale; then every setting the write really moves is judged by the door rule and the authority
// its direction has NOW, which need not be the direction it had when the change was prepared.
//
// A change whose new value equals the stored one is not a change: no card and no authority are
// evaluated for it, and it is never written by a writer that stores one field per setting. That
// holds only for an actor who may read the setting: for anybody else an equal value is judged
// like any other, so a refusal never says whether a guess was right. A secret is never compared.
//
// Secrets are structural. Whatever a definition of kind "secret" reads or is handed, only
// { configured } leaves this file: in a view, an outcome, `expected`, the read-back, a refusal
// and an audit row. The last four characters appear in a view only, on a private menu, the
// Activity page and the admin page. On a shared surface the secret is not listed and a change to
// it is refused; only a definition that declares `removableOnShared` may be REMOVED there (a
// removal enters nothing).
import type { ChannelSettings } from "../../config/channel-settings.ts";
import { changeChannelSettings } from "../../config/channel-settings-service.ts";
import { getChannelEntry, getChannelMeta, setUser } from "../../config/store.js";
import { deliveryTargetFor, postNotice } from "../../platforms/notify.js";
import { logEvent } from "../../util/logger.js";
import { StaleThreadSettings, changeThreadRuntime, threadRuntimeRowsAfter } from "../thread-engine.js";
import { logThreadSettingChange } from "./audit.ts";
import { authorityRefusal, doorRuleNeedsChange, doorRuleOf, liveRoles, mayChange, needsNoStanding, settingStanding, standingAt, toolDoorRefusal, type Standing } from "./authority.ts";
import { SettingProblem, SettingsReadRefused, refusalOf } from "./refusal.ts";
import { SETTINGS, type SettingsRegistry } from "./registry.ts";
import { accessWriter } from "./access.ts";
import { policyWriter } from "./policy.ts";
import { postureWriter } from "./posture.ts";
import { personalWriter } from "./personal.ts";
import { runtimeWriter } from "./runtime.ts";
import { workspaceWriter } from "./workspace.ts";
import { directoryWriter } from "./directory.ts";
import { vpnWriter } from "./vpn.ts";
import { sessionBusy } from "./session-busy.ts";
import type {
  AuthorityRule, DoorContext, DoorRule, LevelDefault, PlainValue, PreparedChange, ReadContext, SecretState, SessionFollowed, SettingChange, SettingDefinition, SettingOption, SettingOutcome,
  SettingRefusal, SettingScope, SettingTarget, SettingValue, SettingView, SettingsChangeRequest, SettingsChangeResult,
} from "./types.ts";
import { EFFECT_FAILED, WHILE_WORKING, changedNotice, readBack, secretState, settingSaid, staleText } from "./wording.ts";

// ── What a writer is ──────────────────────────────────────────────────────────────────────────
// A writer plans and stores the settings of one group. It is handed the changes the service
// already admitted and returns what to write at the request's scope; the service performs the
// write, so every scope's transaction, audit row and re-check live in one place.

/** One submitted value: as it arrived, as the definition parsed it, and what is stored now. */
export interface PlannedChange { definition: SettingDefinition; raw: unknown; value: SettingValue; from: SettingValue }
/** The four runtime rows of one session as stored ("" where there is no row). */
export interface ThreadRuntimeRows { engine: string; licensePool: string; model: string; effort: string }
/** The kinds to write; a kind left out is not touched. */
export interface ThreadRuntimeWrite { engine?: string; licensePool?: "" | "any" | string[]; model?: string; effort?: string }
/** One setting that moved. The service turns it into a SettingOutcome (and a secret's values into { configured }). */
export interface OutcomeDiff { key: string; from: unknown; to: unknown }
type UserRecord = Record<string, unknown>;

export interface WriterInput {
  scope: SettingScope;
  target: SettingTarget;
  door: DoorContext;
  ctx: ReadContext;
  /** What to store: every one passed the door rule and authority. */
  changes: PlannedChange[];
  /**
   * Submitted values that equal what is stored, as context for the plan (a harness word in a
   * session already on that harness still says what the person asked for). Only the ones the
   * actor could have changed through this door right now: the door rule and authority passed
   * for each exactly as for a change, and are judged again at the write. An equal value from
   * somebody who may not change the setting never reaches a writer.
   */
  unchanged: PlannedChange[];
}

export interface WriterPlan {
  /** What is stored now, by stored field, each with the setting it belongs to. Becomes `expected`. */
  stored: { field: string; setting: string; value: unknown }[];
  /**
   * A plan holds only on what it was decided on: a commit whose request carried no `expected` of
   * its own is refused as stale when a field of `stored` no longer holds the value planned on.
   * False for a plan that writes its own field beside whatever the others hold by then (a
   * session's effort alone). At thread scope `stored` is the session's four rows (engine,
   * licensePool, model, effort), which is what the store compares, or this is false.
   */
  comparesStored?: boolean;
  /**
   * The `stored` fields as this plan reads them from a record, where that is not the record's
   * own field as it lies there (a license pool kept as text). What a commit compares.
   */
  storedIn?(current: Record<string, unknown>): Record<string, unknown>;
  /** What the change would do, on what is stored now. */
  preview: OutcomeDiff[];
  notes?: string[];
  /**
   * Synchronous, inside the write transaction, on the rows or record being replaced. `outcomes`
   * must name every setting the write moves: the service judges each of them, on its direction
   * between `before` and `after`, before anything is written.
   */
  thread?: { write(rows: ThreadRuntimeRows): ThreadRuntimeWrite | null; outcomes(before: ThreadRuntimeRows, after: ThreadRuntimeRows): OutcomeDiff[] };
  channel?: { patch(current: ChannelSettings): Partial<ChannelSettings> | null; outcomes(before: ChannelSettings, after: ChannelSettings): OutcomeDiff[] };
  person?: {
    patch(current: UserRecord): UserRecord | null;
    outcomes(before: UserRecord, after: UserRecord): OutcomeDiff[];
    /** The user events this change writes; the service adds `via`, the door. Never a secret's value. */
    events?(before: UserRecord, after: UserRecord): { event: string; fields: Record<string, unknown> }[];
  };
  /**
   * The declared side effects, after the write and its audit row. What they answer joins the
   * result: sentences for `notes`, and what a conversation's change did to the session it was
   * made from. Effects that throw do not undo the stored change and never turn its answer into
   * a failure: the service logs the error and says `effectsFailed` in `notes` instead.
   */
  effects?(): Promise<void | { notes?: string[]; session?: SessionFollowed }>;
  /** What is said when `effects` fail (default: ./wording.ts EFFECT_FAILED). */
  effectsFailed?: string;
  /**
   * A setting whose value lives outside the gateway's records (the VPN, in the host service the
   * control runs). Such a plan stores nothing: `stored` is empty, and a request naming it beside
   * any other setting is refused, so no door folds it into a write of its own. At commit, after
   * the door's admission and the actor's authority are judged again on the stored record,
   * `apply` makes the change through the control and answers what moved. `authorize` re-runs
   * both checks at that instant and answers false instead of throwing, for the control's own
   * checks before and after its lock. No `channel_meta_changed` row is written: the control
   * writes its own audit events. An error thrown with a `statusCode` is refused in its own words
   * (400 invalid, 403 authority, 409 withheld, anything else unavailable); one without is
   * refused as unavailable with `failed`.
   */
  external?: { apply(ctx: { authorize(): Promise<boolean> }): Promise<OutcomeDiff[]>; failed: string };
  /**
   * What `effects` would do to the session a conversation's change is made from, on what is
   * stored now: for the read-back of a door that asks before it commits. Decides nothing.
   */
  sessionPreview?(): Promise<SessionFollowed | undefined>;
}

/** Plans the changes of its group. Throws a SettingProblem (./refusal.ts) to refuse. */
export interface SettingWriter { plan(input: WriterInput): Promise<WriterPlan> }
export type SettingWriters = Partial<Record<SettingDefinition["writer"], SettingWriter>>;

export interface SettingsFilter {
  scope?: SettingScope;
  group?: string;
  keys?: readonly string[];
  /** Also list the settings that are slow to read (SettingDefinition.listedOnRequest) without naming their group or key. */
  onRequest?: boolean;
}
export interface SettingsServiceOptions {
  /** Writers beside (or instead of) the built-in ones. A group without a writer cannot be changed. */
  writers?: SettingWriters;
  /** Posts the one line after a change. Default: the conversation's own chat system. */
  post?(notice: { channelId: string; sessionKey: string; text: string }): Promise<unknown>;
}

export { SettingsReadRefused };

// ── Typed outcomes ────────────────────────────────────────────────────────────────────────────
/** What an outcome of a setting of this kind may hold: for a secret, only whether one is stored. */
export type OutcomeValue<K extends SettingView["kind"]> = K extends "secret" ? SecretState : PlainValue;

/** One outcome, typed by the setting's kind: a secret's cannot hold a string. Every outcome the service returns is built here. */
export function settingOutcome<K extends SettingView["kind"]>(
  setting: { key: string; label: string; kind: K }, scope: SettingScope,
  values: { from: OutcomeValue<K>; to: OutcomeValue<K>; effective?: OutcomeValue<K>; inheritedFrom?: SettingView["inheritedFrom"]; levelDefault?: LevelDefault },
): SettingOutcome {
  const effective = values.effective ?? values.to;
  return { key: setting.key, scope, label: setting.label, from: values.from, to: values.to, effective,
    said: settingSaid({ label: setting.label, value: values.to, effective, inheritedFrom: values.inheritedFrom ?? null, ...(values.levelDefault ? { levelDefault: values.levelDefault } : {}) }) };
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? "") === JSON.stringify(b ?? "");
const isSecret = (definition: SettingDefinition): boolean => definition.kind === "secret";
/** A definition's value as it may leave the layer. */
const shown = (definition: SettingDefinition, value: unknown): SettingValue => (isSecret(definition) ? secretState(value) : value as PlainValue);
const SHARED_SECRET = "A secret can be set only where nobody else sees it: open the settings in a private place.";
/** A submitted secret that enters nothing, for a definition that lets a shared surface remove it. */
const removesSecret = (definition: SettingDefinition, raw: unknown): boolean =>
  definition.removableOnShared === true && (raw === null || (typeof raw === "string" && !raw.trim()));
const WHERE: Record<SettingScope, string> = { thread: "one session", channel: "a conversation", person: "a person", gateway: "the gateway" };
/** A candidate value a door accepts only through an approval card (choicesOf). */
const CARD: unique symbol = Symbol("card");
const lastFourShownOn = (door: DoorContext): boolean => (door.door === "menu" && door.surface === "private") || door.door === "activity" || door.door === "admin";

async function defaultPost(notice: { channelId: string; sessionKey: string; text: string }): Promise<unknown> {
  const target = (deliveryTargetFor as (client: unknown, conversationId: string) => unknown)(null, notice.channelId);
  return target ? (postNotice as (target: unknown, options: Record<string, unknown>) => Promise<unknown>)(target, { conversationId: notice.channelId, threadKey: notice.sessionKey, text: notice.text }) : null;
}

export function createSettingsService(registry: SettingsRegistry = SETTINGS, options: SettingsServiceOptions = {}) {
  const writers: SettingWriters = {
    runtime: runtimeWriter, posture: postureWriter, access: accessWriter, policy: policyWriter, person: personalWriter, workspace: workspaceWriter, directory: directoryWriter, vpn: vpnWriter,
    ...(options.writers || {}),
  };
  const post = options.post || defaultPost;

  // ── The target ──────────────────────────────────────────────────────────────────────────────
  type Resolved = { target: SettingTarget; meta: ChannelSettings | null; stored(): Promise<ChannelSettings | null> };
  async function resolve(given: SettingTarget, scope: SettingScope, door: DoorContext, reading: boolean): Promise<Resolved> {
    let slug = str(given.slug);
    if (!slug && given.channelId) slug = str(((await getChannelEntry(given.channelId)) as { slug?: string } | null)?.slug);
    let read: Promise<ChannelSettings | null> | null = null;
    // Authority is judged on the STORED record, whatever record the door resolved for reading.
    const stored = (): Promise<ChannelSettings | null> => (read ??= slug ? getChannelMeta(slug) as Promise<ChannelSettings | null> : Promise.resolve(null));
    const conversation = scope === "thread" || scope === "channel";
    const meta = !conversation ? null : given.meta ?? await stored();
    // A person reads their own settings, whoever the door named; only the admin console reads
    // another's. A change that names nobody is to the actor's own account; one that names
    // somebody else keeps that name and is refused by the `self` rule, never quietly redirected.
    const own = scope === "person" && door.actor.principal !== "admin-console" && (reading || !given.userId);
    const userId = own ? door.actor.accountId : given.userId;
    const target: SettingTarget = { ...given, ...(slug ? { slug } : {}), ...(userId ? { userId } : {}) };
    return { target, meta, stored };
  }

  /** Why this scope cannot be addressed on this target, or "". */
  function scopeProblem(definition: SettingDefinition, scope: SettingScope, target: SettingTarget): string {
    if (!definition.scopes.includes(scope)) return `${definition.label} is not a setting of ${WHERE[scope]}.`;
    if (scope === "thread" && !(target.slug && target.sessionKey)) return `${definition.label} needs a session to apply to.`;
    if (scope === "channel" && !target.slug) return `${definition.label} needs a conversation to apply to.`;
    if (scope === "person" && !target.userId) return `${definition.label} needs a person to apply to.`;
    return "";
  }

  const contextOf = (scope: SettingScope, at: Resolved, door: DoorContext, cache = new Map<string, unknown>()): ReadContext => ({ scope, target: at.target, door, meta: at.meta, cache });

  /** The first rule the actor does not satisfy, or null. A user record is read only when a rule needs one. */
  function authorityOf(door: DoorContext, at: Resolved) {
    let standing: Standing | null = null;
    return async (rules: readonly AuthorityRule[]): Promise<AuthorityRule | null> => {
      for (const rule of rules) {
        if (!standing && !needsNoStanding(rule, door.actor)) standing = await settingStanding(door.actor, at.target, await at.stored());
        if (!mayChange(rule, standing, door.actor)) return rule;
      }
      return null;
    };
  }

  /** Who may read a setting. Default: its change authority, on a change of nothing. */
  const readableRule = (definition: SettingDefinition, scope: SettingScope, stored: SettingValue): AuthorityRule =>
    (definition.readable ? definition.readable(scope) : definition.authority(scope, { from: stored, to: stored }));

  /** The authority a change needs on this door: the setting's own, and the door's when it adds one. */
  function rulesFor(definition: SettingDefinition, scope: SettingScope, change: { from: SettingValue; to: SettingValue }, rule: DoorRule): AuthorityRule[] {
    const own = definition.authority(scope, change);
    if (rule !== "open" && "stricter" in rule) return [own, rule.stricter];
    // An approved card: the person who clicked is the actor, and must be who the card needs.
    if (rule !== "open" && "card" in rule) return [own, rule.needs];
    return [own];
  }

  // ── Reading ─────────────────────────────────────────────────────────────────────────────────
  type Admitted = { definition: SettingDefinition; ctx: ReadContext; current: Awaited<ReturnType<SettingDefinition["read"]>>; rule: DoorRule };

  /** One setting past the read rules (all but the door's admission), or null when it is not shown. */
  async function admitRead(definition: SettingDefinition, scope: SettingScope, at: Resolved, door: DoorContext, may: ReturnType<typeof authorityOf>, cache: Map<string, unknown>): Promise<Admitted | null> {
    if (scopeProblem(definition, scope, at.target)) return null;
    if (isSecret(definition) && door.surface === "shared") return null;
    if (definition.appliesTo?.(at.target, at.meta)) return null;
    const ctx = contextOf(scope, at, door, cache);
    const current = await definition.read(ctx);
    const value = shown(definition, current.value);
    const rule = doorRuleOf(definition, door, { scope, from: value, to: value });
    if (rule !== "open" && "excluded" in rule) return null;
    if (await may([readableRule(definition, scope, current.value)])) return null;
    return { definition, ctx, current, rule };
  }

  /** A definition's rule on this door when it is known without its values, else null. */
  const ruleWithoutValues = (definition: SettingDefinition, scope: SettingScope, door: DoorContext): DoorRule | null =>
    (doorRuleNeedsChange(definition, door) ? null : doorRuleOf(definition, door, { scope, from: "", to: "" }));
  /** Why this door never offers the definition, whatever its values; "" when it may. */
  const excludedOutright = (definition: SettingDefinition, scope: SettingScope, door: DoorContext): string => {
    const rule = ruleWithoutValues(definition, scope, door);
    return rule && rule !== "open" && "excluded" in rule ? rule.excluded || "This setting is not offered here." : "";
  };
  /** The door's own admission for a read. A list of views has no place for a refusal: it is thrown. */
  async function admitReading(door: DoorContext, key: string): Promise<void> {
    const refusal = await admitted(door, key);
    if (refusal) throw new SettingsReadRefused(refusal);
  }

  function scopesOf(target: SettingTarget, door: DoorContext, filter: SettingsFilter): SettingScope[] {
    if (filter.scope) return [filter.scope];
    const scopes: SettingScope[] = [];
    if (target.sessionKey && (target.slug || target.channelId)) scopes.push("thread");
    if (target.slug || target.channelId) scopes.push("channel");
    if (target.userId || door.actor.principal === "person") scopes.push("person");
    return scopes;
  }

  async function describeSettings(target: SettingTarget, door: DoorContext, filter: SettingsFilter = {}): Promise<SettingView[]> {
    if (toolDoorRefusal(door)) return [];
    const named = (definition: SettingDefinition): boolean => filter.group === definition.group || Boolean(filter.keys?.includes(definition.key));
    const wanted = registry.all().filter((definition) => (!filter.group || definition.group === filter.group) && (!filter.keys || filter.keys.includes(definition.key))
      && (!definition.listedOnRequest || filter.onRequest === true || named(definition)));
    const pairs = scopesOf(target, door, filter).flatMap((scope) => wanted.filter((definition) => definition.scopes.includes(scope) && !excludedOutright(definition, scope, door)).map((definition) => ({ definition, scope })));
    if (!pairs.length) return [];
    await admitReading(door, "");
    const views: SettingView[] = [];
    const resolved = new Map<SettingScope, { at: Resolved; may: ReturnType<typeof authorityOf>; cache: Map<string, unknown> }>();
    for (const { definition, scope } of pairs) {
      if (!resolved.has(scope)) {
        const at = await resolve(target, scope, door, true);
        resolved.set(scope, { at, may: authorityOf(door, at), cache: new Map() });
      }
      const { at, may, cache } = resolved.get(scope)!;
      const admitted = await admitRead(definition, scope, at, door, may, cache);
      if (!admitted) continue;
      const { ctx, current, rule } = admitted;
      const value = shown(definition, current.value), effective = shown(definition, current.effective);
      const listable = Boolean(definition.options) && (!definition.optionsReadable || !(await may([definition.optionsReadable])));
      // Editable: the actor could commit a change through this door right now, with no card.
      const card = rule !== "open" && "card" in rule;
      const failing = card ? null : await may(rulesFor(definition, scope, { from: current.value, to: current.value }, rule));
      // Called once per view: a list may ask its provider (the model list does).
      const choices = await choicesOf(admitted, scope, at, may, listable ? await definition.options!(ctx, {}) : null);
      // Nothing but the stored value could be chosen, because of a rule or a fact that says why.
      const held = !card && !failing && Boolean(choices.onlyStored);
      const view: SettingView = {
        key: definition.key, scope, group: definition.group, label: definition.label, description: definition.description, kind: definition.kind,
        value, effective, inheritedFrom: current.inheritedFrom,
        ...(current.levelDefault ? { levelDefault: current.levelDefault } : {}),
        options: choices.options,
        accepts: choices.accepts,
        dependsOn: [...(definition.dependsOn || [])],
        ...(definition.multiline ? { multiline: true as const } : {}),
        ...(typeof current.detail === "string" && current.detail ? { detail: current.detail } : {}),
        editable: !card && !failing && !held,
        reason: card ? (rule as { why: string }).why : failing ? authorityRefusal(failing, at.meta) : held ? choices.onlyStored : "",
        said: settingSaid({ label: definition.label, value, effective, inheritedFrom: current.inheritedFrom, ...(current.levelDefault ? { levelDefault: current.levelDefault } : {}) }),
      };
      if (isSecret(definition) && lastFourShownOn(door) && typeof current.value === "string" && current.value) view.last4 = current.value.slice(-4);
      views.push(view);
    }
    return views;
  }

  async function settingOptions(key: string, scope: SettingScope, target: SettingTarget, door: DoorContext, draft: Record<string, SettingValue> = {}): Promise<SettingOption[]> {
    const definition = registry.get(key);
    if (!definition?.options || toolDoorRefusal(door) || excludedOutright(definition, scope, door)) return [];
    await admitReading(door, definition.key);
    const at = await resolve(target, scope, door, true);
    const may = authorityOf(door, at);
    const admitted = await admitRead(definition, scope, at, door, may, new Map());
    if (!admitted) return [];
    if (definition.optionsReadable && await may([definition.optionsReadable])) return [];
    const trusted = await draftOf(draft, scope, target, door, { scope, at, may });
    return (await choicesOf(admitted, scope, at, may, await definition.options(admitted.ctx, trusted))).options || [];
  }

  /**
   * The entries of a form's draft this actor could have put there: each names a setting they
   * could change through this door now, at the scope it is asked at (else the conversation's),
   * and whose options they may read. A list is drawn under the rest only — never under a value
   * the actor could not choose (a member's unsaved "no harness lock" lists what the stored lock
   * refuses, and the licenses an admin's lock keeps out of sight).
   */
  async function draftOf(draft: Record<string, SettingValue>, scope: SettingScope, target: SettingTarget, door: DoorContext, asked: { scope: SettingScope; at: Resolved; may: ReturnType<typeof authorityOf> }): Promise<Record<string, SettingValue>> {
    const trusted: Record<string, SettingValue> = {};
    const scopes = new Map<SettingScope, { at: Resolved; may: ReturnType<typeof authorityOf> }>([[asked.scope, asked]]);
    for (const [key, value] of Object.entries(draft)) {
      const definition = registry.get(key);
      if (!definition) continue;
      const where = definition.scopes.includes(scope) ? scope : definition.scopes.includes("channel") ? "channel" : null;
      if (!where || excludedOutright(definition, where, door)) continue;
      if (!scopes.has(where)) { const at = await resolve(target, where, door, true); scopes.set(where, { at, may: authorityOf(door, at) }); }
      const { at, may } = scopes.get(where)!;
      const admitted = await admitRead(definition, where, at, door, may, new Map());
      if (!admitted) continue;
      const { rule, current } = admitted;
      if (rule !== "open" && "card" in rule) continue;
      if (await may(rulesFor(definition, where, { from: current.value, to: current.value }, rule))) continue;
      if (definition.optionsReadable && await may([definition.optionsReadable])) continue;
      trusted[key] = value;
    }
    return trusted;
  }

  /**
   * Which values of one admitted setting this actor may choose through this door now. Each
   * candidate (a choice's listed options, a toggle's true and false) is judged as a change to it
   * would be: the value parsed (one that does not parse is no choice), the door rule of that
   * direction (excluded: not offered; a card: offered, `card`, not accepted), authority with the
   * door's stricter rule, then the deployment's `withheld`. The stored value is judged as being
   * chosen again, from elsewhere (a toggle from its other value, a choice from nothing): what an
   * organization admin put in place stays listed, `locked`, for somebody who could not choose it.
   * Authority reads the actor's standing once per call (authorityOf), however many candidates.
   *
   * `onlyStored`: when nothing but the stored value is accepted, the words of the first value that
   * was not (the stored value's last); "" otherwise. A setting with no candidate
   * list (text, a secret, a list, a choice whose options are not listed) accepts null, and is
   * asked `withheld` with the stored value on both sides: words mean no change is accepted.
   */
  async function choicesOf(admitted: Admitted, scope: SettingScope, at: Resolved, may: ReturnType<typeof authorityOf>, listed: SettingOption[] | null): Promise<{ options: SettingOption[] | null; accepts: SettingValue[] | null; onlyStored: string }> {
    const { definition, ctx, current } = admitted;
    const toggle = definition.kind === "toggle", choice = definition.kind === "choice" && listed !== null;
    if (!toggle && !choice) return { options: listed, accepts: null, onlyStored: definition.withheld?.(ctx, { from: current.value, to: current.value }) || "" };
    const candidates: { raw: string | boolean; option?: SettingOption }[] = toggle ? [{ raw: true }, { raw: false }] : listed!.map((option) => ({ raw: option.value, option }));
    const options: SettingOption[] = [], accepted: { raw: string | boolean; to: SettingValue }[] = [];
    const refused: { stored: boolean; why: string }[] = [];
    for (const { raw, option } of candidates) {
      let to: SettingValue;
      try { to = definition.parse(raw, ctx); } catch { continue; }
      const stored = same(to, current.value);
      const from: SettingValue = !stored ? current.value : toggle ? !to : "";
      const why = await refusedChoice(definition, scope, at, may, ctx, { from, to });
      if (why === CARD) {
        if (option) options.push({ ...option, card: true });
      } else if (why) {
        refused.push({ stored, why });
        if (stored && option) options.push({ ...option, locked: true });
      } else {
        accepted.push({ raw, to });
        if (option) options.push(option);
      }
    }
    const nothingElse = !accepted.some(({ to }) => !same(to, current.value));
    const first = refused.find((item) => !item.stored) || refused[0];
    return { options: choice ? options : null, accepts: accepted.map(({ raw }) => raw), onlyStored: nothingElse && first ? first.why : "" };
  }

  /** Why a change to one candidate value is not accepted here: its words, CARD, or "" when it is. */
  async function refusedChoice(definition: SettingDefinition, scope: SettingScope, at: Resolved, may: ReturnType<typeof authorityOf>, ctx: ReadContext, change: { from: SettingValue; to: SettingValue }): Promise<string | typeof CARD> {
    const rule = doorRuleOf(definition, ctx.door, { scope, from: shown(definition, change.from), to: shown(definition, change.to) });
    if (rule !== "open" && "excluded" in rule) return rule.excluded || "This setting is not offered here.";
    if (rule === "open" || !("card" in rule)) {
      const failing = await may(rulesFor(definition, scope, change, rule));
      if (failing) return authorityRefusal(failing, at.meta);
    }
    // A value the deployment withholds is refused whoever asks, an approval card included.
    return definition.withheld?.(ctx, change) || (rule !== "open" && "card" in rule ? CARD : "");
  }

  async function doorRuleFor(key: string, scope: SettingScope, target: SettingTarget, door: DoorContext, change: { value?: unknown } = {}): Promise<DoorRule> {
    const definition = registry.get(key);
    if (!definition) return { excluded: `There is no setting called ${JSON.stringify(String(key))}.` };
    const shut = toolDoorRefusal(door);
    if (shut) return { excluded: shut };
    if (isSecret(definition) && door.surface === "shared" && !(Object.hasOwn(change, "value") && removesSecret(definition, change.value))) return { excluded: SHARED_SECRET };
    const known = ruleWithoutValues(definition, scope, door);
    if (known) return known;
    const at = await resolve(target, scope, door, false);
    const problem = scopeProblem(definition, scope, at.target);
    if (problem) return { excluded: problem };
    // The rule depends on what is stored: that is looked at only for somebody the door admits.
    const admission = await admitted(door, definition.key);
    if (admission) return { excluded: admission.text };
    const ctx = contextOf(scope, at, door);
    const current = await definition.read(ctx);
    let to: unknown = current.value;
    // A value whose parse reads the host is read only for somebody who may change the setting.
    const readable = Object.hasOwn(change, "value") && !(await hostReadRefused(definition, scope, current.value, authorityOf(door, at)));
    if (readable) { try { to = definition.parse(change.value, ctx); } catch { /* an unreadable value is refused when the change is prepared */ } }
    return doorRuleOf(definition, door, { scope, from: shown(definition, current.value), to: shown(definition, to) });
  }

  // ── Changing ────────────────────────────────────────────────────────────────────────────────
  type Entry = PlannedChange & { rule: DoorRule; rules: AuthorityRule[]; unchanged: boolean; parseError: unknown };

  async function prepareSettingsChange(request: SettingsChangeRequest, door: DoorContext): Promise<PreparedChange | { refusal: SettingRefusal }> {
    const { scope } = request;
    const submitted: SettingChange[] = Array.isArray(request.changes) ? request.changes : [];
    // What must never be said back: a secret's submitted value and its stored one.
    const unsayable = new Set<string>();
    const refuse = (refusal: SettingRefusal): { refusal: SettingRefusal } => {
      const leaks = (text: unknown): boolean => typeof text === "string" && [...unsayable].some((secret) => text.includes(secret));
      if (!leaks(refusal.text) && !leaks(JSON.stringify(refusal.detail ?? null)) && !leaks(JSON.stringify(refusal.options ?? null))) return { refusal };
      return { refusal: { code: refusal.code, key: refusal.key, ...(refusal.needs ? { needs: refusal.needs } : {}), text: "That value was not accepted." } };
    };

    // Unknown key.
    const definitions: { definition: SettingDefinition; raw: unknown }[] = [];
    for (const change of submitted) {
      const definition = registry.get(change?.key);
      if (!definition) return refuse({ code: "unknown", key: String(change?.key ?? ""), text: `There is no setting called ${JSON.stringify(String(change?.key ?? ""))}.` });
      if (definitions.some((entry) => entry.definition === definition)) return refuse({ code: "invalid", key: definition.key, text: `${definition.label} was submitted twice.` });
      definitions.push({ definition, raw: change.value });
    }
    const firstKey = definitions[0]?.definition.key || "";

    // The door rule, as far as it is known without the stored values: the tool door's origin,
    // the scope, a secret on a shared surface, a definition this door never offers.
    const shut = toolDoorRefusal(door);
    if (shut) return refuse({ code: "door", key: firstKey, text: shut });
    const at = await resolve(request.target, scope, door, false);
    const ctx: ReadContext = { ...contextOf(scope, at, door), submitted: new Map(definitions.map(({ definition, raw }) => [definition.key, raw])) };
    for (const { definition, raw } of definitions) {
      const problem = scopeProblem(definition, scope, at.target);
      if (problem) return refuse({ code: "not-applicable", key: definition.key, text: problem });
      if (isSecret(definition)) {
        if (typeof raw === "string" && raw) unsayable.add(raw);
        if (door.surface === "shared" && !removesSecret(definition, raw)) return refuse({ code: "door", key: definition.key, text: SHARED_SECRET });
      }
      const never = excludedOutright(definition, scope, door);
      if (never) return refuse({ code: "door", key: definition.key, text: never });
    }

    // The door's own admission, before anything stored is looked at: every refusal from here on
    // may depend on a stored value, and only somebody the door admits is told that much.
    const admission = await admitted(door, firstKey);
    if (admission) return refuse(admission);

    // The door rule that depends on the change.
    const may = authorityOf(door, at);
    const entries: Entry[] = [];
    for (const { definition, raw } of definitions) {
      // Read and parsed here only to know the direction of the change; a value that does not
      // parse is refused at its own step below.
      const current = await definition.read(ctx);
      if (isSecret(definition) && typeof current.value === "string" && current.value) unsayable.add(current.value);
      let value: SettingValue = current.value, parseError: unknown = null;
      // A value whose parse reads the host (a path) is not read for somebody the setting's own
      // authority refuses: that refusal comes first below, and says nothing about the value.
      const refused = await hostReadRefused(definition, scope, current.value, may);
      if (refused) parseError = new SettingProblem({ code: "authority", needs: refused, text: authorityRefusal(refused, await at.stored()) });
      else { try { value = definition.parse(raw, ctx); } catch (error) { parseError = error || new Error("That value was not accepted."); } }
      const direction = { from: shown(definition, current.value), to: shown(definition, value) };
      const rule = doorRuleOf(definition, door, { scope, ...direction });
      if (rule !== "open" && "excluded" in rule) return refuse({ code: "door", key: definition.key, text: rule.excluded });
      // A value equal to the stored one is no change, for somebody who may read the setting.
      // For anybody else it is judged like any other value, or the answer would say whether a
      // guess was right; a secret is never compared at all.
      const unchanged = !parseError && !isSecret(definition) && same(value, current.value) && !(await may([readableRule(definition, scope, current.value)]));
      entries.push({ definition, raw, value, from: current.value, rule, rules: rulesFor(definition, scope, { from: current.value, to: value }, rule), unchanged, parseError });
    }
    const needsCard = (entry: Entry): boolean => entry.rule !== "open" && "card" in entry.rule && !door.cardApproved;
    const changing = entries.filter((entry) => !entry.unchanged);
    for (const { definition, rule } of changing) {
      if (rule !== "open" && "card" in rule && !door.cardApproved) return refuse({ code: "card", key: definition.key, needs: rule.needs, text: rule.why });
    }

    // Authority, with the door's stricter rule when it has one.
    for (const entry of changing) {
      const failing = await may(entry.rules);
      if (failing) return refuse({ code: "authority", key: entry.definition.key, needs: failing, text: authorityRefusal(failing, await at.stored()) });
    }
    // A value the deployment refuses whoever asks (an entitlement, a provider not set up). The
    // store's own gate stays behind it, at the write.
    for (const entry of changing) {
      const words = entry.parseError ? null : entry.definition.withheld?.(ctx, { from: entry.from, to: entry.value });
      if (words) return refuse({ code: "withheld", key: entry.definition.key, text: words });
    }
    // A writer is handed an unchanged value only from somebody who could have changed it here.
    const context: Entry[] = [];
    for (const entry of entries) {
      if (entry.unchanged && !needsCard(entry) && !(await may(entry.rules))) context.push(entry);
    }
    // Everything a writer reads is judged again at the write.
    const judged = [...changing, ...context];

    for (const entry of entries) {
      const reason = entry.definition.appliesTo?.(at.target, at.meta);
      if (reason) return refuse({ code: "not-applicable", key: entry.definition.key, text: reason });
    }
    for (const entry of entries) {
      if (entry.parseError) return refuse(refusalOf(entry.parseError, entry.definition.key));
    }

    // Each writer plans its changes.
    const plans: WriterPlan[] = [];
    const planners = [...new Set(entries.map((entry) => entry.definition.writer))];
    for (const name of planners) {
      const mine = entries.filter((entry) => entry.definition.writer === name);
      const writer = writers[name];
      if (!writer) return refuse({ code: "unavailable", key: mine[0].definition.key, text: `${mine[0].definition.label} cannot be changed here yet.` });
      try {
        plans.push(await writer.plan({ scope, target: at.target, door, ctx, changes: mine.filter((entry) => changing.includes(entry)), unchanged: mine.filter((entry) => context.includes(entry)) }));
      } catch (error) {
        return refuse(refusalOf(error, mine[0].definition.key));
      }
    }
    if (plans.filter((plan) => plan.thread).length > 1) throw new TypeError("Only one writer may write a session's rows in one change.");
    // A setting kept outside the record changes on its own: never beside another one, so no door
    // folds it into a write of its own (and a write of several never half-happens).
    const external = plans.find((plan) => plan.external);
    if (external && entries.length > 1) {
      const outside = entries.find((entry) => entry.definition.writer === planners[plans.indexOf(external)])!;
      return refuse({ code: "invalid", key: outside.definition.key, text: `${outside.definition.label} changes on its own: change it separately.` });
    }
    if (external && (external.thread || external.channel || external.person)) throw new TypeError("A plan kept outside the record writes no record.");

    // Outcomes and the read-back.
    type Moved = { definition: SettingDefinition; diff: OutcomeDiff };
    /** The settings a writer reports as moved (a secret always: its values are never compared). */
    const movedOf = (diffs: OutcomeDiff[]): Moved[] => diffs.flatMap((diff) => {
      const definition = registry.get(diff.key);
      if (!definition) throw new TypeError(`A settings writer reported an outcome for ${JSON.stringify(diff.key)}, which is not a setting.`);
      return same(diff.from, diff.to) && !isSecret(definition) ? [] : [{ definition, diff }];
    });
    /** One outcome. A secret's is built from { configured } alone: the type refuses anything else. */
    const outcomeOf = ({ definition, diff }: Moved, now?: { effective: unknown; inheritedFrom: SettingView["inheritedFrom"]; levelDefault?: LevelDefault }): SettingOutcome => {
      const { key, label } = definition, inheritedFrom = now?.inheritedFrom ?? null;
      const levelDefault = now?.levelDefault ? { levelDefault: now.levelDefault } : {};
      if (definition.kind === "secret") {
        return settingOutcome({ key, label, kind: definition.kind }, scope, { from: secretState(diff.from), to: secretState(diff.to), ...(now ? { effective: secretState(now.effective) } : {}), inheritedFrom });
      }
      return settingOutcome({ key, label, kind: definition.kind }, scope, { from: diff.from as PlainValue, to: diff.to as PlainValue, ...(now ? { effective: now.effective as PlainValue } : {}), inheritedFrom, ...levelDefault });
    };
    const outcomesOf = (diffs: OutcomeDiff[]): SettingOutcome[] => movedOf(diffs).map((moved) => outcomeOf(moved));

    /**
     * Authority on one record, with the actor's roles read at this instant: synchronous, so it
     * can run inside a write's transaction on the record being replaced.
     */
    const judgeOn = (current: ChannelSettings | null) => {
      let standing: Standing | null = null;
      const check = (rules: readonly AuthorityRule[], key: string): void => {
        for (const rule of rules) {
          if (!standing && !needsNoStanding(rule, door.actor)) standing = standingAt(liveRoles(door.actor), door.actor, current, at.target);
          if (!mayChange(rule, standing, door.actor)) throw new SettingProblem({ code: "authority", key, needs: rule, text: authorityRefusal(rule, current) });
        }
      };
      return {
        /** Every submitted value a writer was handed, by the rules it passed when the change was prepared. */
        entries(): void {
          for (const entry of judged) check(entry.rules, entry.definition.key);
        },
        /**
         * Every setting a write moves, submitted or moved along with one, by the door rule and
         * the authority of the direction it has between these two values.
         */
        moves(diffs: OutcomeDiff[]): void {
          for (const { definition, diff } of movedOf(diffs)) {
            const rule = doorRuleOf(definition, door, { scope, from: shown(definition, diff.from), to: shown(definition, diff.to) });
            if (rule !== "open" && "excluded" in rule) throw new SettingProblem({ code: "door", key: definition.key, text: rule.excluded });
            if (rule !== "open" && "card" in rule && !door.cardApproved) throw new SettingProblem({ code: "card", key: definition.key, needs: rule.needs, text: rule.why });
            check(rulesFor(definition, scope, { from: diff.from as SettingValue, to: diff.to as SettingValue }, rule), definition.key);
          }
        },
      };
    };
    // What the plan would move, judged now as it will be at the write.
    try { judgeOn(await at.stored()).moves(plans.flatMap((plan) => plan.preview)); } catch (error) { return refuse(refusalOf(error, firstKey)); }

    const outcomes = outcomesOf(plans.flatMap((plan) => plan.preview));
    const expected: Record<string, SettingValue> = {};
    const secretFields = new Set<string>();
    // What each plan was decided on: compared at the write when the request carried no `expected`.
    const plannedOn: Record<string, SettingValue> = {};
    for (const plan of plans) {
      for (const item of plan.stored) {
        const definition = registry.get(item.setting);
        if (!definition) throw new TypeError(`A settings writer reported a stored field for ${JSON.stringify(item.setting)}, which is not a setting.`);
        if (isSecret(definition)) secretFields.add(item.field);
        expected[item.field] = shown(definition, item.value ?? "");
        if (plan.comparesStored !== false) plannedOn[item.field] = expected[item.field];
      }
    }
    const compared = request.expected || plannedOn;
    const notes = plans.flatMap((plan) => plan.notes || []);
    const { slug, sessionKey, channelId, userId } = { slug: str(at.target.slug), sessionKey: str(at.target.sessionKey), channelId: str(at.target.channelId) || str(at.meta?.channelId), userId: str(at.target.userId) };

    /** What is stored is no longer what the door showed, or what the change was planned on. */
    const assertExpected = (current: Record<string, unknown>): void => {
      const read: Record<string, unknown> = { ...current };
      for (const plan of plans) Object.assign(read, plan.storedIn?.(current) || {});
      for (const [field, value] of Object.entries(compared)) {
        const stored = secretFields.has(field) ? secretState(read[field]) : read[field];
        if (!same(stored, value)) throw new SettingProblem({ code: "stale", text: staleText(scope), detail: { kind: "stale" } });
      }
    };
    const diffsOfChannel = (before: ChannelSettings, after: ChannelSettings): OutcomeDiff[] => plans.flatMap((plan) => plan.channel?.outcomes(before, after) || []);
    /** The keys to write over `current`, once the write they make is one the actor may make on it. */
    const channelPatchOf = (current: ChannelSettings): Partial<ChannelSettings> | null => {
      assertExpected(current);
      const patch: Partial<ChannelSettings> = {};
      for (const plan of plans) Object.assign(patch, plan.channel?.patch(current) || {});
      if (!Object.keys(patch).length) return null;
      judgeOn(current).moves(diffsOfChannel(current, { ...current, ...patch }));
      return patch;
    };

    // What the side effects answered (WriterPlan.effects), for the result of this change.
    const effectNotes: string[] = [];
    let followed: SessionFollowed | undefined;
    type Stored = Extract<SettingsChangeResult, { ok: true }>;
    const withEffects = (result: Stored): Stored => ({ ...result, notes: [...result.notes, ...effectNotes], ...(followed ? { session: followed } : {}) });

    /**
     * After a write: outcomes with what now applies, the side effects, the notice line. `reread`
     * false: the diffs already say what applies (an external change answers what its control
     * read after it), and the setting is not read again.
     */
    const finish = async (diffs: OutcomeDiff[], { reread = true }: { reread?: boolean } = {}): Promise<SettingOutcome[]> => {
      const fresh = !reread ? null : contextOf(scope, at.meta && scope === "channel" ? { ...at, meta: (await getChannelMeta(slug) as ChannelSettings | null) ?? at.meta } : at, door);
      const changed: SettingOutcome[] = [];
      for (const moved of movedOf(diffs)) {
        let now: Awaited<ReturnType<SettingDefinition["read"]>> | undefined;
        if (fresh) { try { now = await moved.definition.read(fresh); } catch { /* the change is stored; an outcome without the inherited value is still true */ } }
        changed.push(outcomeOf(moved, now));
      }
      for (const plan of plans) {
        let done: Awaited<ReturnType<NonNullable<WriterPlan["effects"]>>>;
        try { done = await plan.effects?.(); } catch (error) {
          // The change is stored. What should have followed it and did not is said in the
          // answer, which stays the answer of a stored change (and the notice is still posted).
          console.warn(`[settings] a stored change's side effect failed: ${messageOf(error)}`);
          effectNotes.push(plan.effectsFailed || EFFECT_FAILED);
          continue;
        }
        if (done?.notes?.length) effectNotes.push(...done.notes);
        if (done?.session) followed = done.session;
      }
      // A person's own setting is never said in a conversation: it is theirs, and its value may be private text.
      if (door.announce && changed.length && channelId && scope !== "person") {
        // A notice that cannot be posted does not undo a stored change.
        // In the thread the change was made from, where the door knows it: a conversation's
        // default changed from inside a thread is said there, like the typed command's answer.
        try { await post({ channelId, sessionKey: scope === "thread" || scope === "channel" ? sessionKey : "", text: [changedNotice(changed, scope), ...effectNotes].join(" ") }); } catch (error) { console.warn(`[settings] change notice not posted: ${messageOf(error)}`); }
      }
      return changed;
    };

    /** A refusal at commit time, as a change result. */
    const fail = (refusal: SettingRefusal): SettingsChangeResult => ({ ok: false, refusal: refuse(refusal).refusal });
    let replaced: ChannelSettings | null = null;

    async function commitThread(record: ChannelSettings | null): Promise<SettingsChangeResult> {
      const plan = plans.find((candidate) => candidate.thread);
      if (!plan?.thread) return { ok: true, changed: [], notes };
      // Whether the session has work, read before the write and only to say when the change
      // applies: it is accepted either way. A read that fails says nothing.
      const working = await sessionBusy(channelId, sessionKey, door.lane).catch(() => false);
      // Inside the transaction, on the rows being replaced and before any of them is written:
      // what the write really moves is judged on the direction it has now, with the actor's
      // roles read there. (A session's rows carry no record of who manages the conversation:
      // that record is the one commit() read just before.)
      const write = (rows: ThreadRuntimeRows): ThreadRuntimeWrite | null => {
        const planned = plan.thread!.write(rows);
        const on = judgeOn(record);
        on.entries();
        on.moves(plan.thread!.outcomes(rows, (threadRuntimeRowsAfter as (before: ThreadRuntimeRows, write: ThreadRuntimeWrite | null) => ThreadRuntimeRows)(rows, planned)));
        return planned;
      };
      // What the door showed, when the request carried it; otherwise what the change was planned on.
      const held = request.expected || (Object.keys(plannedOn).length ? plannedOn : null);
      let rows: { before: ThreadRuntimeRows; after: ThreadRuntimeRows };
      try {
        rows = (changeThreadRuntime as (slug: string, key: string, plan: (rows: ThreadRuntimeRows) => ThreadRuntimeWrite | null, options: { expected?: Record<string, unknown> }) => typeof rows)(
          slug, sessionKey, write, held ? { expected: held } : {});
      } catch (error) {
        // In the layer's own words, whichever baseline it was: a door with a card of its own to
        // reopen words the stale case itself, from the refusal's detail.
        if (error instanceof StaleThreadSettings) return fail({ code: "stale", key: firstKey, text: staleText(scope), detail: { kind: "stale" } });
        return fail(refusalOf(error, firstKey));
      }
      const diffs = plan.thread.outcomes(rows.before, rows.after);
      const audited = outcomesOf(diffs);
      await logThreadSettingChange({ channelId, slug, sessionKey, actor: door.actor.accountId, door: door.door, source: door.source, changed: audited.map(({ key, from, to }) => ({ key, from, to })) });
      const changed = await finish(diffs);
      return withEffects(working && changed.length ? { ok: true, changed, notes: [...notes, WHILE_WORKING], working: true } : { ok: true, changed, notes });
    }

    async function commitChannel(): Promise<SettingsChangeResult> {
      if (!plans.some((plan) => plan.channel)) return { ok: true, changed: [], notes };
      // Whether the session the change is made from has work, read before the write and only to
      // say when a reset of that session applies (see commitThread).
      const working = sessionKey ? await sessionBusy(channelId, sessionKey, door.lane).catch(() => false) : false;
      let after: ChannelSettings | null;
      let found = false;
      try {
        // One audited write. `admit` and `patch` run inside the store's transaction on the stored record.
        after = await changeChannelSettings({
          channelId, slug, actor: door.actor.accountId, source: door.source,
          admit: (stored) => { found = Boolean(stored); if (stored) judgeOn(stored).entries(); return stored; },
          patch: (current) => { replaced = structuredClone(current); return channelPatchOf(current); },
        });
      } catch (error) {
        return fail(refusalOf(error, firstKey));
      }
      // A settings change never creates a conversation's record.
      if (!found) return fail({ code: "not-applicable", key: firstKey, text: "This conversation has no settings to change yet." });
      // Nothing to store still runs the declared effects: a default asked for from inside a
      // session applies to that session whether or not the default itself moved.
      const changed = await finish(after && replaced ? diffsOfChannel(replaced, after) : []);
      const stored = withEffects({ ok: true, changed, notes });
      // The session's own rows were changed while it had work: the same sentence as for a change
      // made to the session itself, after what the change did to it.
      return working && followed ? { ...stored, notes: [...stored.notes, WHILE_WORKING], working: true } : stored;
    }

    /**
     * A setting kept outside the record (WriterPlan.external): the control makes the change, and
     * is handed the door's admission and the actor's authority on the stored record, judged
     * again each time it asks, as its own checks before and after its lock.
     */
    async function commitExternal(plan: WriterPlan): Promise<SettingsChangeResult> {
      const control = plan.external!;
      const authorize = async (): Promise<boolean> => {
        if (await admitted(door, firstKey)) return false;
        try { judgeOn(slug ? await getChannelMeta(slug) as ChannelSettings | null : null).entries(); return true; } catch { return false; }
      };
      let diffs: OutcomeDiff[];
      try { diffs = await control.apply({ authorize }); } catch (error) { return fail(externalRefusal(error, firstKey, control.failed)); }
      return withEffects({ ok: true, changed: await finish(diffs, { reread: false }), notes });
    }

    async function commitPerson(): Promise<SettingsChangeResult> {
      const plan = plans.find((candidate) => candidate.person);
      if (!plan?.person) return { ok: true, changed: [], notes };
      let before: UserRecord | null = null, wrote = false;
      let after: UserRecord | null;
      try {
        after = await (setUser as (userId: string, patch: (existing: UserRecord | null) => UserRecord | null) => Promise<UserRecord | null>)(userId, (existing) => {
          // A settings change never creates an account.
          if (!existing) return null;
          const on = judgeOn(null);
          on.entries();
          assertExpected(existing);
          before = structuredClone(existing);
          const patch = plan.person!.patch(existing);
          if (patch) on.moves(plan.person!.outcomes(existing, { ...existing, ...patch }));
          wrote = Boolean(patch);
          return patch;
        });
      } catch (error) {
        return fail(refusalOf(error, firstKey));
      }
      if (!before || !after) return fail({ code: "not-applicable", key: firstKey, text: "That account has no settings yet." });
      if (!wrote) return { ok: true, changed: [], notes };
      for (const { event, fields } of plan.person.events?.(before, after) || []) {
        await (logEvent as (event: string, fields: Record<string, unknown>) => Promise<void>)(event, { ...fields, via: door.door, source: door.source });
      }
      return { ok: true, changed: await finish(plan.person.outcomes(before, after)), notes };
    }

    // What the change would do to the session it is made from, for the read-back only: a
    // preview that cannot be made says nothing, and the change is decided again when it is made.
    let wouldFollow: SessionFollowed | undefined;
    for (const plan of plans) {
      try { wouldFollow = (await plan.sessionPreview?.()) || wouldFollow; } catch { /* nothing to read back */ }
    }

    return {
      outcomes,
      readBack: readBack(outcomes, wouldFollow),
      ...(wouldFollow ? { session: wouldFollow } : {}),
      expected,
      channelPatch(current) {
        if (scope !== "channel") throw new TypeError("channelPatch folds a conversation's settings into a door's own write: this change is not at conversation scope.");
        // Kept outside the record: nothing to fold (and nothing beside it, see `external` above).
        if (external) return null;
        judgeOn(current).entries();
        replaced = structuredClone(current);
        return channelPatchOf(current);
      },
      async settled(after) {
        if (replaced) await finish(diffsOfChannel(replaced, after));
        return { notes: [...effectNotes], ...(followed ? { session: followed } : {}) };
      },
      async commit() {
        // The door's admission again, and the actor's standing again: the conversation's record
        // and the actor's roles are read now, never taken from the prepare.
        const admission = await admitted(door, firstKey);
        if (admission) return fail(admission);
        const record = slug ? await getChannelMeta(slug) as ChannelSettings | null : null;
        try { judgeOn(record).entries(); } catch (error) { return fail(refusalOf(error, firstKey)); }
        if (external) return commitExternal(external);
        if (scope === "thread") return commitThread(record);
        if (scope === "channel") return commitChannel();
        if (scope === "person") return commitPerson();
        return fail({ code: "unavailable", key: firstKey, text: "Gateway-wide settings are changed in the admin dashboard." });
      },
    };
  }

  async function changeSettings(request: SettingsChangeRequest, door: DoorContext): Promise<SettingsChangeResult> {
    const prepared = await prepareSettingsChange(request, door);
    return "refusal" in prepared ? { ok: false, refusal: prepared.refusal } : prepared.commit();
  }

  return { describeSettings, settingOptions, doorRuleFor, prepareSettingsChange, changeSettings };
}

/**
 * For a definition whose parse reads the host (SettingDefinition.parseReadsHost): the rule of its
 * own authority the actor fails on the stored value, or null when the value may be read.
 */
async function hostReadRefused(definition: SettingDefinition, scope: SettingScope, stored: SettingValue, may: (rules: readonly AuthorityRule[]) => Promise<AuthorityRule | null>): Promise<AuthorityRule | null> {
  return definition.parseReadsHost ? may([definition.authority(scope, { from: stored, to: stored })]) : null;
}

/**
 * What an external control's error refuses (WriterPlan.external): its own words by its status
 * code (400 invalid, 403 authority, 409 withheld, anything else unavailable), and `failed` for an
 * error that carries none, whose message was never meant for a person.
 */
function externalRefusal(error: unknown, key: string, failed: string): SettingRefusal {
  if (error instanceof SettingProblem) return refusalOf(error, key);
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  if (typeof status !== "number") return { code: "unavailable", key, text: failed };
  const text = messageOf(error);
  const code: SettingRefusal["code"] = status === 400 ? "invalid" : status === 403 ? "authority" : status === 409 ? "withheld" : "unavailable";
  return { code, key, text, detail: { kind: "worded", text } };
}

/** The door's own proof that the account is in the conversation now: its refusal, or null. */
async function admitted(door: DoorContext, key: string): Promise<SettingRefusal | null> {
  try { await door.admission(); return null; } catch (error) {
    const text = messageOf(error);
    return { code: "authority", key, text, detail: { kind: "worded", text } };
  }
}

export type SettingsService = ReturnType<typeof createSettingsService>;
const service = createSettingsService();
export const describeSettings = service.describeSettings;
export const settingOptions = service.settingOptions;
export const doorRuleFor = service.doorRuleFor;
export const prepareSettingsChange = service.prepareSettingsChange;
export const changeSettings = service.changeSettings;
