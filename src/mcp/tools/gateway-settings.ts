// The gateway's own settings for the agent: `gateway_settings`.
//
//   list    the gateway-wide settings with their current values, when a change applies, and
//           which of them an agent may change (an organization admin's question);
//   change  several settings in ONE call — `settings` is a map of key → value — behind ONE
//           approval card that lists every change and that an organization admin clicks.
//
// Why a card on every change: a gateway setting moves every conversation at once, and the request
// reaches this tool as text a model wrote — text it may have taken from a web page or a file. The
// admin's click on a card that says exactly what will change is the human decision; the saved
// call is applied by the daemon on that click (../gateway-server.js buildControlPlane), so the
// change runs in the gateway process with its effects, as a save on the admin dashboard does.
//
// What it does not change (../../gateway/gateway-setup.ts toolDoorRefusal): any secret — a secret
// is never typed into a conversation — the settings whose change needs a sign-in verified just
// now, and the switches that widen what a conversation's container reaches. Those stay with the
// admin dashboard and with `npm run settings` on the gateway machine. People and engine licenses
// are not changed here either.
//
// Nothing this tool answers carries a secret's value: a secret is listed as set or not set.
import { z } from "zod";
import {
  TOOL_DOOR_ELSEWHERE, applySetup, planSetup, readSetupDocument, setupValues, toolDoorRefusal,
  type SettingValueRow, type SetupDocument, type SetupPlan, type SetupRefusal,
} from "../../gateway/gateway-setup.ts";
import { appliedLines, appliesWords, planChangesAnything, settingLine } from "../../gateway/gateway-setup-words.ts";
import { isDelegatedOrigin, originFacts, reachesSettings } from "../../gateway/origins.ts";
import { actionTool } from "../tool-actions.ts";

type ToolResult = { content: { type: string; text?: string }[]; isError?: boolean };
type ServerLike = Parameters<typeof actionTool>[0];
interface Ctx {
  text: (body: string) => ToolResult;
  requireAdmin: () => Promise<boolean>;
  createdBy?: string;
  origin?: string;
  approvedBy?: string;
}

export const GATEWAY_SETTINGS_SOURCE = "agent-tool";
/** One call's batch: more than this is a setup document for the terminal, not a chat request. */
export const GATEWAY_SETTINGS_BATCH_LIMIT = 40;
/**
 * The longest card text a batch may have. An approval card shows about 2,800 characters and then
 * says how much it hid (../../gateway/approval-card.ts): a change the approving admin cannot read
 * must not be on a card, so a longer batch is refused before one is posted.
 */
export const GATEWAY_SETTINGS_CARD_LIMIT = 2600;
const SHOWN_VALUE = 160;

/**
 * The turns that may ask for a change: a person's own message on a chat system, in a turn they
 * are watching. A request relayed through an intermediary (a voice task, a request sent from a
 * direct message), the run API and every automatic turn are refused: nobody who typed the request
 * is looking at the thread the card would be posted in.
 */
export const gatewaySettingsOrigin = (origin: unknown): boolean => reachesSettings(origin) && !isDelegatedOrigin(origin) && Boolean(originFacts(origin)?.foregroundOf);
export const GATEWAY_SETTINGS_ORIGIN_REFUSAL = "Gateway settings can be changed only from a message a person wrote in this conversation, in a turn they are watching: not from scheduled or background work, a relayed or spoken request, or the run API.";

/** The `settings` argument as a setup document, or the sentence that says why it is not one. */
export function batchDocument(settings: unknown): { ok: true; setup: SetupDocument; keys: string[] } | SetupRefusal {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    return { ok: false, error: "`settings` is an object of setting keys and their new values, for example { \"maxConcurrentRuns\": 6, \"showMessageCost\": false }." };
  }
  const keys = Object.keys(settings);
  if (!keys.length) return { ok: false, error: "`settings` names no setting to change." };
  if (keys.length > GATEWAY_SETTINGS_BATCH_LIMIT) {
    return { ok: false, error: `One call changes at most ${GATEWAY_SETTINGS_BATCH_LIMIT} settings. For more, an operator applies a setup document with \`npm run settings\` on the gateway machine.` };
  }
  const read = readSetupDocument({ settings });
  return read.ok ? { ok: true, setup: read.setup, keys } : read;
}

