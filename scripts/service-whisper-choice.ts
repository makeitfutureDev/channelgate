#!/usr/bin/env node
// Decide whether the system-service installer provisions local Whisper for the SERVICE account.
//
// `npm run setup` records the operator's choice in the runtime root of whoever ran it (root's or
// the operator's ~/.channelgate), while the daemon reads the service account's root
// (/var/lib/channelgate). Without carrying the choice across, a service install silently ended
// up with an unset setting (which means "enabled") and no Whisper runtime, model or ffmpeg.
// Dependency-free on purpose: it runs as root before the service account's settings exist, and
// must not import anything that opens or creates a runtime root.
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const TRUE_VALUES = new Set(["1", "true", "yes", "y", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "n", "off"]);

export type WhisperChoiceSource = "flag" | "environment" | "service" | "setup" | "default";
export interface WhisperChoice { enabled: boolean; source: WhisperChoiceSource }

function storedWhisperEnabled(settingsFile: string | undefined): boolean | null {
  if (!settingsFile) return null;
  try {
    const value = JSON.parse(readFileSync(settingsFile, "utf8"))?.whisperEnabled;
    return typeof value === "boolean" ? value : null;
  } catch {
    return null;
  }
}

function environmentChoice(raw: string | undefined): boolean | null {
  if (raw === undefined || raw === "") return null;
  const word = raw.trim().toLowerCase();
  if (TRUE_VALUES.has(word)) return true;
  if (FALSE_VALUES.has(word)) return false;
  throw new Error("CG_INSTALL_WHISPER must be one of yes/no, true/false, 1/0, or on/off.");
}

// Precedence: an explicit flag, then CG_INSTALL_WHISPER, then the service's own stored setting
// (an existing deployment's admin decision survives a re-run), then the choice `npm run setup`
// recorded for whoever ran it, then the product default (enabled).
export function resolveServiceWhisperChoice({ args = [], env = {}, serviceSettingsFile, setupSettingsFile }: {
  args?: string[];
  env?: Record<string, string | undefined>;
  serviceSettingsFile?: string;
  setupSettingsFile?: string;
} = {}): WhisperChoice {
  const withWhisper = args.includes("--with-whisper");
  const withoutWhisper = args.includes("--without-whisper");
  if (withWhisper && withoutWhisper) throw new Error("Cannot use both --with-whisper and --without-whisper.");
  if (withWhisper || withoutWhisper) return { enabled: withWhisper, source: "flag" };
  const fromEnv = environmentChoice(env.CG_INSTALL_WHISPER);
  if (fromEnv !== null) return { enabled: fromEnv, source: "environment" };
  const service = storedWhisperEnabled(serviceSettingsFile);
  if (service !== null) return { enabled: service, source: "service" };
  const setup = serviceSettingsFile && setupSettingsFile && path.resolve(setupSettingsFile) === path.resolve(serviceSettingsFile)
    ? null
    : storedWhisperEnabled(setupSettingsFile);
  if (setup !== null) return { enabled: setup, source: "setup" };
  return { enabled: true, source: "default" };
}

const SOURCE_LABEL: Record<WhisperChoiceSource, string> = {
  flag: "installer flag",
  environment: "CG_INSTALL_WHISPER",
  service: "the service's existing setting",
  setup: "the choice made during npm run setup",
  default: "the default",
};

// CLI: service-whisper-choice.ts --service-settings <file> [--setup-settings <file>] [--with-whisper|--without-whisper]
// Prints `--with-whisper` or `--without-whisper` on stdout (the flag configure-whisper.mjs takes)
// and a one-line explanation on stderr.
function main(argv: string[]): void {
  const value = (name: string): string | undefined => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] || undefined : undefined;
  };
  const choice = resolveServiceWhisperChoice({
    args: argv,
    env: process.env,
    serviceSettingsFile: value("--service-settings"),
    setupSettingsFile: value("--setup-settings"),
  });
  process.stderr.write(`→ Local Whisper ${choice.enabled ? "on" : "off"} for the service (from ${SOURCE_LABEL[choice.source]}).\n`);
  process.stdout.write(choice.enabled ? "--with-whisper\n" : "--without-whisper\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`❌ ${(error as Error)?.message || error}\n`);
    process.exitCode = 2;
  }
}
