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
// returned) → the door's admission → the definition's `readable` rule (default: its change
// authority) → `optionsReadable` for options. At person scope the target is the actor's own
// account unless the actor is the admin console.
//
// Preparing: unknown key → the busy check, FIRST, on a door that refuses a change while the
// session works → the door rule (excluded; a card rule without an approved card) → the door's
// admission → authority, with the door's stricter rule when it has one → `appliesTo` → each raw
// value parsed → each writer plans its changes → outcomes and the read-back sentence.
//
// Committing, the same at every scope: the door's admission AGAIN → the actor's roles read again
// and authority judged again → on a door that refuses while busy, the session's work read
// directly before the write with no await in between → the write (thread: one transaction over
// the session's rows; conversation: ONE audited write whose `admit` judges authority on the
// stored record; person: the user store) → the audit row, the declared side effects, the notice.
//
// A change whose new value equals the stored one is not a change: no card and no authority are
// evaluated for it, and it is never written by a writer that stores one field per setting.
//
// Secrets are structural. Whatever a definition of kind "secret" reads or is handed, only
// { configured } leaves this file: in a view, an outcome, `expected`, the read-back, a refusal
// and an audit row. The last four characters appear in a view only, on a private menu, the
// Activity page and the admin page. On a shared surface the secret is not listed and a change to
// it is refused.
import type { ChannelSettings } from "../../config/channel-settings.ts";
import { changeChannelSettings } from "../../config/channel-settings-service.ts";
import { getChannelEntry, getChannelMeta, setUser } from "../../config/store.js";
import { deliveryTargetFor, postNotice } from "../../platforms/notify.js";
import { logEvent } from "../../util/logger.js";
import { StaleThreadSettings, changeThreadRuntime } from "../thread-engine.js";
import { logThreadSettingChange } from "./audit.ts";
import { authorityRefusal, doorRuleNeedsChange, doorRuleOf, liveRoles, mayChange, needsNoStanding, settingStanding, standingAt, toolDoorRefusal, type Standing } from "./authority.ts";
import { SettingProblem, refusalOf } from "./refusal.ts";
import { SETTINGS, type SettingsRegistry } from "./registry.ts";
import { runtimeWriter } from "./runtime.ts";
import { laneHasWork, sessionBusy } from "./session-busy.ts";
import type {
  AuthorityRule, DoorContext, DoorRule, PlainValue, PreparedChange, ReadContext, SecretState, SettingChange, SettingDefinition, SettingOption, SettingOutcome,
  SettingRefusal, SettingScope, SettingTarget, SettingValue, SettingView, SettingsChangeRequest, SettingsChangeResult,
} from "./types.ts";
import { changedNotice, readBack, secretState, settingSaid, staleText } from "./wording.ts";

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
   * Submitted values that equal what is stored. Context only: no authority was evaluated for
   * them, so a writer must not store one. (The runtime writer reads them to resolve a selection,
   * which is safe only because its settings are open to every participant: see ./runtime.ts.)
   */
  unchanged: PlannedChange[];
}

export interface WriterPlan {
  /** What is stored now, by stored field, each with the setting it belongs to. Becomes `expected`. */
  stored: { field: string; setting: string; value: unknown }[];
  /** What the change would do, on what is stored now. */
  preview: OutcomeDiff[];
  notes?: string[];
  /** Synchronous, inside the write transaction, on the rows or record being replaced. */
  thread?: { write(rows: ThreadRuntimeRows): ThreadRuntimeWrite | null; outcomes(before: ThreadRuntimeRows, after: ThreadRuntimeRows): OutcomeDiff[] };
  channel?: { patch(current: ChannelSettings): Partial<ChannelSettings> | null; outcomes(before: ChannelSettings, after: ChannelSettings): OutcomeDiff[] };
  person?: {
    patch(current: UserRecord): UserRecord | null;
    outcomes(before: UserRecord, after: UserRecord): OutcomeDiff[];
    /** The user events this change writes; the service adds `via`, the door. Never a secret's value. */
    events?(before: UserRecord, after: UserRecord): { event: string; fields: Record<string, unknown> }[];
  };
  /** The declared side effects, after the write and its audit row. */
  effects?(): Promise<void>;
}