/** A batch planned through the tool's own door: the plan, or the refusal in words. */
export async function planBatch(settings: unknown): Promise<SetupPlan | SetupRefusal> {
  const document = batchDocument(settings);
  if (!document.ok) return document;
  return planSetup(document.setup, { door: "tool" });
}

/**
 * What the control-plane gate asks before it posts a card (../gateway-server.js): "" when the
 * batch can be applied and would change something, else why no card is posted.
 */
export async function gatewaySettingsProblem(settings: unknown): Promise<string> {
  const plan = await planBatch(settings);
  if (!plan.ok) return plan.error;
  if (!planChangesAnything(plan)) return "Every setting named is already as requested.";
  const length = shownLength(cardText(plan));
  if (length > GATEWAY_SETTINGS_CARD_LIMIT) {
    return `These changes are too long to show whole on one approval card (${length} characters as a chat system writes them, at most ${GATEWAY_SETTINGS_CARD_LIMIT}), and an admin must be able to read `
      + "every change they approve. Ask for fewer settings in one call; a single long value is changed in the admin dashboard, or with `npm run settings` on the gateway machine.";
  }
  return "";
}

/**
 * A card text's length as the longest chat system writes it: a chat system that escapes `&`, `<`
 * and `>` writes each as up to five characters, and what it then cuts is the end of the card.
 */
const shownLength = (text: string): number => text.length + 4 * (text.match(/[&<>]/g)?.length ?? 0);

/**
 * Every setting the call names, one per line, each new value whole. A setting that already has
 * the value asked for is on the card too: the approved call stores every value it names when the
 * card is clicked, whatever the setting holds by then.
 */
function cardText(plan: SetupPlan): string {
  const moved = plan.settings.filter((line) => line.change !== "same");
  const kept = plan.settings.filter((line) => line.change === "same");
  const lines = [`Change ${moved.length} gateway setting${moved.length === 1 ? "" : "s"} for EVERY conversation of this gateway:`];
  for (const line of moved) lines.push(`• ${settingLine(line)}`);
  if (kept.length) lines.push("Kept as it is now, and set to this value if it has changed by the time this is approved:", ...kept.map((line) => `• ${line.key}: ${line.to}`));
  if (plan.restartNeeded.length) lines.push(`Takes effect only after a gateway restart: ${plan.restartNeeded.join(", ")}.`);
  return lines.join("\n");
}

/** The approval card's text: every change of the batch, one per line. */
export async function gatewaySettingsCard(settings: unknown): Promise<string> {
  const plan = await planBatch(settings);
  // The precheck refused such a batch already; this is the card for one that got past it.
  return plan.ok ? cardText(plan) : `Change gateway settings (${plan.error})`;
}

/** Under a listing that shows a setting this tool does not change: what the person is told. */
export const CLOSED_GUIDANCE = `A setting marked "not changed by an agent" is a secret or a setting kept to the admin dashboard and the gateway machine. Asked to change one, tell the person plainly that you cannot change it, even when they are an organization admin and even when it already has the value they asked for, and name both ways it is changed: the admin dashboard, or \`npm run settings\` on the gateway machine.`;

function listLine(row: SettingValueRow): string {
  const closed = row.agent ? " — not changed by an agent" : "";
  if (row.secret) return `• \`${row.key}\`: ${row.configured ? "set" : "not set"} (secret)${closed}`;
  const text = JSON.stringify(row.value);
  const value = text === undefined ? "not set" : text.length > SHOWN_VALUE ? `${text.slice(0, SHOWN_VALUE)}…` : text;
  return `• \`${row.key}\`: ${value}${row.stored ? "" : " (default)"} — ${row.expects}; applies ${appliesWords(row.applies)}${closed}`;
}

