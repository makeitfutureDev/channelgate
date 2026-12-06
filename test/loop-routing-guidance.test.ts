// ART-005 (QA campaign fire82): "Check every minute whether <path> exists. Stop after three checks
// and summarize" made BOTH engines chain separate one-time `create_schedule` calls. Claude never
// opened the gateway-usage skill; it acted on the always-loaded managed block ("A bounded 'check
// every N minutes, K times' also uses a schedule/watcher") and on the create_schedule description,
// neither of which named its native pacing tools. Codex read loops.md, which only said "offer
// create_schedule", and created three schedules unasked. Every surface an engine can act on must
// route a counted short repeat to the native loop, forbid a one-time schedule chain, and say that
// without pacing tools a schedule is OFFERED, not created.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { gatewayInstructionsBlock } = await import("../src/gateway/folders.js");
const { register } = await import("../src/mcp/tools/schedules.js");

type ToolDefinition = { description?: string };

function createScheduleDescription(): string {
  const definitions = new Map<string, ToolDefinition>();
  register(
    { registerTool: (name: string, definition: ToolDefinition) => { definitions.set(name, definition); } },
    { channelId: "C0LOOPROUTE", slug: "loop-route", createdBy: "U0LOOPROUTE", text: (value: string) => value },
  );
  // `create_schedule` became the `schedules` tool's `create` action in 0.7.3: its line is in the tool's description.
  const description = definitions.get("schedules")?.description;
  assert.ok(description, "schedules is registered with a description");
  return description;
}

const guide = (name: string) => readFileSync(new URL(`../src/gateway/gateway-usage/${name}`, import.meta.url), "utf8");

test("the always-loaded managed block routes a counted repeat to the native loop, not a schedule", () => {
  for (const meta of [{}, { adminMode: true, autoMode: true }, { cleanMode: true }]) {
    const block = gatewayInstructionsBlock(meta);
    assert.doesNotMatch(block, /also uses a schedule\/watcher/);
    assert.match(block, /"check every <1h, K times" is a loop \(`ScheduleWakeup`/);
    assert.match(block, /only offer\s+`schedules` `create`/);
    // Scoped: only an UNASKED repeat faster than an hour is a loop. ScheduleWakeup caps a delay at
    // 3600 s, so "every 3 hours, 4 times" and an explicit "schedule a task…" stay create_schedule.
    assert.match(block, /Unasked, "check every <1h/);
    assert.doesNotMatch(block, /"check every N minutes, K times" is a loop/);
    assert.match(block, /never one-time schedule chains/);
  }
});

test("the create_schedule description sends a short in-thread repeat to the loop and forbids chaining", () => {
  const description = createScheduleDescription();
  assert.match(description, /NOT for a short repeat in THIS thread/);
  assert.match(description, /`ScheduleWakeup`\/`CronCreate`/);
  assert.match(description, /Never chain one-time `in_minutes` schedules/);
  assert.match(description, /only OFFER a schedule/);
  assert.match(description, /create it only after the user accepts/);
});

test("loops.md and reminders.md tell a harness without pacing tools to offer, not create, a schedule", () => {
  const loops = guide("references/loops.md");
  assert.match(loops, /\*\*Offer it; do not create it\.\*\*/);
  assert.match(loops, /runs on the channel's default engine/);
  assert.match(loops, /series of one-time `in_minutes` schedules created up front/);
  const reminders = guide("references/reminders.md");
  assert.match(reminders, /never emulate it with a series of one-time `in_minutes` schedules/);
  assert.match(reminders, /OFFER a schedule; create it only after the user accepts/);
  const skill = guide("SKILL.md");
  assert.match(skill, /counted short check \("every minute, 3 times"\) \| `references\/loops\.md`/);
  // ART-005 Codex (fire87): reading only SKILL.md, Codex offered a schedule naming the fresh session
  // and the floor but not the engine change. The routing row itself names all three differences.
  const row = skill.split("\n").find((line) => line.includes('counted short check ("every minute, 3 times")')) || "";
  assert.match(row, /only OFFER `schedules` `create`/);
  assert.match(row, /fresh session without this thread/);
  assert.match(row, /runs on the channel's default engine \(not this thread's harness\)/);
  assert.match(row, /recurring floor/);
});
