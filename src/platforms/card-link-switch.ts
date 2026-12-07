// Is the card link rung (./ui-plan.ts) switched on right now: the operator's Settings → "Approval
// links" is not "off". A platform adapter's liveCapabilities() reads it, so a connection whose
// cards could only travel as links stops offering them (and what depends on them, `questionForms`)
// the moment links are turned off, instead of offering a form that can never be sent.
//
// Deliberately dependency-free, like ./live.js: adapters import this, and the settings stack sits
// on the other side of a cycle from them (googlechat.js health). ./ui-plan.ts registers the reader
// when it loads; until then the rung reads as off (fail closed).
export function setCardLinksSwitch(read: (() => boolean) | null): void {
  state.reader = typeof read === "function" ? read : null;
}

export function cardLinksSwitchedOn(): boolean {
  try { return state.reader ? state.reader() === true : false; } catch { return false; }
}

const state: { reader: (() => boolean) | null } = { reader: null };
