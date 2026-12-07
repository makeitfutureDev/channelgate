// Reads the facts the server rendered into the page: the Activity shell's `cg-boot` data block or
// the admin shell's `cg-ui-release` block. Both are JSON data blocks (never executed); a block that
// is missing or does not have the expected shape is an error, never a guess.
import type { ActivityShellBoot, AdminUiRelease } from "../contracts/boot.ts";

export class BootError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BootError";
  }
}

type Check = (value: unknown) => boolean;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const string: Check = value => typeof value === "string";
const number: Check = value => typeof value === "number" && Number.isFinite(value);
const boolean: Check = value => typeof value === "boolean";
const list = (item: Check): Check => value => Array.isArray(value) && value.every(item);
const shape = (fields: Record<string, Check>): Check => value => isRecord(value) && Object.entries(fields).every(([key, check]) => check(value[key]));

const navPage = shape({ view: string, label: string, href: string, current: boolean });
const platform = shape({ id: string, label: string, conversationLinks: string, voiceClipAutoStart: boolean, nativePersonalSettings: boolean, completionMark: string });
const releasePage = shape({ view: string, label: string, order: number, paths: list(string), requires: list(string), entry: string, styles: list(string) });

const ACTIVITY_BOOT: Record<string, Check> = {
  api: number, ui: string, epoch: number, view: string, theme: string, agent: string, logoColor: string,
  base: value => typeof value === "string" && /^\/activity\/[A-Za-z0-9_-]+$/.test(value),
  csrf: value => typeof value === "string" && value.length > 0,
  themeColors: shape({ dark: string, light: string }),
  pages: list(navPage),
  features: shape({ voiceCalls: boolean, emailAccounts: boolean, admin: boolean }),
  platforms: list(platform),
  feed: shape({ defaultGroupOrder: list(string), defaultGrouping: string, columns: isRecord }),
  sub: shape({ connections: boolean, connectionsNew: boolean, emailPage: boolean }),
  prefs: shape({ automationDays: number, roiDays: number }),
};

function readBlock(id: string, doc: Document): unknown {
  const element = doc.getElementById(id);
  if (!element || element.localName !== "script" || element.getAttribute("type") !== "application/json") throw new BootError(`The page has no ${id} data block`);
  try { return JSON.parse(element.textContent ?? ""); } catch { throw new BootError(`The ${id} data block is not valid JSON`); }
}

function check(data: unknown, fields: Record<string, Check>, what: string): void {
  if (!isRecord(data)) throw new BootError(`The ${what} is not an object`);
  for (const [key, valid] of Object.entries(fields)) {
    if (!valid(data[key])) throw new BootError(`The ${what} has an invalid ${key}`);
  }
}

// The Activity shell's facts.
export function readActivityBoot(doc: Document = document): ActivityShellBoot {
  const data = readBlock("cg-boot", doc);
  check(data, ACTIVITY_BOOT, "Activity boot block");
  return data as ActivityShellBoot;
}

// The admin shell's release facts.
export function readAdminRelease(doc: Document = document): AdminUiRelease {
  const data = readBlock("cg-ui-release", doc);
  check(data, { rev: value => value === null || (typeof value === "string" && /^[0-9a-f]{64}$/.test(value)), epoch: number, api: number, adminPages: list(releasePage) }, "admin release block");
  return data as AdminUiRelease;
}
