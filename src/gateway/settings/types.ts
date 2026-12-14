// The settings layer's vocabulary (types only; nothing here runs).
//
// One set of functions changes every setting, whoever asks: a typed command in any chat, a chat
// menu, the Activity dashboard, the admin dashboard, the voice agent, a gateway tool. Each of
// those is a DOOR. A door supplies three facts and nothing else: who is acting (a verified
// account, its principal kind and, for a run, its signed origin), its own proof that the account
// is in the conversation right now (`admission`), and whether its surface is private or shared.
// Authority lives in the layer (./authority.ts), never in a door.
import type { ChannelSettings } from "../../config/channel-settings.ts";
import type { Origin } from "../origins.ts";

export type SettingScope = "thread" | "channel" | "person" | "gateway";
export type SettingDoor = "command" | "menu" | "activity" | "admin" | "voice" | "tool";
/**
 * Who may make a change:
 *   participant      — anyone the door admitted (the door's `admission` is the whole check);
 *   owner-or-manager — in a direct message its owner, elsewhere whoever may manage the conversation;
 *   owner-or-manager-strict — the same, except that in a direct message the owner must also be
 *                      admitted by its stored manager rule (an older one, stored before that rule
 *                      was recorded, reads as admins-only), and an organization admin always may;
 *   manager          — not a direct message, and whoever may manage the conversation;
 *   admin            — a live organization admin;
 *   self             — the person the setting belongs to;
 *   operator         — the admin console only.
 */
/**
 * Who may change a setting. `owner-or-admin`: in a direct message its owner, in a shared
 * conversation an organization admin only (a conversation's posture, owner decision 3).
 */
export type AuthorityRule = "participant" | "owner-or-manager" | "owner-or-manager-strict" | "manager" | "owner-or-admin" | "admin" | "self" | "operator";

export type PlainValue = string | boolean | string[];
/** All that ever leaves the layer of a secret: whether one is stored. */
export type SecretState = { configured: boolean };
export type SettingValue = PlainValue | SecretState;

export interface SettingActor {
  /** The verified account: a chat user id, ADMIN_UI_ACTOR, the run API's principal, an agent's. */
  accountId: string;
  principal: "person" | "admin-console" | "api" | "agent";
  /** False: the account was named by something the gateway did not authenticate. */
  trusted: boolean;
  /** The signed origin of the run the actor acts from (required on the tool door). */
  origin?: Origin;
}

export interface SettingTarget {
  channelId?: string;
  slug?: string;
  /** The thread or session key the conversation's turns run under (thread scope). */
  sessionKey?: string;
  /** The person a person-scope setting belongs to. */
  userId?: string;
  /**
   * The conversation's record as the door's intake already resolved it for this message. Used to
   * READ what the conversation runs on, exactly as the turn would; absent, the layer reads the
   * stored record. Authority never reads it: standing is always judged on the stored record.
   */
  meta?: ChannelSettings | null;
}

/** One session's work, as far as a settings change needs it (commands.ts SessionLane fits). */
export interface SettingLane {
  /** What holds the lane right now, read synchronously. */
  work(): { active: { author: string; kind: string }[]; clearing: boolean };
  /** Requests accepted for this session that wait outside `work()`. */
  waiting(): Promise<{ count: number; authors: string[] }>;
  /** Drop the engine session for good. */
  reset(): Promise<void>;
}

export interface DoorContext {
  door: SettingDoor;
  /** The audit label, exactly the string today's rows carry. */
  source: string;
  actor: SettingActor;
  surface: "private" | "shared";
  /**
   * Required. The door's own proof the account is in the conversation NOW; throws its own
   * refusal. Nothing stored is read for the actor before it passes.
   */
  admission: () => Promise<void>;
  /**
   * The session's lane, where the door has it: the layer then also sees requests that wait
   * outside the lane when it says whether the session was working (never to refuse a change).
   */
  lane?: SettingLane | null;
  /** Post one line in the thread or conversation after a change. */
  announce?: boolean;
  /** Set only by the saved-approval executor after a human click. */
  cardApproved?: boolean;
  /**
   * The requested ids that are current human members of the conversation, where the door has
   * read its own roster (inside its membership lock). Default: the chat system's roster provider.
   */
  members?: (ids: string[]) => Promise<string[]>;
}

