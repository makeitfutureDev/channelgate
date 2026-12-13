// The ONE decision of what a run's tools may do without a person, shared by every harness.
//
// Claude Code reads it as its lockdown file (gateway/folders.js buildSettings: `permissions.allow`,
// `ask` and `deny`); Antigravity, which has no such file, reads it in its approval hook's policy
// (gateway/agy-tool-policy.ts). Both read these booleans and nothing else, so a mode cannot mean
// one thing to one harness and another thing to the other (test/tool-posture-parity.test.ts holds
// the two to the same answer for the shell and the file writes).
//
// "The shell" is every tool that runs a command: Claude Code's Bash AND Monitor (folders.js
// SHELL_TOOLS), Antigravity's run_command and run_workflow (agy-tool-policy.ts SHELL_TOOLS).
//
//   bashy          the shell and file writes run unattended: Allow shell, Auto, an Admin-mode
//                  channel, or the admin author's bypass run — never while the home guard holds.
//   askShell       the shell (and every write the mode did not grant) goes to an approval card.
//   homeGuardDeny  the container mounts the operator home and this run is not an admin author's:
//                  the shell and every file write are REFUSED, not asked (an `ask` would let the
//                  run's own author approve their own card).
//   memoryWrite    the narrow write of the channel's MEMORY.md, granted when the shell is not.
//   auto           Auto mode: a permission request is answered without a card.
//   bypass         the admin author's run in an Admin-mode channel.
//   clean          Lean: no permission tool exists, so whatever would ask is refused.

export interface ToolPostureInput {
  allowBash?: unknown;
  autoMode?: unknown;
  adminMode?: unknown;
  /** The admin author's bypass run (the admin-run settings variant). */
  allowBypass?: boolean;
  /** The container mounts the operator home and this run is not an admin author's. */
  homeGuard?: boolean;
  /** channel-memory.js memoryEnabled(meta): already false for a Lean run. */
  memoryEnabled?: boolean;
  clean?: boolean;
}

export interface ToolPosture {
  bashy: boolean;
  askShell: boolean;
  homeGuardDeny: boolean;
  memoryWrite: boolean;
  auto: boolean;
  bypass: boolean;
  clean: boolean;
}

/** The run's tool posture. Pure: the caller resolves every input for THIS run first. */
export function toolPosture({ allowBash, autoMode, adminMode, allowBypass = false, homeGuard = false, memoryEnabled = false, clean = false }: ToolPostureInput = {}): ToolPosture {
  const guarded = homeGuard === true;
  const bashy = !guarded && Boolean(allowBash || autoMode || adminMode || allowBypass);
  return {
    bashy,
    askShell: !bashy && !guarded,
    homeGuardDeny: guarded,
    memoryWrite: memoryEnabled === true && !bashy && !guarded,
    auto: Boolean(autoMode),
    bypass: allowBypass === true,
    clean: clean === true,
  };
}
