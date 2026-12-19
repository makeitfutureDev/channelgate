// A run's ORIGIN is the structural answer to "what set this turn in motion?". Every fact the
// gateway decides from an origin is declared here, once, in one table: which principal kind the
// run is audited as, which queue lane it waits in, whether it may escalate, which chat system it
// is the foreground turn of, whether a provider event may start it, whether it is a request asked
// through an intermediary, what the usage ledger files it under, whether a person's own message
// started it, and how a person is told what started it.
//
// The tables the rest of the code reads (RUN_ORIGINS and PRINCIPAL_KIND_BY_ORIGIN in
// engines/contract.js, the interactive and escalatable sets in gateway/run.js, the automated set
// in platforms/ingest.js, the delegated list in gateway/delegated-turn.ts) are VIEWS of this
// table. Adding an origin or a chat system is one row here, and a row that leaves a fact out
// does not compile. test/origin-tables.test.ts pins every view's exact membership.
//
// The product license's own exemption list (EXEMPT_ORIGINS in src/ee/limits.js) is deliberately
// NOT derived from this table: licensing enforcement keeps its own list. A test checks that every
// origin it names exists here.
//
// Dependency-free on purpose: engines/contract.js reads it, and so do the chat and gateway layers.

/** The party a run of this origin is audited as when its author is trusted. */
export type OriginPrincipalKind = "user" | "daemon";

export type OriginFacts = {
  /** Audit labeling only; escalation never reads this. */
  readonly principalKind: OriginPrincipalKind;
  /** Waits in the interactive lane of the run slots, never behind the background backlog. */
  readonly interactive: boolean;
  /**
   * May run with bypass for an admin author in an Admin channel (gateway/run-stages/escalation.ts mayEscalate). A
   * chat system's own foreground turn escalates only in a conversation of that chat system.
   */
  readonly escalatable: boolean;
  /** The chat system whose own watched, authenticated foreground turn this is, else null. */
  readonly foregroundOf: string | null;
  /** A provider event may start it with no typed message (platforms/ingest.js). */
  readonly automated: boolean;
  /** A request a person asked through an intermediary (gateway/delegated-turn.ts). */
  readonly delegated: boolean;
  /** What the orchestrator files a failed-over or failed attempt's usage under (gateway/run.js). */
  readonly runTaskKind: "interactive" | "scheduled" | "background-agent" | "agent-message";
  /**
   * A person's own message to the agent started this turn: a chat system's foreground turn, that
   * same message run again after a restart, the continuation of such a turn after a server
   * approval for a secret, or what a developer types in their own SSH session. Only such a turn
   * may send a request into the person's other conversations in their name
   * (gateway/dm-conversations.ts).
   */
  readonly personMessage: boolean;
  /**
   * A department's manager may READ the department's people's connected accounts from a run of
   * this origin (the Composio script relay's `member`, src/mcp/composio-exec.js; owner decision
   * 2026-12-12). An allow-list: the person's own foreground turn on a chat system, that message
   * run again after a restart, and their own schedule (loop ticks included) or background agent.
   * Never a run API turn (whatever its token), agent mail, a request through an intermediary
   * (voice, DM request), an automatic continuation, an automated chat-system turn, a diagnosis or
   * a memory review. The relay reads it from the capability's SIGNED origin; anything that is not
   * an origin is refused.
   */
  readonly departmentReads: boolean;
  /**
   * A turn of this origin only reads and answers (a side question, gateway/side-question.ts): it
   * may wait in the interactive lane, but it changes and reads no setting, even where its run
   * would otherwise be one a person is watching (gateway/settings/authority.ts).
   */
  readonly readsOnly: boolean;
  /** What started a turn of this origin, in words a person reads ("a schedule"). */
  readonly startedBy: string;
};