/** Plans the changes of its group. Throws a SettingProblem (./refusal.ts) to refuse. */
export interface SettingWriter { plan(input: WriterInput): Promise<WriterPlan> }
export type SettingWriters = Partial<Record<SettingDefinition["writer"], SettingWriter>>;

export interface SettingsFilter { scope?: SettingScope; group?: string; keys?: readonly string[] }
export interface SettingsServiceOptions {
  /** Writers beside (or instead of) the built-in ones. A group without a writer cannot be changed. */
  writers?: SettingWriters;
  /** Posts the one line after a change. Default: the conversation's own chat system. */
  post?(notice: { channelId: string; sessionKey: string; text: string }): Promise<unknown>;
}

// ── Typed outcomes ────────────────────────────────────────────────────────────────────────────
/** What an outcome of a setting of this kind may hold: for a secret, only whether one is stored. */
export type OutcomeValue<K extends SettingView["kind"]> = K extends "secret" ? SecretState : PlainValue;

/** One outcome, typed by the setting's kind: a secret's cannot hold a string. */
export function settingOutcome<K extends SettingView["kind"]>(
  setting: { key: string; label: string; kind: K }, scope: SettingScope,
  values: { from: OutcomeValue<K>; to: OutcomeValue<K>; effective?: OutcomeValue<K>; inheritedFrom?: SettingView["inheritedFrom"] },
): SettingOutcome {
  const effective = values.effective ?? values.to;
  return { key: setting.key, scope, label: setting.label, from: values.from, to: values.to, effective,
    said: settingSaid({ label: setting.label, value: values.to, effective, inheritedFrom: values.inheritedFrom ?? null }) };
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? "") === JSON.stringify(b ?? "");
const isSecret = (definition: SettingDefinition): boolean => definition.kind === "secret";
/** A definition's value as it may leave the layer. */
const shown = (definition: SettingDefinition, value: unknown): SettingValue => (isSecret(definition) ? secretState(value) : value as PlainValue);
const SHARED_SECRET = "A secret can be set only where nobody else sees it: open the settings in a private place.";
const WHERE: Record<SettingScope, string> = { thread: "one session", channel: "a conversation", person: "a person", gateway: "the gateway" };
const lastFourShownOn = (door: DoorContext): boolean => (door.door === "menu" && door.surface === "private") || door.door === "activity" || door.door === "admin";

async function defaultPost(notice: { channelId: string; sessionKey: string; text: string }): Promise<unknown> {
  const target = (deliveryTargetFor as (client: unknown, conversationId: string) => unknown)(null, notice.channelId);
  return target ? (postNotice as (target: unknown, options: Record<string, unknown>) => Promise<unknown>)(target, { conversationId: notice.channelId, threadKey: notice.sessionKey, text: notice.text }) : null;
}