/**
 * What a door does with one setting: `open` (the setting's own authority applies), a stricter
 * authority, an approval card first, or not offered at all.
 */
export type DoorRule =
  | "open"
  | { stricter: AuthorityRule; why: string }
  | { card: "admin" | "manage"; needs: AuthorityRule; why: string }
  /**
   * `anyIntermediary`: the words already fit a request handed on through any intermediary (a voice
   * task or a direct-message request), so a delegated tool turn that borrows this voice refusal
   * keeps them instead of the generic DELEGATED_REFUSAL (./authority.ts).
   */
  | { excluded: string; anyIntermediary?: boolean };
export type DoorEntry = DoorRule | ((at: { scope: SettingScope; from: SettingValue; to: SettingValue }) => DoorRule);

export interface SettingOption {
  value: string;
  label: string;
  note?: string;
  /**
   * The stored value, which this person could not choose again through this door: kept in the
   * list so the form tells the truth, but not offered as a choice (./service.ts describeSettings).
   */
  locked?: true;
  /** Accepted through this door only by an approval card (DoorRule `card`). */
  card?: true;
}

export interface SettingView {
  key: string;
  scope: SettingScope;
  group: string;
  label: string;
  description: string;
  kind: "choice" | "multi-choice" | "toggle" | "text" | "secret";
  /** What is stored at this scope. */
  value: SettingValue;
  /** The last four characters of a stored secret, on a private menu, Activity and the admin page only. */
  last4?: string;
  /** What applies after inheritance. */
  effective: SettingValue;
  /**
   * Where `effective` comes from when this scope stores no value: the conversation, its template,
   * the gateway default, or (`session`, a session's harness or license only) the engine session
   * the thread already has, which a session with no pin of its own keeps (resolveThreadEngine).
   */
  inheritedFrom: "channel" | "template" | "gateway" | "session" | null;
  /**
   * With `inheritedFrom: "session"`: what the level above would give a session that had none,
   * and from where, when that differs from what the session keeps.
   */
  levelDefault?: LevelDefault;
  options: SettingOption[] | null;
  /**
   * The values this actor may commit through this door now, without a card: for a choice the
   * option values (the stored one only when it could be chosen again), for a toggle a subset of
   * [true, false]. Null for text, a secret, a list, and a choice whose options are not listed.
   * A form draws its choices from this, never from rules of its own.
   */
  accepts: SettingValue[] | null;
  dependsOn: string[];
  /** A text whose value is one entry per line (SettingDefinition.multiline). */
  multiline?: true;
  /**
   * Status words beyond the value, from the definition's read (the default folder a turn uses,
   * whether a Drive sync is armed). Never a secret, never another conversation's data.
   */
  detail?: string;
  editable: boolean;
  /** Why it is not editable, in words; "" when it is. */
  reason: string;
  said: string;
}

export interface SettingChange { key: string; value: unknown }

export interface SettingsChangeRequest {
  target: SettingTarget;
  scope: SettingScope;
  changes: SettingChange[];
  /**
   * What the door showed before the person chose, keyed by stored field (for the runtime
   * settings: engine, model, effort and optionally licensePool). A write that finds something
   * else stored is refused as stale. Without it the write compares what the change was planned
   * on (PreparedChange.expected), so a plan a door holds before it commits never overwrites what
   * somebody else stored in between.
   */
  expected?: Record<string, SettingValue>;
}

/** What a session with no value of its own would follow instead of the one its live session keeps. */
export type LevelDefault = { effective: SettingValue; from: "channel" | "template" | "gateway" };

export interface SettingOutcome {
  key: string;
  scope: SettingScope;
  label: string;
  from: SettingValue;
  to: SettingValue;
  effective: SettingValue;
  said: string;
}

/** A license a person may choose between, as every picker lists it. */
export type LicenseOption = { id: string; label: string };

/** What exactly was refused, for a door that words refusals by a table. */
export type RefusalDetail =
  | { kind: "stale" }
  | { kind: "model-usage" }
  | { kind: "harness-unlicensed"; harness: string }
  | { kind: "license-single"; harness: string }
  | { kind: "license-unknown"; problem: string; harness: string; licenses: LicenseOption[] }
  | { kind: "effort-unknown"; available: string[] }
  | { kind: "worded"; text: string };

