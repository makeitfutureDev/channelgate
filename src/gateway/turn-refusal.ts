// A run that ends on an ANSWER IN WORDS instead of a result: the turn was refused for a reason the
// person is simply told (today: the requester of a schedule's question form lost access while the
// answers waited). It is not a failed run — the shared turn lifecycle (turn-lifecycle.ts) stops
// progress, has the surface say the sentence once, and audits no `run_error`, opens no
// self-diagnosis and starts nothing a delivered answer starts. The error's message IS the sentence,
// so it is written for the person and never carries a raw cause (that stays in `cause`).
// Dependency-free: whichever module raises one imports only this.
export class TurnRefusal extends Error {
  // What the turn reports it was skipped for (a surface's result, never shown to the person).
  readonly kind: string;
  constructor(kind: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TurnRefusal";
    this.kind = kind;
  }
}