export function createSettingsService(registry: SettingsRegistry = SETTINGS, options: SettingsServiceOptions = {}) {
  const writers: SettingWriters = { runtime: runtimeWriter, ...(options.writers || {}) };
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
    const readable = definition.readable ? definition.readable(scope) : definition.authority(scope, { from: current.value, to: current.value });
    if (await may([readable])) return null;
    return { definition, ctx, current, rule };
  }

  /** True when a definition's rule on this door is known without its values and shuts the door. */
  const excludedOutright = (definition: SettingDefinition, scope: SettingScope, door: DoorContext): boolean => {
    if (doorRuleNeedsChange(definition, door)) return false;
    const rule = doorRuleOf(definition, door, { scope, from: "", to: "" });
    return rule !== "open" && "excluded" in rule;
  };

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
    const wanted = registry.all().filter((definition) => (!filter.group || definition.group === filter.group) && (!filter.keys || filter.keys.includes(definition.key)));
    const pairs = scopesOf(target, door, filter).flatMap((scope) => wanted.filter((definition) => definition.scopes.includes(scope) && !excludedOutright(definition, scope, door)).map((definition) => ({ definition, scope })));
    if (!pairs.length) return [];
    await door.admission();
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
      const view: SettingView = {
        key: definition.key, scope, group: definition.group, label: definition.label, description: definition.description, kind: definition.kind,
        value, effective, inheritedFrom: current.inheritedFrom,
        options: listable ? await definition.options!(ctx, {}) : null,
        dependsOn: [...(definition.dependsOn || [])],
        editable: !card && !failing,
        reason: card ? (rule as { why: string }).why : failing ? authorityRefusal(failing) : "",
        said: settingSaid({ label: definition.label, value, effective, inheritedFrom: current.inheritedFrom }),
      };
      if (isSecret(definition) && lastFourShownOn(door) && typeof current.value === "string" && current.value) view.last4 = current.value.slice(-4);
      views.push(view);
    }
    return views;
  }

  async function settingOptions(key: string, scope: SettingScope, target: SettingTarget, door: DoorContext, draft: Record<string, SettingValue> = {}): Promise<SettingOption[]> {
    const definition = registry.get(key);
    if (!definition?.options || toolDoorRefusal(door) || excludedOutright(definition, scope, door)) return [];
    await door.admission();
    const at = await resolve(target, scope, door, true);
    const may = authorityOf(door, at);
    const admitted = await admitRead(definition, scope, at, door, may, new Map());
    if (!admitted) return [];
    if (definition.optionsReadable && await may([definition.optionsReadable])) return [];
    return definition.options(admitted.ctx, draft);
  }

  async function doorRuleFor(key: string, scope: SettingScope, target: SettingTarget, door: DoorContext, change: { value?: unknown } = {}): Promise<DoorRule> {
    const definition = registry.get(key);
    if (!definition) return { excluded: `There is no setting called ${JSON.stringify(String(key))}.` };
    const shut = toolDoorRefusal(door);
    if (shut) return { excluded: shut };
    if (isSecret(definition) && door.surface === "shared") return { excluded: SHARED_SECRET };
    if (!doorRuleNeedsChange(definition, door)) return doorRuleOf(definition, door, { scope, from: "", to: "" });
    const at = await resolve(target, scope, door, false);
    const problem = scopeProblem(definition, scope, at.target);
    if (problem) return { excluded: problem };
    const ctx = contextOf(scope, at, door);
    const current = await definition.read(ctx);
    let to: unknown = current.value;
    if (Object.hasOwn(change, "value")) { try { to = definition.parse(change.value, ctx); } catch { /* an unreadable value is refused when the change is prepared */ } }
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

    // The busy check, first: a session with work answers "busy" whatever else is wrong with the request.
    const refusesWhenBusy = scope === "thread" && door.preserve?.whenBusy === "refuse";
    if (refusesWhenBusy) {
      // Without the lane, requests waiting outside it cannot be seen (./session-busy.ts).
      if (!door.lane) throw new TypeError("A door that refuses a change while the session works must hand over the session's lane (DoorContext.lane).");
      if (await sessionBusy(str(request.target.channelId), str(request.target.sessionKey), door.lane)) return refuse(busy(firstKey));
    }

    // The door rule.
    const shut = toolDoorRefusal(door);
    if (shut) return refuse({ code: "door", key: firstKey, text: shut });
    const at = await resolve(request.target, scope, door, false);
    const ctx = contextOf(scope, at, door);
    const entries: Entry[] = [];
    for (const { definition, raw } of definitions) {
      const problem = scopeProblem(definition, scope, at.target);
      if (problem) return refuse({ code: "not-applicable", key: definition.key, text: problem });
      if (isSecret(definition)) {
        if (typeof raw === "string" && raw) unsayable.add(raw);
        if (door.surface === "shared") return refuse({ code: "door", key: definition.key, text: SHARED_SECRET });
      }
      // Read and parsed here only to know the direction of the change; a value that does not
      // parse is refused at its own step below.
      const current = await definition.read(ctx);
      if (isSecret(definition) && typeof current.value === "string" && current.value) unsayable.add(current.value);
      let value: SettingValue = current.value, parseError: unknown = null;
      try { value = definition.parse(raw, ctx); } catch (error) { parseError = error || new Error("That value was not accepted."); }
      const direction = { from: shown(definition, current.value), to: shown(definition, value) };
      const rule = doorRuleOf(definition, door, { scope, ...direction });
      if (rule !== "open" && "excluded" in rule) return refuse({ code: "door", key: definition.key, text: rule.excluded });
      entries.push({ definition, raw, value, from: current.value, rule, rules: rulesFor(definition, scope, { from: current.value, to: value }, rule), unchanged: !parseError && same(value, current.value), parseError });
    }
    const changing = entries.filter((entry) => !entry.unchanged);
    for (const entry of changing) {
      const { rule } = entry;
      if (rule !== "open" && "card" in rule && !door.cardApproved) return refuse({ code: "card", key: entry.definition.key, needs: rule.needs, text: rule.why });
    }

    // The door's own admission.
    const admission = await admitted(door, firstKey);
    if (admission) return refuse(admission);

    // Authority, with the door's stricter rule when it has one.
    const may = authorityOf(door, at);
    for (const entry of changing) {
      const failing = await may(entry.rules);
      if (failing) return refuse({ code: "authority", key: entry.definition.key, needs: failing, text: authorityRefusal(failing) });
    }

    for (const entry of entries) {
      const reason = entry.definition.appliesTo?.(at.target, at.meta);
      if (reason) return refuse({ code: "not-applicable", key: entry.definition.key, text: reason });
    }
    for (const entry of entries) {
      if (entry.parseError) return refuse(refusalOf(entry.parseError, entry.definition.key));
    }

    // Each writer plans its changes.
    const plans: WriterPlan[] = [];
    for (const name of [...new Set(entries.map((entry) => entry.definition.writer))]) {
      const mine = entries.filter((entry) => entry.definition.writer === name);
      const writer = writers[name];
      if (!writer) return refuse({ code: "unavailable", key: mine[0].definition.key, text: `${mine[0].definition.label} cannot be changed here yet.` });
      try {
        plans.push(await writer.plan({ scope, target: at.target, door, ctx, changes: mine.filter((entry) => !entry.unchanged), unchanged: mine.filter((entry) => entry.unchanged) }));
      } catch (error) {
        return refuse(refusalOf(error, mine[0].definition.key));
      }
    }
    if (plans.filter((plan) => plan.thread).length > 1) throw new TypeError("Only one writer may write a session's rows in one change.");

    // Outcomes and the read-back.
    const outcomesOf = (diffs: OutcomeDiff[]): SettingOutcome[] => diffs.flatMap((diff) => {
      const definition = registry.get(diff.key);
      if (!definition) throw new TypeError(`A settings writer reported an outcome for ${JSON.stringify(diff.key)}, which is not a setting.`);
      const from = shown(definition, diff.from), to = shown(definition, diff.to);
      return same(from, to) && !isSecret(definition) ? [] : [{ key: definition.key, scope, label: definition.label, from, to, effective: to, said: settingSaid({ label: definition.label, value: to, effective: to, inheritedFrom: null }) }];
    });
    const outcomes = outcomesOf(plans.flatMap((plan) => plan.preview));
    const expected: Record<string, SettingValue> = {};
    const secretFields = new Set<string>();
    for (const item of plans.flatMap((plan) => plan.stored)) {
      const definition = registry.get(item.setting);
      if (!definition) throw new TypeError(`A settings writer reported a stored field for ${JSON.stringify(item.setting)}, which is not a setting.`);
      if (isSecret(definition)) secretFields.add(item.field);
      expected[item.field] = shown(definition, item.value ?? "");
    }
    const notes = plans.flatMap((plan) => plan.notes || []);
    const { slug, sessionKey, channelId, userId } = { slug: str(at.target.slug), sessionKey: str(at.target.sessionKey), channelId: str(at.target.channelId) || str(at.meta?.channelId), userId: str(at.target.userId) };

    /** What is stored is no longer what the door showed. */
    const assertExpected = (current: Record<string, unknown>): void => {
      for (const [field, value] of Object.entries(request.expected || {})) {
        const stored = secretFields.has(field) ? secretState(current[field]) : current[field];
        if (!same(stored, value)) throw new SettingProblem({ code: "stale", text: staleText(scope), detail: { kind: "stale" } });
      }
    };
    /** Authority judged on the record being replaced, with roles read at this instant. */
    const assertAuthority = (current: ChannelSettings | null): void => {
      const standing = standingAt(liveRoles(door.actor), door.actor, current, at.target);
      for (const entry of changing) {
        const failing = entry.rules.find((rule) => !mayChange(rule, standing, door.actor));
        if (failing) throw new SettingProblem({ code: "authority", needs: failing, text: authorityRefusal(failing) });
      }
    };
    const channelPatchOf = (current: ChannelSettings): Partial<ChannelSettings> | null => {
      assertExpected(current);
      const patch: Partial<ChannelSettings> = {};
      for (const plan of plans) Object.assign(patch, plan.channel?.patch(current) || {});
      return Object.keys(patch).length ? patch : null;
    };

    /** After a write: outcomes with what now applies, the side effects, the notice line. */
    const finish = async (diffs: OutcomeDiff[]): Promise<SettingOutcome[]> => {
      const changed = outcomesOf(diffs);
      const fresh = contextOf(scope, at.meta && scope === "channel" ? { ...at, meta: (await getChannelMeta(slug) as ChannelSettings | null) ?? at.meta } : at, door);
      for (const outcome of changed) {
        const definition = registry.get(outcome.key)!;
        try {
          const now = await definition.read(fresh);
          outcome.effective = shown(definition, now.effective);
          outcome.said = settingSaid({ label: outcome.label, value: outcome.to, effective: outcome.effective, inheritedFrom: now.inheritedFrom });
        } catch { /* the change is stored; an outcome without the inherited value is still true */ }
      }
      for (const plan of plans) await plan.effects?.();
      if (door.announce && changed.length && channelId) {
        // A notice that cannot be posted does not undo a stored change.
        try { await post({ channelId, sessionKey: scope === "thread" ? sessionKey : "", text: changedNotice(changed, scope) }); } catch (error) { console.warn(`[settings] change notice not posted: ${messageOf(error)}`); }
      }
      return changed;
    };

    /** A refusal at commit time, as a change result. */
    const fail = (refusal: SettingRefusal): SettingsChangeResult => ({ ok: false, refusal: refuse(refusal).refusal });
    let replaced: ChannelSettings | null = null;
    const diffsOfChannel = (before: ChannelSettings, after: ChannelSettings): OutcomeDiff[] => plans.flatMap((plan) => plan.channel?.outcomes(before, after) || []);

    async function commitThread(): Promise<SettingsChangeResult> {
      const plan = plans.find((candidate) => candidate.thread);
      if (!plan?.thread) return { ok: true, changed: [], notes };
      if (refusesWhenBusy) {
        // The session's work is read at once after the wait for what is queued outside the lane,
        // and the write follows with no await in between: a request that is just starting cannot
        // slip in.
        const waiting = await door.lane!.waiting();
        if (laneHasWork(door.lane!) || waiting.count) return fail(busy(firstKey));
      }
      let rows: { before: ThreadRuntimeRows; after: ThreadRuntimeRows };
      try {
        rows = (changeThreadRuntime as (slug: string, key: string, plan: (rows: ThreadRuntimeRows) => ThreadRuntimeWrite | null, options: { expected?: Record<string, unknown> }) => typeof rows)(
          slug, sessionKey, plan.thread.write, request.expected ? { expected: request.expected } : {});
      } catch (error) {
        // A stale write is answered with the store's own text.
        if (error instanceof StaleThreadSettings) return fail({ code: "stale", key: firstKey, text: error.message, detail: { kind: "stale" } });
        return fail(refusalOf(error, firstKey));
      }
      const diffs = plan.thread.outcomes(rows.before, rows.after);
      const audited = outcomesOf(diffs);
      await logThreadSettingChange({ channelId, slug, sessionKey, actor: door.actor.accountId, door: door.door, source: door.source, changed: audited.map(({ key, from, to }) => ({ key, from, to })) });
      return { ok: true, changed: await finish(diffs), notes };
    }

    async function commitChannel(): Promise<SettingsChangeResult> {
      if (!plans.some((plan) => plan.channel)) return { ok: true, changed: [], notes };
      let after: ChannelSettings | null;
      let found = false;
      try {
        // One audited write. `admit` runs inside the store's transaction on the stored record.
        after = await changeChannelSettings({
          channelId, slug, actor: door.actor.accountId, source: door.source,
          admit: (stored) => { found = Boolean(stored); if (stored) assertAuthority(stored); return stored; },
          patch: (current) => { replaced = structuredClone(current); return channelPatchOf(current); },
        });
      } catch (error) {
        return fail(refusalOf(error, firstKey));
      }
      // A settings change never creates a conversation's record.
      if (!found) return fail({ code: "not-applicable", key: firstKey, text: "This conversation has no settings to change yet." });
      if (!after || !replaced) return { ok: true, changed: [], notes };
      return { ok: true, changed: await finish(diffsOfChannel(replaced, after)), notes };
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
          assertExpected(existing);
          before = structuredClone(existing);
          const patch = plan.person!.patch(existing);
          wrote = Boolean(patch);
          return patch;
        });
      } catch (error) {
        return fail(refusalOf(error, firstKey));
      }
      if (!before || !after) return fail({ code: "not-applicable", key: firstKey, text: "That account has no settings yet." });
      if (!wrote) return { ok: true, changed: [], notes };
      for (const { event, fields } of plan.person.events?.(before, after) || []) {
        await (logEvent as (event: string, fields: Record<string, unknown>) => Promise<void>)(event, { ...fields, via: door.door });
      }
      return { ok: true, changed: await finish(plan.person.outcomes(before, after)), notes };
    }

    return {
      outcomes,
      readBack: readBack(outcomes),
      expected,
      channelPatch(current) {
        if (scope !== "channel") throw new TypeError("channelPatch folds a conversation's settings into a door's own write: this change is not at conversation scope.");
        assertAuthority(current);
        replaced = structuredClone(current);
        return channelPatchOf(current);
      },
      async settled(after) {
        if (replaced) await finish(diffsOfChannel(replaced, after));
      },
      async commit() {
        // The door's admission again, and the actor's standing again: both are read now, never
        // taken from the prepare.
        const admission = await admitted(door, firstKey);
        if (admission) return fail(admission);
        const now = authorityOf(door, at.target.slug ? { ...at, stored: () => getChannelMeta(slug) as Promise<ChannelSettings | null> } : at);
        for (const entry of changing) {
          const failing = await now(entry.rules);
          if (failing) return fail({ code: "authority", key: entry.definition.key, needs: failing, text: authorityRefusal(failing) });
        }
        if (scope === "thread") return commitThread();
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

const busy = (key: string): SettingRefusal => ({ code: "busy", key, text: "This session is working. Wait for its work to finish, or stop it, before changing this.", detail: { kind: "busy" } });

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
