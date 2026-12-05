// The personal commands a person types in any conversation and is answered about privately:
// `/home` (the conversations they may use, their open work, the Activity page), `/pending`
// (threads waiting on their decision), `/dashboard` (their private Activity sign-in link) and
// `/call` (a private link that opens a voice call bound to this conversation) and `/my` (the
// person's own settings, read and changed). Kept free of the core (only the one control-command list,
// command-names.ts) so a transport can route them as controls — answered at once, never queued
// behind a running turn — without loading it.
import { controlCommandPattern } from "./command-names.ts";

export const HOME_COMMAND = controlCommandPattern(["home"]);
export const PENDING_COMMAND = controlCommandPattern(["pending"]);
export const DASHBOARD_COMMAND = controlCommandPattern(["dashboard"]);
export const CALL_COMMAND = controlCommandPattern(["call"]);
export const MY_COMMAND = controlCommandPattern(["my"]);
/** The two that hand out a private Activity sign-in link and nothing else. */
export const LAUNCH_COMMAND = controlCommandPattern(["dashboard", "call"]);
/** The ones every chat system answers through the shared builder (`/pending` has a native twin on one). */
export const SHARED_PERSONAL_COMMAND = controlCommandPattern(["home", "dashboard", "call", "my"]);
export const PERSONAL_COMMAND = controlCommandPattern(["home", "pending", "dashboard", "call", "my"]);
