// All output here goes to a shared chat. Keep only aggregate sizes and the public skill and
// connection names. Never retain prompt bodies, MCP config, personal grant names or account ids.
import { lstat } from "node:fs/promises";
import path from "node:path";
import { channelBudgetStatus } from "./channel-budget.js";
import { readSubscriptionUsage } from "./subscription-usage.js";
import { conversationConnectionsLine } from "./connection-availability.ts";
import { connectionListOf, connectionName } from "../config/connection-list.ts";
import { readSessionContext } from "./session-context.ts";
import { sessionSelection } from "./session-selection.ts";
import { getThreadClean } from "./thread-engine.js";
import { effectiveWorkDir } from "./folders.js";
import { resolveSkillProfile } from "./skills/resolve.js";
import { memoryEnabled, readMemorySnapshot } from "./channel-memory.js";
import { sessionGeneration } from "./sessions.js";
import type { CommandContext } from "./commands.ts";

interface Footprint {
  generation: number; request: number; gateway: number; memory: number; skills: string[];
  connections: string[]; skipped: number; clean: boolean;
}
const recent = new Map<string, Footprint>();
const key = (slug: string, thread: string) => JSON.stringify([slug, thread]);
export function rememberFootprint(slug: string, thread: string, sample: Footprint): void {
  recent.delete(key(slug, thread));
  recent.set(key(slug, thread), sample);
  while (recent.size > 2000) recent.delete(recent.keys().next().value!);
}
const names = (values: string[]) => values.length ? values.slice(0, 40).map(x => x.replace(/[^\p{L}\p{N}_. -]/gu, "").slice(0, 70)).join(", ")
  + (values.length > 40 ? ` and ${values.length - 40} more` : "") : "none";
export const publicConnections = (shared: unknown) => connectionListOf(shared).map(connectionName).filter(Boolean);

export async function fileSizes(cwd: string): Promise<string[]> {
  const files = ["CLAUDE.md", "AGENTS.md", "AGENTS.local.md", "GEMINI.md"];
  const rows: string[] = [];
  for (const name of files) {
    const stat = await lstat(path.join(cwd, name)).catch(() => null);
    if (stat?.isFile()) rows.push(`${name} ${stat.size} B${stat.size > 32000 ? " (large)" : ""}`);
    else if (stat?.isSymbolicLink()) rows.push(name + " (link)");
  }
  return rows;
}

export function quotaText(rows: any[], engine: string): string {
  const quota = rows.find(row => row.provider === engine);
  if (!quota?.windows?.length) return "No subscription quota reported for this license.";
  return (quota.stale ? "Last known quota · " : "Quota · ") + quota.windows.map((w: any) =>
    `${w.label} ${w.usedPercent}% used${w.resetsAt ? " · resets " + w.resetsAt : ""}`).join("\n");
}

export async function diagnostics(ctx: CommandContext, name: string): Promise<string> {
  const { channelId, slug, sessionKey, meta } = ctx;
  const { engine, model, effort } = await sessionSelection(slug, sessionKey, meta);
  const context = readSessionContext(channelId, sessionKey);
  const summary = context ? `Last input · ${context.input} tokens${context.window ? " / " + context.window : ""}` : "No recent input token count.";
  if (name === "usage") {
    const budget = channelBudgetStatus(channelId, meta);
    const quota = await readSubscriptionUsage().then(x => quotaText(x.subscriptions, engine), () => "Quota check unavailable.");
    return [summary, `Channel this month · $${budget.spentUSD.toFixed(2)}${budget.limitUSD == null ? "" : " / $" + budget.limitUSD} · resets ${budget.resetsAt.slice(0,10)}`, quota].join("\n");
  }
  const last = recent.get(key(slug, sessionKey));
  const sample = last?.generation === sessionGeneration(slug, sessionKey) ? last : undefined;
  const clean = meta.cleanMode || await getThreadClean(slug, sessionKey);
  const skills = clean ? "Optional skills disabled in Clean mode." : sample
    ? `Last run · shared skills (${sample.skills.length}) · ${names(sample.skills)}${sample.skipped ? " · skipped grants " + sample.skipped : ""}`
    : "No recent skill inventory. Send a normal message first.";
  if (name === "skills") return skills;
  const connections = async () => {
    if (clean) return "Connections disabled in Clean mode.";
    const line = await conversationConnectionsLine(meta, engine, { slug, threadKey: sessionKey });
    return [sample ? "Last run · shared MCP selections · " + names(sample.connections) : "No recent MCP inventory.",
      line || "No reported compatibility warnings. Server sign-in and reachability are unverified."].join("\n");
  };
  if (name === "mcp") return connections();
  const cwd = effectiveWorkDir(slug, meta);
  const files = clean ? [] : await fileSizes(cwd);
  const memory = async () => {
    if (clean || !memoryEnabled(meta)) return "Channel memory is disabled for this session.";
    const data = await readMemorySnapshot(cwd, meta);
    return data ? `Channel memory · ${data.facts} facts · ${data.topics.length} topic files. Ask to search, remember or forget a specific item.` : "Channel memory unavailable.";
  };
  const instructions = files.length ? "Instruction sources (sizes overlap) · " + files.join(", ") : "No local instruction files reported.";
  if (name === "memory") return [await memory(), instructions].join("\n");
  const parts = [`Runtime · ${engine} ${model} ${effort}`.trim(), summary, instructions];
  if (sample?.clean) parts.push("The last request ran without optional connections and skills.");
  if (sample) parts.push(`Last prompt · request including replay ${sample.request} B · gateway additions ${sample.gateway} B (including memory catalog ${sample.memory} B). Excludes native history and tool schemas.`);
  if (context?.percent && context.percent >= 75) parts.push("Context is filling up. Use /compact where supported or /clear to start fresh.");
  if (files.some(x => x.includes("(large)"))) parts.push("Run /doctor prompt-audit to review large instruction sources.");
  parts.push(skills);
  if (name === "doctor") parts.push(await memory(), await connections(), "Use /doctor instructions or /doctor fix for a proposed diff. No changes are applied.");
  if (!clean && sample?.skills.length) {
    const profile = (resolveSkillProfile as (names: string[]) => { contextTokens: number; warnings: string[]; active: { slug: string; tokens: number }[] })(sample.skills);
    const largest = profile.active.sort((a,b) => b.tokens - a.tokens).slice(0, 5);
    parts.push(`Shared skill descriptions · about ${profile.contextTokens} tokens. Personal grants omitted.`);
    if (largest.length) parts.push("Largest descriptions · " + largest.map(x => x.slug + " (" + x.tokens + ")").join(", "));
    parts.push(...profile.warnings.slice(0, 6));
  }
  if (name === "doctor skills") parts.push("Review overlapping triggers and move rarely used guides to on-demand grants.");
  return parts.join("\n");
}