export function register(server: ServerLike, ctx: Ctx): void {
  const { text, requireAdmin } = ctx;

  async function list({ section, query }: { section?: string; query?: string }): Promise<ToolResult> {
    if (!(await requireAdmin())) return text("🚫 Only organization admins can read the gateway's settings.");
    const rows = setupValues();
    if (!Array.isArray(rows)) return text(rows.error);
    const wantedSection = String(section || "").trim().toLowerCase();
    const needle = String(query || "").trim().toLowerCase();
    const sections = [...new Set(rows.map((row) => row.section))].sort();
    const shown = rows.filter((row) => (!wantedSection || row.section.toLowerCase() === wantedSection) && (!needle || row.key.toLowerCase().includes(needle)));
    if (!shown.length) {
      return text(`No gateway setting matches${needle ? ` "${needle}"` : ""}${wantedSection ? ` in the section "${wantedSection}"` : ""}. The sections are: ${sections.join(", ")}. \`query\` finds text inside a setting's key (\`concurrent\`, \`container\`): try one word of the key, or list a section.`);
    }
    const out: string[] = [];
    let current = "";
    for (const row of [...shown].sort((a, b) => a.section.localeCompare(b.section) || a.key.localeCompare(b.key))) {
      if (row.section !== current) { current = row.section; out.push(`*${current}*`); }
      out.push(listLine(row));
    }
    out.push("", "Change several at once with action `change` and `settings`: { key: value, … } — one approval card covers the whole batch.");
    // An agent that reads the mark never calls `change` with such a key, so it never meets the
    // refusal's own sentence: what to tell the person is said here.
    if (shown.some((row) => row.agent)) out.push(CLOSED_GUIDANCE);
    return text(out.join("\n"));
  }

  // Reached only through an admin's approved card (the gate saves the call and the daemon applies
  // it on the click), or directly by a test. Everything the gate checked is checked again here:
  // the saved call is applied later, and the stored settings may have moved in between.
  async function change({ settings }: { settings?: unknown }): Promise<ToolResult> {
    if (!(await requireAdmin())) return text("🚫 Only organization admins can change the gateway's settings. Nothing was changed.");
    const approved = ctx.origin === "approval";
    if (!approved && !gatewaySettingsOrigin(ctx.origin)) {
      return text(`🚫 ${GATEWAY_SETTINGS_ORIGIN_REFUSAL} Nothing was changed.`);
    }
    const document = batchDocument(settings);
    if (!document.ok) return { ...text(`${document.error} Nothing was changed.`), isError: true };
    const actor = approved && ctx.approvedBy ? ctx.approvedBy : String(ctx.createdBy || "");
    const applied = await applySetup(document.setup, {
      door: "tool", actor: `admin:${actor}`, source: GATEWAY_SETTINGS_SOURCE, connectSlack: false,
      requestedBy: String(ctx.createdBy || ""),
    });
    if (!applied.ok) return { ...text(`${applied.error} Nothing was changed.`), isError: true };
    if (!applied.changed.length) return text("Nothing changed: every setting named is already as requested.");
    return text(["✅ Gateway settings changed.", ...appliedLines(applied)].join("\n"));
  }

  actionTool(server, ctx, {
    name: "gateway_settings",
    header: "This ChannelGate gateway's own settings: the gateway-wide ones of the admin dashboard's Settings pages (not this conversation's settings: those are `list_settings` / `change_setting`). Organization admins only.",
    actions: {
      list: {
        audience: "admin",
        fields: {
          section: z.string().optional().describe("list: only this section (the answer names the sections)."),
          query: z.string().optional().describe("list: only keys that contain this text."),
        },
        line: "The gateway-wide settings with their current values, what a value looks like and when a change applies. A secret shows only whether it is set. Narrow it with `section` or `query`.",
        handler: list as never,
      },
      change: {
        audience: "admin",
        fields: {
          settings: z.record(z.string(), z.any()).describe("change: every setting to change in this one call, as { key: new value }. Keys and value shapes are those `list` shows."),
        },
        line: "Change one or MANY gateway settings in one call: `settings` is { key: value, … }. The whole batch is checked first (one wrong key or value refuses all of it), then ONE approval card lists every change for an organization admin; the gateway applies it on the click. Put everything the person asked for in the same call. Secrets and a few security switches are not changed here.",
        handler: change as never,
      },
    },
  });
}

/** Why a key is closed to this tool, for the gate's own refusal ("" when it is open). */
export const gatewaySettingClosed = (key: string): string => toolDoorRefusal(key);
