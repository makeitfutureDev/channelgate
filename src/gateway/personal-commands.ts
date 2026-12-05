// The personal commands a person types in any conversation and is answered about privately:
// `/home` (the conversations they may use, their open work, the Activity page) and `/pending`
// (threads waiting on their decision). Kept free of the core (only the one control-command list,
// command-names.ts) so a transport can route them as controls — answered at once, never queued
// behind a running turn — without loading it.
import { controlCommandPattern } from "./command-names.ts";

export const HOME_COMMAND = controlCommandPattern(["home"]);
export const PENDING_COMMAND = controlCommandPattern(["pending"]);
export const PERSONAL_COMMAND = controlCommandPattern(["home", "pending"]);