// Row order is the order RUN_ORIGINS lists the origins in (runMessage's refusal message).
const TABLE = {
  slack_foreground: { principalKind: "user", interactive: true, escalatable: true, foregroundOf: "slack", automated: false, delegated: false, runTaskKind: "interactive", personMessage: true, departmentReads: true, readsOnly: false, startedBy: "your own message" },
  // A Google Chat / Teams turn is a person's own live turn, like a Slack one. It is a separate
  // origin rather than a shared "chat_foreground" so the audit trail says which surface a run came
  // from. Every chat system's foreground turn is escalatable: an admin's own turn has the same
  // standing on every chat system (gateway/run-stages/escalation.ts originMayEscalate, which also binds the origin to
  // a conversation of its own chat system).
  googlechat_foreground: { principalKind: "user", interactive: true, escalatable: true, foregroundOf: "googlechat", automated: false, delegated: false, runTaskKind: "interactive", personMessage: true, departmentReads: true, readsOnly: false, startedBy: "your own message" },
  msteams_foreground: { principalKind: "user", interactive: true, escalatable: true, foregroundOf: "msteams", automated: false, delegated: false, runTaskKind: "interactive", personMessage: true, departmentReads: true, readsOnly: false, startedBy: "your own message" },
  // A Teams meeting transcript summary (platforms/msteams/meeting-transcripts.ts): attributed to the
  // meeting organizer, but started by Graph delivering a transcript nobody typed, so it always runs
  // as an untrusted principal — no admin tier, no personal scope, never escalatable.
  msteams_meeting_transcript: { principalKind: "daemon", interactive: false, escalatable: false, foregroundOf: null, automated: true, delegated: false, runTaskKind: "interactive", personMessage: false, departmentReads: false, readsOnly: false, startedBy: "a meeting transcript" },
  // The HTTP run API: its key is an admin credential, and it escalates only as the API principal.
  // Not the foreground turn of any chat system.
  api_foreground: { principalKind: "user", interactive: true, escalatable: true, foregroundOf: null, automated: false, delegated: false, runTaskKind: "interactive", personMessage: false, departmentReads: false, readsOnly: false, startedBy: "the run API" },
  // A task the caller dispatched by voice (gateway/voice/calls.js): the person was authenticated
  // by their Activity session and authorized like a poster in the bound thread. It is a live user
  // turn for progress and queueing, but deliberately NOT escalatable: an admin's spoken request
  // runs as Worker and answers tool prompts through the thread's cards.
  voice_call: { principalKind: "user", interactive: true, escalatable: false, foregroundOf: null, automated: false, delegated: true, runTaskKind: "interactive", personMessage: false, departmentReads: false, readsOnly: false, startedBy: "a task from a voice call" },
  // A request the person sent from their own direct message into one of their threads
  // (gateway/dm-conversations.ts): the same standing as a spoken one, and not escalatable either.
  dm_request: { principalKind: "user", interactive: true, escalatable: false, foregroundOf: null, automated: false, delegated: true, runTaskKind: "interactive", personMessage: false, departmentReads: false, readsOnly: false, startedBy: "a request sent on your behalf from another conversation" },
  // An interactive SSH / VS Code Remote-SSH session inside a channel container. The developer was
  // authenticated by their registered key and authorized like a poster (gateway/ssh-broker.js);
  // the gateway prepares the session the way it prepares a turn, so its tool calls are theirs —
  // and what they type there is their own request (owner decision 2026-12-07).
  ssh_session: { principalKind: "user", interactive: false, escalatable: false, foregroundOf: null, automated: false, delegated: false, runTaskKind: "interactive", personMessage: true, departmentReads: false, readsOnly: false, startedBy: "an SSH session" },
  // Side questions run outside the foreground session and cannot change settings.
  side_question: { principalKind: "user", interactive: true, escalatable: false, foregroundOf: null, automated: false, delegated: false, runTaskKind: "interactive", personMessage: false, departmentReads: false, readsOnly: true, startedBy: "a side question" },
  // Escalates only as a separately validated explicit sudo schedule (mayEscalate), never by origin.
  schedule: { principalKind: "daemon", interactive: false, escalatable: false, foregroundOf: null, automated: false, delegated: false, runTaskKind: "scheduled", personMessage: false, departmentReads: true, readsOnly: false, startedBy: "a schedule" },
  background_agent: { principalKind: "daemon", interactive: false, escalatable: false, foregroundOf: null, automated: false, delegated: false, runTaskKind: "background-agent", personMessage: false, departmentReads: true, readsOnly: false, startedBy: "a background agent" },
  // A message another channel's agent sent here (gateway/agent-mail.js), delivered by the daemon
  // and answered as that agent's own fixed principal — no person, no rank.
  agent_message: { principalKind: "daemon", interactive: false, escalatable: false, foregroundOf: null, automated: false, delegated: false, runTaskKind: "agent-message", personMessage: false, departmentReads: false, readsOnly: false, startedBy: "another channel's agent" },
  // The automatic turn after a background job's or agent's report, another agent's answer, or a
  // server approval for a secret (background.js, agent-mail.js, secret-host-continuation.js): no
  // person wrote it, whoever clicked an approval.
  continuation: { principalKind: "daemon", interactive: false, escalatable: false, foregroundOf: null, automated: false, delegated: false, runTaskKind: "interactive", personMessage: false, departmentReads: false, readsOnly: false, startedBy: "an automatic continuation of earlier work" },
  // The continuation after a server approval for a secret of a turn a person's own message
  // started (secret-host-continuation.js): the same automatic turn as `continuation` in every
  // fact but one — it goes on with that person's own request. Chosen only when the paused turn's
  // origin, recorded by the daemon with the approval, was a person-message origin; anything else
  // (a schedule's, an agent's, a delegated request's, an approval saved before the origin was
  // recorded) continues as `continuation`.
  approved_continuation: { principalKind: "daemon", interactive: false, escalatable: false, foregroundOf: null, automated: false, delegated: false, runTaskKind: "interactive", personMessage: true, departmentReads: false, readsOnly: false, startedBy: "your own message, continued after an approval" },
  // A person's own foreground message run again after a restart (slack/run-recovery.ts,
  // platforms/conversation-turn.ts). A delegated request and an automated turn keep their own origin.
  recovery: { principalKind: "daemon", interactive: false, escalatable: false, foregroundOf: null, automated: false, delegated: false, runTaskKind: "interactive", personMessage: true, departmentReads: true, readsOnly: false, startedBy: "your own message, run again after a restart" },
  diagnosis: { principalKind: "daemon", interactive: false, escalatable: false, foregroundOf: null, automated: false, delegated: false, runTaskKind: "interactive", personMessage: false, departmentReads: false, readsOnly: false, startedBy: "the failure diagnosis" },
  memory_review: { principalKind: "daemon", interactive: false, escalatable: false, foregroundOf: null, automated: false, delegated: false, runTaskKind: "interactive", personMessage: false, departmentReads: false, readsOnly: false, startedBy: "the memory review" },
} as const satisfies Record<string, OriginFacts>;

