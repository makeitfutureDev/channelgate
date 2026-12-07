// The settings getters that read their default, bounds and choices from the gateway settings table
// (src/config/gateway-settings.ts) through declaredValue in src/config/settings.js. The rows below
// were captured from the getters before they read the table (each was a literal copy then), so a
// getter answers every stored value — unset, out of range, of another type, unknown — exactly as it
// did. Then: every declared `default` is what its getter reads on empty settings with no
// environment, and the run limits still fall back to their environment variables.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const settings = await import("../src/config/settings.js") as unknown as Record<string, any>;
const { settingsFile } = await import("../src/config/paths.js");
const { GATEWAY_SETTINGS_FIELDS: FIELDS } = await import("../src/config/gateway-settings.ts");
const { getBindHost } = await import("../src/web/security.js");

// Written straight to the file: saveSettings would refuse a new Drive sync value without the
// Enterprise feature, and these rows are about reading.
function store(values: Record<string, unknown>): void {
  mkdirSync(path.dirname(settingsFile()), { recursive: true });
  writeFileSync(settingsFile(), JSON.stringify(values));
}
// `name` or `name().member` of the settings module.
function read(getter: string): unknown {
  const member = /^(\w+)\(\)\.(\w+)$/.exec(getter);
  return member ? settings[member[1]]()[member[2]] : settings[getter]();
}
// Every environment variable a declaration feeds or falls back to, cleared for one test.
function withoutEnv<T>(fn: () => T): T {
  const names = FIELDS.flatMap((field) => [field.env, field.envFallback]).filter((name): name is string => Boolean(name));
  const saved = new Map(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  try { return fn(); } finally {
    for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
}

const ABSENT = Symbol("absent");
type Case = { getter: string; key: string; rows: [unknown, unknown][] };

const CASES: Case[] = [
  { getter: "getScheduleMinIntervalMinutes", key: "scheduleMinIntervalMinutes", rows: [[ABSENT, 60], [null, 60], ["", 60], ["abc", 60], [true, 1], [false, 60], [0, 60], [-1, 60], [0.5, 60], [1, 1], [1.5, 1], [59.9, 59], [60, 60], [61.7, 61], [1440, 1440], [1441, 1441], [100000, 100000], ["30", 30], [" 45 ", 45], ["1e3", 1000], [[], 60], [[7], 7], [{}, 60]] },
  { getter: "getScheduleMaxPerChannel", key: "scheduleMaxPerChannel", rows: [[ABSENT, 20], [null, 20], ["", 20], ["abc", 20], [true, 1], [false, 20], [0, 20], [-1, 20], [0.5, 20], [1, 1], [1.5, 1], [59.9, 59], [60, 60], [61.7, 61], [1440, 1440], [1441, 1441], [100000, 100000], ["30", 30], [" 45 ", 45], ["1e3", 1000], [[], 20], [[7], 7], [{}, 20]] },
  { getter: "getNoResponseReminderHours", key: "noResponseReminderHours", rows: [[ABSENT, 24], [null, 24], ["", 24], ["abc", 24], [true, 1], [false, 24], [0, 24], [-1, 24], [0.5, 24], [1, 1], [1.5, 1.5], [59.9, 59.9], [60, 60], [61.7, 61.7], [1440, 1440], [1441, 1441], [100000, 100000], ["30", 30], [" 45 ", 45], ["1e3", 1000], [[], 24], [[7], 7], [{}, 24]] },
  { getter: "getDriveSyncIntervalMinutes", key: "driveSyncIntervalMinutes", rows: [[ABSENT, 15], [null, 15], ["", 15], ["abc", 15], [true, 1], [false, 15], [0, 15], [-1, 15], [0.5, 15], [1, 1], [1.5, 1], [59.9, 59], [60, 60], [61.7, 61], [1440, 1440], [1441, 1441], [100000, 100000], ["30", 30], [" 45 ", 45], ["1e3", 1000], [[], 15], [[7], 7], [{}, 15]] },
  { getter: "getSkillsSyncIntervalMinutes", key: "skillsSyncIntervalMinutes", rows: [[ABSENT, 60], [null, 0], ["", 0], ["abc", 60], [true, 1], [false, 0], [0, 0], [-1, 60], [0.5, 0.5], [1, 1], [1.5, 1.5], [59.9, 59.9], [60, 60], [61.7, 61.7], [1440, 1440], [1441, 1440], [100000, 1440], ["30", 30], [" 45 ", 45], ["1e3", 1000], [[], 0], [[7], 7], [{}, 60]] },
  { getter: "getSkillsContextWarnTokens", key: "skillsContextWarnTokens", rows: [[ABSENT, 6000], [null, 6000], ["", 6000], ["abc", 6000], [true, 1], [false, 6000], [0, 6000], [-1, 6000], [0.5, 0], [1, 1], [1.5, 1], [59.9, 59], [60, 60], [61.7, 61], [1440, 1440], [1441, 1441], [100000, 100000], ["30", 30], [" 45 ", 45], ["1e3", 1000], [[], 6000], [[7], 7], [{}, 6000]] },
  { getter: "getMemoryReviewEvery", key: "memoryReviewEvery", rows: [[ABSENT, 5], [null, 5], ["", 5], ["abc", 5], [true, 1], [false, 0], [0, 0], [-1, 5], [0.5, 0], [1, 1], [1.5, 1], [59.9, 59], [60, 60], [61.7, 61], [1440, 1440], [1441, 1441], [100000, 100000], ["30", 30], [" 45 ", 45], ["1e3", 1000], [[], 0], [[7], 7], [{}, 5]] },
  { getter: "getContextWindow", key: "contextWindow", rows: [[ABSENT, 200000], [null, 200000], ["", 200000], ["abc", 200000], [true, 1], [false, 200000], [0, 200000], [-1, 200000], [0.5, 0.5], [1, 1], [1.5, 1.5], [59.9, 59.9], [60, 60], [61.7, 61.7], [1440, 1440], [1441, 1441], [100000, 100000], ["30", 30], [" 45 ", 45], ["1e3", 1000], [[], 200000], [[7], 7], [{}, 200000]] },
  { getter: "getCodexRatePer1MTokens", key: "codexRatePer1MTokens", rows: [[ABSENT, 0], [null, 0], ["", 0], ["abc", 0], [true, 1], [false, 0], [0, 0], [-1, 0], [0.5, 0.5], [1, 1], [1.5, 1.5], [59.9, 59.9], [60, 60], [61.7, 61.7], [1440, 1440], [1441, 1441], [100000, 100000], ["30", 30], [" 45 ", 45], ["1e3", 1000], [[], 0], [[7], 7], [{}, 0]] },
  { getter: "getShowMessageCost", key: "showMessageCost", rows: [[ABSENT, true], [null, false], [true, true], [false, false], [0, false], [1, true], ["", false], ["false", true], ["yes", true], [[], true], [{}, true]] },
  { getter: "getWhisperEnabled", key: "whisperEnabled", rows: [[ABSENT, true], [null, false], [true, true], [false, false], [0, false], [1, true], ["", false], ["false", true], ["yes", true], [[], true], [{}, true]] },
  { getter: "getAgentsFile", key: "agentsFile", rows: [[ABSENT, true], [null, false], [true, true], [false, false], [0, false], [1, true], ["", false], ["false", true], ["yes", true], [[], true], [{}, true]] },
  { getter: "getAgentMemory", key: "agentMemory", rows: [[ABSENT, true], [null, false], [true, true], [false, false], [0, false], [1, true], ["", false], ["false", true], ["yes", true], [[], true], [{}, true]] },
  { getter: "getMemoryReviewNotify", key: "memoryReviewNotify", rows: [[ABSENT, true], [null, false], [true, true], [false, false], [0, false], [1, true], ["", false], ["false", true], ["yes", true], [[], true], [{}, true]] },
  { getter: "getFollowupRemindersEnabled", key: "followupRemindersEnabled", rows: [[ABSENT, true], [null, false], [true, true], [false, false], [0, false], [1, true], ["", false], ["false", true], ["yes", true], [[], true], [{}, true]] },
  { getter: "getPublicFileLinksEnabled", key: "publicFileLinksEnabled", rows: [[ABSENT, false], [null, false], [true, true], [false, false], [0, false], [1, true], ["", false], ["false", true], ["yes", true], [[], true], [{}, true]] },
  { getter: "getDriveSyncEnabled", key: "driveSyncEnabled", rows: [[ABSENT, false], [null, false], [true, true], [false, false], [0, false], [1, true], ["", false], ["false", true], ["yes", true], [[], true], [{}, true]] },
  { getter: "getDefaultNudges", key: "defaultNudges", rows: [[ABSENT, false], [null, false], [true, true], [false, false], [0, false], [1, true], ["", false], ["false", true], ["yes", true], [[], true], [{}, true]] },
  { getter: "getEmailAccountsEnabled", key: "emailAccountsEnabled", rows: [[ABSENT, false], [null, false], [true, true], [false, false], [0, false], [1, false], ["", false], ["false", false], ["yes", false], [[], false], [{}, false]] },
  { getter: "getApprovalLinks", key: "approvalLinks", rows: [[ABSENT, "auto"], [null, "auto"], ["", "auto"], ["auto", "auto"], ["always", "always"], ["off", "off"], ["AUTO", "auto"], ["ALWAYS", "auto"], ["OFF", "auto"], [" auto", "auto"], [" always", "auto"], [" off", "auto"], [1, "auto"], [true, "auto"], [[], "auto"]] },
  { getter: "getDriveSyncConflict", key: "driveSyncConflict", rows: [[ABSENT, "newer"], [null, "newer"], ["", "newer"], ["newer", "newer"], ["older", "older"], ["larger", "larger"], ["path1", "path1"], ["path2", "path2"], ["NEWER", "newer"], ["OLDER", "newer"], ["LARGER", "newer"], ["PATH1", "newer"], ["PATH2", "newer"], [" newer", "newer"], [" older", "newer"], [" larger", "newer"], [" path1", "newer"], [" path2", "newer"], [1, "newer"], [true, "newer"], [[], "newer"]] },
  { getter: "getComposioMode", key: "composioMode", rows: [[ABSENT, "personal"], [null, "personal"], ["", "personal"], ["personal", "personal"], ["sdk", "sdk"], ["PERSONAL", "personal"], ["SDK", "personal"], [" personal", "personal"], [" sdk", "personal"], [1, "personal"], [true, "personal"], [[], "personal"]] },
  { getter: "getDefaultChannelAccess", key: "defaultChannelAccess", rows: [[ABSENT, "approved"], [null, "approved"], ["", "approved"], ["approved", "approved"], ["admins", "admins"], ["none", "none"], ["everyone", "approved"], ["APPROVED", "approved"], ["ADMINS", "approved"], ["NONE", "approved"], ["EVERYONE", "approved"], [" approved", "approved"], [" admins", "approved"], [" none", "approved"], [" everyone", "approved"], [1, "approved"], [true, "approved"], [[], "approved"]] },
  { getter: "getDriveSyncKeyFile", key: "driveSyncKeyFile", rows: [[ABSENT, ""], [null, ""], ["", ""], ["   ", ""], [" x ", "x"], ["x", "x"], [5, ""], [true, ""], [[], ""], [{}, ""]] },
  { getter: "getDriveSyncSubject", key: "driveSyncSubject", rows: [[ABSENT, ""], [null, ""], ["", ""], ["   ", ""], [" x ", "x"], ["x", "x"], [5, ""], [true, ""], [[], ""], [{}, ""]] },
  { getter: "getDriveSyncRclonePath", key: "driveSyncRclonePath", rows: [[ABSENT, "rclone"], [null, "rclone"], ["", "rclone"], ["   ", "rclone"], [" x ", "x"], ["x", "x"], [5, "rclone"], [true, "rclone"], [[], "rclone"], [{}, "rclone"]] },
  { getter: "getAgentsInstructions", key: "agentsInstructions", rows: [[ABSENT, ""], [null, ""], ["", ""], ["   ", "   "], [" x ", " x "], ["x", "x"], [5, ""], [true, ""], [[], ""], [{}, ""]] },
  { getter: "getSkillsPublish().repo", key: "skillsPublishRepo", rows: [[ABSENT, ""], [null, ""], ["", ""], ["   ", ""], [" x ", "x"], ["x", "x"], [5, ""], [true, ""], [[], ""], [{}, ""]] },
  { getter: "getSkillsPublish().branch", key: "skillsPublishBranch", rows: [[ABSENT, "main"], [null, "main"], ["", "main"], ["   ", "main"], [" x ", "x"], ["x", "x"], [5, "main"], [true, "main"], [[], "main"], [{}, "main"]] },
  { getter: "getSkillsPublish().subpath", key: "skillsPublishSubpath", rows: [[ABSENT, "skills"], [null, "skills"], ["", ""], ["   ", ""], [" x ", "x"], ["x", "x"], [5, "skills"], [true, "skills"], [[], "skills"], [{}, "skills"], ["/a/b/", "a/b"], ["//", ""]] },
  { getter: "getSkillsPublish().mode", key: "skillsPublishMode", rows: [[ABSENT, "commit"], [null, "commit"], ["", "commit"], ["commit", "commit"], ["off", "off"], ["COMMIT", "commit"], ["OFF", "commit"], [" commit", "commit"], [" off", "commit"], [1, "commit"], [true, "commit"], [[], "commit"]] },
];

// [stored maxConcurrentRuns and reservedInteractiveRuns, both environment variables, total, reserve]
const RUN_CONCURRENCY: [unknown, string | undefined, number, number][] = [
  [ABSENT, undefined, 8, 2],
  [ABSENT, "", 8, 2],
  [ABSENT, "12", 12, 11],
  [ABSENT, "0", 8, 0],
  [ABSENT, "-1", 8, 2],
  [ABSENT, "abc", 8, 2],
  [ABSENT, "1.9", 1, 0],
  [ABSENT, "1000", 1000, 999],
  [0, undefined, 8, 0],
  [0, "", 8, 0],
  [0, "12", 12, 0],
  [0, "0", 8, 0],
  [0, "-1", 8, 0],
  [0, "abc", 8, 0],
  [0, "1.9", 1, 0],
  [0, "1000", 1000, 0],
  [1, undefined, 1, 0],
  [1, "", 1, 0],
  [1, "12", 1, 0],
  [1, "0", 1, 0],
  [1, "-1", 1, 0],
  [1, "abc", 1, 0],
  [1, "1.9", 1, 0],
  [1, "1000", 1, 0],
  [3, undefined, 3, 2],
  [3, "", 3, 2],
  [3, "12", 3, 2],
  [3, "0", 3, 2],
  [3, "-1", 3, 2],
  [3, "abc", 3, 2],
  [3, "1.9", 3, 2],
  [3, "1000", 3, 2],
  [3.5, undefined, 8, 2],
  [3.5, "", 8, 2],
  [3.5, "12", 12, 11],
  [3.5, "0", 8, 0],
  [3.5, "-1", 8, 2],
  [3.5, "abc", 8, 2],
  [3.5, "1.9", 1, 0],
  [3.5, "1000", 1000, 999],
  ["4", undefined, 8, 2],
  ["4", "", 8, 2],
  ["4", "12", 12, 11],
  ["4", "0", 8, 0],
  ["4", "-1", 8, 2],
  ["4", "abc", 8, 2],
  ["4", "1.9", 1, 0],
  ["4", "1000", 1000, 999],
  [500, undefined, 500, 2],
  [500, "", 500, 2],
  [500, "12", 500, 12],
  [500, "0", 500, 0],
  [500, "-1", 500, 2],
  [500, "abc", 500, 2],
  [500, "1.9", 500, 1],
  [500, "1000", 500, 499],
  [501, undefined, 8, 2],
  [501, "", 8, 2],
  [501, "12", 12, 11],
  [501, "0", 8, 0],
  [501, "-1", 8, 2],
  [501, "abc", 8, 2],
  [501, "1.9", 1, 0],
  [501, "1000", 1000, 999],
  [-1, undefined, 8, 2],
  [-1, "", 8, 2],
  [-1, "12", 12, 11],
  [-1, "0", 8, 0],
  [-1, "-1", 8, 2],
  [-1, "abc", 8, 2],
  [-1, "1.9", 1, 0],
  [-1, "1000", 1000, 999],
];

test("each table-driven getter answers every stored value as it did before it read the table", () => {
  withoutEnv(() => {
    for (const { getter, key, rows } of CASES) {
      for (const [input, expected] of rows) {
        store(input === ABSENT ? {} : { [key]: input });
        assert.deepStrictEqual(read(getter), expected, `${getter} with ${key} = ${input === ABSENT ? "(unset)" : JSON.stringify(input)}`);
      }
    }
  });
});

test("the run limits fall back to their environment variables, and their stored bounds hold", () => {
  withoutEnv(() => {
    for (const [stored, env, total, reserve] of RUN_CONCURRENCY) {
      if (env !== undefined) { process.env.MAX_CONCURRENT_RUNS = env; process.env.RESERVED_INTERACTIVE_RUNS = env; }
      else { delete process.env.MAX_CONCURRENT_RUNS; delete process.env.RESERVED_INTERACTIVE_RUNS; }
      store(stored === ABSENT ? {} : { maxConcurrentRuns: stored, reservedInteractiveRuns: stored });
      assert.deepStrictEqual(settings.getRunConcurrency(), { maxConcurrentRuns: total, reservedInteractiveRuns: reserve },
        `stored ${stored === ABSENT ? "(unset)" : JSON.stringify(stored)}, environment ${JSON.stringify(env)}`);
    }
  });
});

test("every declared default is what its getter reads on empty settings with no environment", () => {
  withoutEnv(() => {
    store({});
    const defaulted = FIELDS.filter((field) => !field.family && Object.hasOwn(field, "default"));
    assert.ok(defaulted.length > 50);
    // A key the listing omits is read where it is used.
    const readers: Record<string, () => unknown> = { ...settings.GATEWAY_SETTING_READERS, bindHost: getBindHost, updateChecks: settings.getUpdateChecks };
    for (const field of defaulted) {
      assert.ok(Object.hasOwn(readers, field.name), `${field.name} declares a default but has no reader`);
      assert.deepStrictEqual(readers[field.name](), field.default, `${field.name} on empty settings`);
    }
  });
});

test("an environment value still wins over the declared default where the setting feeds one", () => {
  withoutEnv(() => {
    store({});
    process.env.SESSION_KEEPALIVE = "30m";
    process.env.COMPOSIO_MCP_URL = "https://composio.example/mcp";
    assert.equal(settings.GATEWAY_SETTING_READERS.sessionKeepalive(), "30m");
    assert.equal(settings.GATEWAY_SETTING_READERS.composioMcpUrl(), "https://composio.example/mcp");
    store({ sessionKeepalive: "5m", composioMcpUrl: "https://stored.example/mcp" });
    assert.equal(settings.GATEWAY_SETTING_READERS.sessionKeepalive(), "5m");
    assert.equal(settings.GATEWAY_SETTING_READERS.composioMcpUrl(), "https://stored.example/mcp");
  });
});