export interface SettingRefusal {
  /** `withheld`: the deployment refuses the value whoever asks (SettingDefinition.withheld). */
  code: "unknown" | "door" | "card" | "authority" | "not-applicable" | "invalid" | "stale" | "withheld" | "unavailable";
  key: string;
  needs?: AuthorityRule;
  text: string;
  options?: SettingOption[];
  detail?: RefusalDetail;
}

/**
 * What a change to a conversation's default did to the session it was made from (owner decision
 * 7: such a change applies to that session too, on every door that knows the session).
 *   - "follows": the session's own harness, license, model and effort were dropped;
 *   - "moved": the session was started on another license than the default now names, so it was
 *     set to the new selection itself (`selection`: that selection in words) and starts a fresh
 *     engine session there;
 *   - "values": only a model or an effort was changed, and the session's own model and effort
 *     were dropped.
 * Absent when the session held nothing the change touched.
 */
export type SessionFollowed = { kind: "follows" } | { kind: "values" } | { kind: "moved"; selection: string };

/**
 * `working`: the session the change is about had work when the change was stored. A change is
 * never refused for that, on any door: the request that is running finishes on what it started
 * with, and requests already queued for the session, and every later message, use the new
 * setting. `notes` then says so (./wording.ts WHILE_WORKING).
 * `session`: see SessionFollowed; `notes` says it in the layer's words (sessionFollowedText).
 */
export type SettingsChangeResult =
  | { ok: true; changed: SettingOutcome[]; notes: string[]; working?: true; session?: SessionFollowed }
  | { ok: false; refusal: SettingRefusal };

export interface PreparedChange {
  /** What the change would do, as planned on what was stored at prepare time. */
  outcomes: SettingOutcome[];
  /** One sentence a door reads back before it commits. */
  readBack: string;
  /**
   * What a conversation's change would do to the session it is made from (SettingTarget.sessionKey),
   * as planned on what was stored at prepare time: see SessionFollowed. Present also when
   * `outcomes` is empty, because a default that is asked for from inside a session applies to
   * that session whether or not the default itself moves. `readBack` says it.
   */
  session?: SessionFollowed;
  /**
   * What was stored at prepare time, keyed by stored field. A secret appears as { configured }.
   * The plan holds only on these: see SettingsChangeRequest.expected.
   */
  expected: Record<string, SettingValue>;
  /**
   * For a door that folds these changes into a larger write of its own: the keys to change, for
   * the record being replaced. Synchronous, for use inside the store's write transaction. It
   * checks the actor's authority on `current` itself, for the direction each setting really has
   * on that record, and throws when it fails or when `current` is not what the change was made on.
   * Null for a setting kept outside the record (the VPN: ./service.ts WriterPlan.external), which
   * no door can fold: a request naming it beside another setting is refused when prepared.
   */
  channelPatch(current: ChannelSettings): Partial<ChannelSettings> | null;
  /** After such a write: the declared side effects and the notice line. Answers what the effects did. */
  settled(after: ChannelSettings): Promise<{ notes: string[]; session?: SessionFollowed }>;
  commit(): Promise<SettingsChangeResult>;
}

/** What a definition is handed to read, list options or parse. */
export interface ReadContext {
  scope: SettingScope;
  /** `slug` resolved; at person scope `userId` is the account the layer decided on. */
  target: SettingTarget;
  door: DoorContext;
  /** The conversation's record (see SettingTarget.meta); null where there is no conversation. */
  meta: ChannelSettings | null;
  /** Shared by the definitions of one call, so four settings of one session read it once. */
  cache: Map<string, unknown>;
  /**
   * While a change is prepared: every value submitted in it, by key, as submitted. For a parse
   * whose rule depends on another setting changed in the same request (the additional folders
   * against the work folder that request ends up with). Absent everywhere else.
   */
  submitted?: ReadonlyMap<string, unknown>;
}