/** Every origin a run may carry. */
export type Origin = keyof typeof TABLE;
type OriginsWhere<Fact extends keyof OriginFacts, Value> = { [K in Origin]: (typeof TABLE)[K][Fact] extends Value ? K : never }[Origin];
/** A chat system's own foreground turn. */
export type ForegroundOrigin = OriginsWhere<"foregroundOf", string>;
export type InteractiveOrigin = OriginsWhere<"interactive", true>;
export type EscalatableOrigin = OriginsWhere<"escalatable", true>;
export type AutomatedOrigin = OriginsWhere<"automated", true>;
export type DelegatedOrigin = OriginsWhere<"delegated", true>;
export type PersonMessageOrigin = OriginsWhere<"personMessage", true>;
export type DepartmentReadOrigin = OriginsWhere<"departmentReads", true>;

for (const facts of Object.values(TABLE)) Object.freeze(facts);
export const ORIGIN_TABLE: Readonly<Record<Origin, OriginFacts>> = Object.freeze(TABLE);

export const RUN_ORIGINS: readonly Origin[] = Object.freeze(Object.keys(TABLE) as Origin[]);
const where = <T extends Origin>(test: (facts: OriginFacts) => boolean): readonly T[] =>
  Object.freeze(RUN_ORIGINS.filter((origin) => test(TABLE[origin])) as T[]);

