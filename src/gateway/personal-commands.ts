// The personal commands a person types in any conversation and is answered about privately:
// `/home` (the conversations they may use, their open work, the Activity page) and `/pending`
// (threads waiting on their decision). Kept dependency-free so a transport can route them as
// controls — answered at once, never queued behind a running turn — without loading the core.
export const HOME_COMMAND = /^\/home\s*$/i;
export const PENDING_COMMAND = /^\/pending\s*$/i;
export const PERSONAL_COMMAND = /^\/(?:home|pending)\s*$/i;