export interface SettingDefinition<V = SettingValue> {
  key: string;
  group: "runtime" | "posture" | "access" | "policy" | "personal" | "workspace" | "vpn" | "directory";
  scopes: readonly SettingScope[];
  label: string;
  description: string;
  kind: SettingView["kind"];
  /** Which writer plans and stores it (./service.ts). */
  writer: "runtime" | "posture" | "access" | "policy" | "person" | "workspace" | "directory" | "vpn";
  /** A text whose value is one entry per line (a list of folders, of examples). Copied onto the view. */
  multiline?: true;
  /**
   * Reading it is slow (it asks the host: the VPN's status helper). A listing gets it only when it
   * names its group or its key, or asks for such settings outright (SettingsFilter.onRequest), so
   * a form that draws other settings never waits on it.
   */
  listedOnRequest?: true;
  /**
   * Its parse reads the host (a path is resolved and checked on disk). The service then parses a
   * submitted value only for an actor who already satisfies the setting's own authority on the
   * stored value: anybody else is refused for authority without the value being read, so a
   * refusal never says whether a path exists. Declared only by a setting whose authority does not
   * depend on the direction of a change.
   */
  parseReadsHost?: true;
  authority(scope: SettingScope, change: { from: V; to: V }): AuthorityRule;
  /**
   * Who may read it. Default: its change authority. Somebody who may not read it is never told
   * that a submitted value equals the stored one. A definition whose authority or door rule
   * depends on the direction of a change should declare this: the rule a refusal names says
   * which side of that direction the stored value is on.
   */
  readable?(scope: SettingScope): AuthorityRule;
  /** Who may list its options, when stricter than reading it. */
  optionsReadable?: AuthorityRule;
  /** Every door is named: a definition that leaves one out is refused at registration. */
  doors: Record<SettingDoor, DoorEntry>;
  /** Why the setting does not exist for this target, or null. */
  appliesTo?(target: SettingTarget, meta: ChannelSettings | null): string | null;
  /** `detail`: status words beyond the value (SettingView.detail); never a secret, never another conversation's data. */
  read(ctx: ReadContext): Promise<{ value: V; effective: V; inheritedFrom: SettingView["inheritedFrom"]; levelDefault?: LevelDefault; detail?: string }>;
  options?(ctx: ReadContext, draft: Record<string, SettingValue>): Promise<SettingOption[]>;
  /**
   * A deployment fact that refuses a change whoever asks (an Enterprise entitlement, a provider
   * that is not set up), in the words to show; null when the change may be made. Asked of a real
   * change when one is prepared, after authority, and of every candidate value when a view says
   * which values it accepts. A setting without a candidate list (text, a secret, a list) is also
   * asked with `from` and `to` both the stored value, to learn whether any change is withheld: a
   * definition of such a kind answers for its changes as a whole.
   */
  withheld?(ctx: ReadContext, change: { from: V; to: V }): string | null;
  /** A submitted value, as stored. Throws (./refusal.ts SettingProblem) on one it cannot read. */
  parse(raw: unknown, ctx: ReadContext): V;
  dependsOn?: readonly string[];
  command?: SettingCommandDeclaration;
  /**
   * A secret only: removing it (an empty value) enters nothing, so it is accepted on a shared
   * surface too. Without this flag a shared surface refuses every change to a secret, removal
   * included. Declared by the personal Composio account (./personal.ts), whose removal worked
   * from a shared card and from the agent's tool in a channel before the layer.
   */
  removableOnShared?: boolean;
}

/** The typed command a definition declares (./setting-commands.ts). */
export interface SettingCommandDeclaration {
  name: string;
  aliases?: readonly string[];
  usage: string;
  /** More to say when the command is typed with no value, about the conversation as a turn reads it. */
  detail?(meta: ChannelSettings): string;
  /**
   * A change typed without the scope word `channel` is refused with these words: the bare form is
   * reserved for a narrower scope this build does not offer yet.
   */
  needsScopeWord?: string;
  /**
   * The whole text after the name is the value: a leading `channel` is a word of it, not the
   * scope word (a description may begin with "Channel …").
   */
  freeText?: true;
  /** The change takes effect when it is made, not with the next turn (the VPN): the answer does not say "Applies to the next turn". */
  appliesNow?: true;
}