export const INTERACTIVE_ORIGINS = where<InteractiveOrigin>((facts) => facts.interactive);
export const ESCALATABLE_ORIGINS = where<EscalatableOrigin>((facts) => facts.escalatable);
export const AUTOMATED_ORIGINS = where<AutomatedOrigin>((facts) => facts.automated);
export const DELEGATED_ORIGINS = where<DelegatedOrigin>((facts) => facts.delegated);
export const FOREGROUND_ORIGINS = where<ForegroundOrigin>((facts) => facts.foregroundOf !== null);
export const PERSON_MESSAGE_ORIGINS = where<PersonMessageOrigin>((facts) => facts.personMessage);
export const DEPARTMENT_READ_ORIGINS = where<DepartmentReadOrigin>((facts) => facts.departmentReads);
export const PRINCIPAL_KIND_BY_ORIGIN: Readonly<Record<Origin, OriginPrincipalKind>> = Object.freeze(
  Object.fromEntries(RUN_ORIGINS.map((origin) => [origin, TABLE[origin].principalKind])) as Record<Origin, OriginPrincipalKind>,
);

// Own-property reads only: an origin arrives as a string from a stored row, a capability or a
// request body, and "constructor" is not an origin.
export function isRunOrigin(origin: unknown): origin is Origin {
  return typeof origin === "string" && Object.hasOwn(TABLE, origin);
}
/** The facts of one origin, or null for anything that is not an origin (callers fail closed). */
export function originFacts(origin: unknown): OriginFacts | null {
  return isRunOrigin(origin) ? TABLE[origin] : null;
}
export const isInteractiveOrigin = (origin: unknown): origin is InteractiveOrigin => originFacts(origin)?.interactive === true;
/** A turn of this origin may reach the settings layer's tool door: one a person started and is watching, that does more than read. */
export const reachesSettings = (origin: unknown): boolean => isInteractiveOrigin(origin) && originFacts(origin)?.readsOnly === false;
export const isEscalatableOrigin = (origin: unknown): origin is EscalatableOrigin => originFacts(origin)?.escalatable === true;
export const isAutomatedOrigin = (origin: unknown): origin is AutomatedOrigin => originFacts(origin)?.automated === true;
export const isDelegatedOrigin = (origin: unknown): origin is DelegatedOrigin => originFacts(origin)?.delegated === true;
/** A person's own message started a turn of this origin (false for anything that is not an origin). */
export const isPersonMessageOrigin = (origin: unknown): origin is PersonMessageOrigin => originFacts(origin)?.personMessage === true;
/** A department's manager may read its people's accounts from a run of this origin (false for anything that is not an origin). */
export const isDepartmentReadOrigin = (origin: unknown): origin is DepartmentReadOrigin => originFacts(origin)?.departmentReads === true;
/** The usage task kind the orchestrator records for a run of this origin ("interactive" when unknown). */
export const runTaskKindOf = (origin: unknown): OriginFacts["runTaskKind"] => originFacts(origin)?.runTaskKind ?? "interactive";

/** The origin of a chat system's own foreground turn, or null when it has none declared. */
export function originForForeground(platformId: unknown): ForegroundOrigin | null {
  const id = String(platformId ?? "");
  return (id && FOREGROUND_ORIGINS.find((origin) => TABLE[origin].foregroundOf === id)) || null;
}
/** The same, for a caller about to start a turn: a chat system with no row here is a wiring error. */
export function requireForegroundOrigin(platformId: unknown): ForegroundOrigin {
  const origin = originForForeground(platformId);
  if (!origin) throw new TypeError(`No foreground run origin is declared for the chat system ${JSON.stringify(String(platformId ?? ""))} (src/gateway/origins.ts)`);
  return origin;
}
