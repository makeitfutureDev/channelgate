// One rule in the schedules tool text and the operating manual: a reminder someone asks for
// THEMSELF ("remind me …") pings that person (kind 'reminder', notify 'user' with their id); a
// reminder for the channel and a recurring task keep the default; a reminder's prompt is the
// person's own words. No default changes in code — only what the text tells the agent.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { register } = await load("../src/mcp/tools/schedules.js");

function description(): string {
  let text = "";
  register({ registerTool: (name: string, spec: { description?: string }) => { if (name === "schedules") text = spec.description || ""; } },
    { channelId: "C_REMIND", slug: "remind", createdBy: "U_ME", requireAdmin: async () => false, text: (value: string) => value });
  return text;
}

test("the tool text maps 'remind me' to a ping of the requester and keeps the default for the channel", () => {
  const text = description();
  assert.match(text, /A reminder someone asks for THEMSELF \('remind me …'\) pings that person: `kind:'reminder'`, `notify:'user'` with [^`]+ in `notify_user`\./);
  assert.match(text, /are what 'remind the channel\/us\/everyone …' and 'every morning do X' mean\./);
  assert.match(text, /\(for a reminder, the person's own words, unembellished\)/);
  assert.doesNotMatch(text, /plain 'remind me'/);
});

test("the manual says the same and agrees with its own worked example", () => {
  const page = readFileSync(new URL("../src/gateway/gateway-usage/references/reminders.md", import.meta.url), "utf8");
  const flat = page.replace(/\s+/g, " ");
  assert.match(flat, /A reminder someone asks for THEMSELF \("remind me …"\) pings that person: `kind:"reminder"`, `notify:"user"`, their id in `notify_user`\./);
  assert.match(flat, /the person's own words, unembellished/);
  assert.doesNotMatch(flat, /a plain "remind me" means the default/);
  assert.match(flat, /"Remind me in 2 hours to call the client" → `schedules` with `action:"create"`, `in_minutes:120`, `kind:"reminder"`, `prompt:"Call the client"`, `notify:"user"`, `notify_user:<their id>`/);
});
