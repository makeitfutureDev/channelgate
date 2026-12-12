// A turn that could not be SET UP: something the gateway does before the run starts (registering
// the conversation, preparing its folder) failed, so nothing ran. The error's message IS the
// sentence a person or a caller reads — plain, the same on every chat system and for every
// unattended origin, never an internal path, a stack or another conversation's folder name. The
// raw failure stays in `cause` and in the one log line `asTurnSetupFailure` writes for the operator.
//
// It is replay-safe (`details.replaySafe`): no engine was spawned and no tool ran, so a schedule
// whose fire failed here is not disabled as "effects unknown" (scheduler.js), and nothing about it
// asks a person to choose a harness. Dependency-free: whichever module raises one imports only this.

/** Where the setup failed: the conversation's folder, or the intake before the turn (anything else). */
export type TurnSetupStage = "folder" | "intake";

export const TURN_FOLDER_FAILED_TEXT = "I couldn't prepare this conversation's folder, so your request did not start and nothing ran. Send it again in a moment; if this keeps happening, ask a gateway admin to check the gateway log.";
export const TURN_INTAKE_FAILED_TEXT = "Something went wrong before your message reached the agent, so it did not start and nothing ran. Send it again in a moment; if this keeps happening, ask a gateway admin to check the gateway log.";

export class TurnSetupFailure extends Error {
  readonly stage: TurnSetupStage;
  readonly details: { replaySafe: true; toolUseCount: 0; setupFailure: TurnSetupStage };
  constructor(stage: TurnSetupStage, options?: ErrorOptions) {
    super(stage === "folder" ? TURN_FOLDER_FAILED_TEXT : TURN_INTAKE_FAILED_TEXT, options);
    this.name = "TurnSetupFailure";
    this.stage = stage;
    this.details = { replaySafe: true, toolUseCount: 0, setupFailure: stage };
  }
}

// A filesystem failure: an errno code (ENOTDIR, ELOOP, EACCES, ENOSPC…) or the containment
// helpers' own (EOUTSIDE, EAGAIN "it kept changing", ENOTREG) on the error or anywhere on its
// cause chain (enableSkills wraps a materialization error as "Could not synchronize skill …").
// The gateway's deliberate refusals carry lowercase codes (`channel_archived`,
// `workspace_selection_conflict`, `extra_folder_refused`, the membership pause…) and keep their own
// words: they are never re-worded as a folder failure.
const ERRNO = /^E[A-Z0-9]+$/;
export function isFolderFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current && typeof current === "object" && depth < 8; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return ERRNO.test(code);
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

// What a caller that prepares a conversation's folder for a turn throws: a filesystem failure
// becomes a TurnSetupFailure (logged once, with the raw cause, for the operator), anything else is
// returned unchanged. `where` names the conversation in the log line (its slug), never a path.
export function asTurnSetupFailure(error: unknown, where: string, log: Pick<Console, "warn"> = console): unknown {
  if (error instanceof TurnSetupFailure || !isFolderFailure(error)) return error;
  const raw = error && typeof error === "object" && "message" in error ? String((error as Error).message) : String(error);
  log.warn(`[turn] ${where}: the conversation's folder could not be prepared, so the turn did not start: ${raw}`);
  return new TurnSetupFailure("folder", { cause: error });
}
