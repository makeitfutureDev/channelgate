// Test-only settings for the settings layer's own tests: four definitions that exist in no build
// (a toggle with a door rule that depends on the direction of the change, a secret, a choice
// whose options are restricted, a personal toggle), their writers, and the people and
// conversations the tests act as. Import it only AFTER ensureTestEnv(): it reaches the stores.
import "./shipped-model-lists.ts";
import { defaultChannelMeta, getUser, saveChannelMeta, setUser, upsertChannelEntry } from "../../src/config/store.js";
import { getDb } from "../../src/db/index.js";
import { invalid } from "../../src/gateway/settings/refusal.ts";
import { createSettingsRegistry, defineSetting } from "../../src/gateway/settings/registry.ts";
import { RUNTIME_SETTINGS } from "../../src/gateway/settings/runtime.ts";
import { createSettingsService, type SettingWriter, type SettingWriters, type SettingsServiceOptions } from "../../src/gateway/settings/service.ts";
import type { DoorContext, SettingActor, SettingDefinition, SettingDoor, SettingLane } from "../../src/gateway/settings/types.ts";

export const MEMORY = "test.memory";
export const TOOLBOX_KEY = "test.toolboxKey";
export const PROFILE = "test.profile";
export const REPLY_MENTIONS = "test.replyMentions";
export const CARD_WHY = "Turning memory on from the Activity page needs a manager's approval.";
export const VOICE_WHY = "By voice only an organization admin changes memory.";
export const NOT_ON_ACTIVITY = "The profile is not offered on the Activity page.";

const OPEN = { command: "open", menu: "open", activity: "open", admin: "open", voice: "open", tool: "open" } as const;
type Loose = Record<string, unknown>;
const field = (meta: unknown, name: string): unknown => (meta as Loose | null)?.[name];

// A toggle a manager changes. On the Activity page turning it ON needs an approval card and
// turning it off does not; by voice it needs an organization admin.
const memory = defineSetting<boolean>({
  key: MEMORY, group: "policy", scopes: ["channel"], label: "Memory", description: "Whether the conversation keeps a memory.", kind: "toggle", writer: "policy",
  authority: () => "manager",
  readable: () => "participant",
  doors: {
    ...OPEN,
    activity: ({ from, to }) => (to === true && from !== true ? { card: "manage", needs: "manager", why: CARD_WHY } : "open"),
    voice: { stricter: "admin", why: VOICE_WHY },
  },
  read: async (ctx) => { const value = field(ctx.meta, "memory") === true; return { value, effective: value, inheritedFrom: null }; },
  parse(raw) { if (typeof raw !== "boolean") throw invalid("Memory is on or off."); return raw; },
  command: { name: "memory", aliases: ["mem"], usage: "/memory on|off" },
});

// A secret. Its definition hands the layer the RAW value, and its parse error repeats what was
// typed: whatever leaves the layer must still be { configured } only.
const toolboxKey = defineSetting<string>({
  key: TOOLBOX_KEY, group: "access", scopes: ["channel"], label: "Toolbox key", description: "The key of the conversation's toolbox.", kind: "secret", writer: "access",
  authority: () => "owner-or-manager",
  doors: OPEN,
  read: async (ctx) => { const value = String(field(ctx.meta, "makeToolboxKey") || ""); return { value, effective: value, inheritedFrom: null }; },
  parse(raw) {
    if (typeof raw !== "string") throw invalid("A key is text.");
    if (raw && raw.length < 12) throw new Error(`The key ${raw} is too short.`);
    return raw;
  },
});

// A choice everybody in the conversation may read, whose list of options only an organization
// admin may see. Not offered on the Activity page nor through a tool.
const profile = defineSetting<string>({
  key: PROFILE, group: "posture", scopes: ["channel"], label: "Profile", description: "The conversation's profile.", kind: "choice", writer: "posture",
  authority: () => "manager",
  readable: () => "participant",
  optionsReadable: "admin",
  doors: { ...OPEN, activity: { excluded: NOT_ON_ACTIVITY }, tool: { excluded: "The profile is not changed through a tool." } },
  read: async (ctx) => { const value = String(field(ctx.meta, "profile") || ""); return { value, effective: value || "standard", inheritedFrom: value ? null : "gateway" }; },
  options: async () => [{ value: "standard", label: "Standard" }, { value: "careful", label: "Careful" }],
  parse(raw) { if (typeof raw !== "string") throw invalid("A profile is text."); return raw; },
});

const replyMentions = defineSetting<boolean>({
  key: REPLY_MENTIONS, group: "personal", scopes: ["person"], label: "Reply mentions", description: "Whether replies mention the person.", kind: "toggle", writer: "person",
  authority: () => "self",
  doors: OPEN,
  read: async (ctx) => { const value = ((await getUser(ctx.target.userId)) as Loose | null)?.replyMentions === true; return { value, effective: value, inheritedFrom: null }; },
  parse(raw) { if (typeof raw !== "boolean") throw invalid("Reply mentions are on or off."); return raw; },
});

export const TEST_SETTINGS: readonly SettingDefinition[] = [memory, toolboxKey, profile, replyMentions];

/** Stores each changed setting in one field of the conversation's record. */
export const channelFields = (fields: Record<string, string>): SettingWriter => ({
  async plan({ changes, ctx }) {
    return {
      stored: Object.entries(fields).map(([setting, name]) => ({ field: name, setting, value: field(ctx.meta, name) })),
      preview: changes.map((change) => ({ key: change.definition.key, from: change.from, to: change.value })),
      channel: {
        patch: () => (changes.length ? Object.fromEntries(changes.map((change) => [fields[change.definition.key], change.value])) : null),
        outcomes: (before, after) => changes.map((change) => ({ key: change.definition.key, from: field(before, fields[change.definition.key]), to: field(after, fields[change.definition.key]) })),
      },
    };
  },
});

