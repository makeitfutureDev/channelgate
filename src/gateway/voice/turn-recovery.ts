// A spoken task is a delegated request (see ../delegated-turn.ts); these are its voice names.
export {
  saveDelegatedRequest as saveVoiceRequest, beginDelegatedExecution as beginVoiceExecution,
  canResumeDelegated as canResumeVoice, reserveDelegatedTurn as reserveVoiceTurn,
} from "../delegated-turn.ts";
