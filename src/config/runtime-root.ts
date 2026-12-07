// Where the hidden runtime root is, and the few files under it the self-updater needs. Node
// built-ins only, on purpose: scripts/update-runner.mjs (through src/gateway/update-state.js)
// imports this, and the runner must load with no node_modules at all — it outlives the
// candidate's `npm ci` and is the repair path when that install, or a rollback's, fails partway.
// src/config/paths.js re-exports everything here; the rest of the daemon keeps importing that.
import os from "node:os";
import path from "node:path";

// The pre-rename env names, honoured for one major so an operator's exported shell profile, a
// stale systemd unit, or an old plist does not silently point the daemon at a brand-new empty
// root. Warned about ONCE per process — this is read on nearly every path lookup.
const LEGACY_ENV: Readonly<Record<string, string>> = Object.freeze({ CHANNELGATE_DIR: "CLAUDE_GATEWAY_DIR", CHANNELGATE_DB: "CLAUDE_GATEWAY_DB" });
const warnedLegacyEnv = new Set<string>();
export function readRootEnv(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const current = env[name];
  if (current) return current;
  const legacyName = LEGACY_ENV[name];
  const legacy = legacyName ? env[legacyName] : "";
  if (!legacy) return "";
  if (!warnedLegacyEnv.has(legacyName)) {
    warnedLegacyEnv.add(legacyName);
    console.warn(`[paths] ${legacyName} is deprecated — rename it to ${name}. Honoured for now; support is removed in the next major.`);
  }
  return legacy;
}
// Test seam: the once-per-process warning would otherwise fire in whichever test ran first.
export function resetLegacyEnvWarnings(): void {
  warnedLegacyEnv.clear();
}

export function gatewayRoot(): string {
  const dir = readRootEnv("CHANNELGATE_DIR");
  return dir ? path.resolve(dir) : path.join(os.homedir(), ".channelgate");
}

export const WHISPER_MODEL_NAME = "ggml-large-v3-turbo.bin";
export function whisperModelPath(): string {
  return process.env.WHISPER_MODEL_PATH
    ? path.resolve(process.env.WHISPER_MODEL_PATH)
    : path.join(gatewayRoot(), "models", "whisper", WHISPER_MODEL_NAME);
}