const personFields: SettingWriter = {
  async plan({ changes, target }) {
    const user = (await getUser(target.userId)) as Loose | null;
    return {
      stored: [{ field: "replyMentions", setting: REPLY_MENTIONS, value: user?.replyMentions === true }],
      preview: changes.map((change) => ({ key: change.definition.key, from: change.from, to: change.value })),
      person: {
        patch: () => (changes.length ? { replyMentions: changes[0].value } : null),
        outcomes: (before, after) => [{ key: REPLY_MENTIONS, from: before.replyMentions === true, to: after.replyMentions === true }],
        events: () => [{ event: "user_setting_changed", fields: { author: target.userId, setting: REPLY_MENTIONS } }],
      },
    };
  },
};

export const TEST_WRITERS: SettingWriters = {
  policy: channelFields({ [MEMORY]: "memory" }),
  access: channelFields({ [TOOLBOX_KEY]: "makeToolboxKey" }),
  posture: channelFields({ [PROFILE]: "profile" }),
  person: personFields,
};

/** The runtime settings of the build beside the test-only ones, behind one service. */
export function testService(options: SettingsServiceOptions = {}) {
  const registry = createSettingsRegistry([...RUNTIME_SETTINGS, ...TEST_SETTINGS]);
  return { registry, ...createSettingsService(registry, { ...options, writers: { ...TEST_WRITERS, ...(options.writers || {}) } }) };
}

// ── Who acts, and through which door ──────────────────────────────────────────────────────────
export const person = (accountId: string, extra: Partial<SettingActor> = {}): SettingActor => ({ accountId, principal: "person", trusted: true, ...extra });
export const doorOf = (door: SettingDoor, actor: SettingActor, extra: Partial<DoorContext> = {}): DoorContext =>
  ({ door, source: `test-${door}`, actor, surface: "private", admission: async () => {}, ...extra });

/** A session's lane with nothing in it, counting how often what waits outside it was asked. */
export function idleLane(): SettingLane & { asked: number } {
  const lane = {
    asked: 0,
    work: () => ({ active: [] as { author: string; kind: string }[], clearing: false }),
    waiting: async () => { lane.asked += 1; return { count: 0, authors: [] as string[] }; },
    reset: async () => {},
  };
  return lane;
}

// ── People and conversations ──────────────────────────────────────────────────────────────────
export const PEOPLE = { admin: "U0SETADMIN", manager: "U0SETMANAGER", member: "U0SETMEMBER", owner: "U0SETOWNER" } as const;
const store = { setUser, upsertChannelEntry, saveChannelMeta, defaultChannelMeta } as unknown as {
  setUser(id: string, patch: Loose): Promise<unknown>;
  upsertChannelEntry(id: string, entry: Loose): Promise<{ slug: string; name: string }>;
  saveChannelMeta(slug: string, meta: Loose): Promise<unknown>;
  defaultChannelMeta(entry: Loose): Loose;
};

export async function seedPeople(): Promise<void> {
  await store.setUser(PEOPLE.admin, { name: "Admin", approved: true, isAdmin: true });
  for (const id of [PEOPLE.manager, PEOPLE.member, PEOPLE.owner]) await store.setUser(id, { name: id, approved: true, isAdmin: false });
}

let sequence = 0;
/** A stored channel only the listed manager (and organization admins) may manage. */
export async function channel(extra: Loose = {}): Promise<{ channelId: string; slug: string }> {
  const channelId = `C0SET${String(++sequence).padStart(4, "0")}`;
  const entry = await store.upsertChannelEntry(channelId, { name: `settings-${sequence}`, platform: "slack", type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { ...store.defaultChannelMeta({ channelId, name: entry.name, platform: "slack", type: "channel", isDM: false }),
    manageAccess: "custom", managers: [PEOPLE.manager], ...extra });
  return { channelId, slug: entry.slug };
}
/** A stored direct message that belongs to `owner`. */
export async function directMessage(owner: string = PEOPLE.owner): Promise<{ channelId: string; slug: string }> {
  const channelId = `D0SET${String(++sequence).padStart(4, "0")}`;
  const entry = await store.upsertChannelEntry(channelId, { name: `dm-${sequence}`, platform: "slack", type: "im", isDM: true });
  await store.saveChannelMeta(entry.slug, { ...store.defaultChannelMeta({ channelId, name: entry.name, platform: "slack", type: "im", isDM: true }), dmUserId: owner });
  return { channelId, slug: entry.slug };
}

// ── What was written ──────────────────────────────────────────────────────────────────────────
export type EventRow = { event: string; channel: string; author: string; slug: string; data: Loose };
export function events(event?: string): EventRow[] {
  const rows = getDb().prepare("SELECT event, channel, author, slug, data FROM events ORDER BY id").all() as { event: string; channel: string; author: string; slug: string; data: string | null }[];
  return rows.filter((row) => !event || row.event === event).map((row) => ({ ...row, data: row.data ? JSON.parse(row.data) as Loose : {} }));
}
/** Everything the events table holds, as text: for "this value is nowhere in it". */
export const everyEventText = (): string => JSON.stringify(getDb().prepare("SELECT * FROM events").all());
export const threadRows = (slug: string, sessionKey: string): Record<string, string> => Object.fromEntries((getDb()
  .prepare("SELECT kind, value FROM thread_overrides WHERE slug = ? AND thread_key = ? ORDER BY kind").all(slug, sessionKey) as { kind: string; value: string }[])
  .map((row) => [row.kind, row.value]));
