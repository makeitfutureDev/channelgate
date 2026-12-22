// A setup plan and its result, in words: what the operator's command prints and what the agent's
// approval card and answer say (./gateway-setup.ts makes the plan). Types only are imported, so
// the command words a running gateway's reply without loading the gateway.
//
// No function here is given a secret's value, so none can print one: a secret's line says set,
// replaced or removed.
import type { GatewaySettingApplies } from "../config/gateway-settings.ts";
import type { LicenseLine, PersonLine, SettingLine, SettingValueRow, SetupApplied, SetupPlan } from "./gateway-setup.ts";

const APPLIES: Readonly<Record<GatewaySettingApplies, string>> = Object.freeze({
  live: "at once",
  "next-turn": "from the next message",
  reconnect: "when the chat connection reconnects",
  container: "when a conversation's container is next created",
  restart: "after the gateway restarts",
});
export const appliesWords = (applies: GatewaySettingApplies): string => APPLIES[applies] || "at once";

type Tense = "plan" | "done";
const SECRET_PLAN = { set: "would be set", replaced: "would be replaced", removed: "would be removed", changed: "would change", same: "stays as it is" } as const;
const SECRET_DONE = { set: "set", replaced: "replaced", removed: "removed", changed: "changed", same: "unchanged" } as const;

/** One setting's line: `runConcurrency: 2 → 4 (applies at once)`. */
export function settingLine(line: SettingLine, tense: Tense = "plan"): string {
  if (line.change === "same") return `${line.key}: already ${line.secret ? "as written" : line.to}`;
  if (line.secret) return `${line.key}: ${(tense === "plan" ? SECRET_PLAN : SECRET_DONE)[line.change]} (secret; applies ${appliesWords(line.applies)})`;
  return `${line.key}: ${line.from} → ${line.to} (${line.follows ? "changed along with the settings named; " : ""}applies ${appliesWords(line.applies)})`;
}

const personWords = (person: PersonLine): string => `${person.id}${person.name ? ` (${person.name})` : ""}`;
const licenseWords = (license: LicenseLine, tense: Tense): string => {
  const verb = tense === "plan" ? (license.change === "create" ? "would be added" : "would be updated") : (license.change === "create" ? "added" : "updated");
  return `"${license.label}" (${license.kind}): ${verb}${license.default ? (tense === "plan" ? ", and made the gateway's default" : ", and is the gateway's default") : ""}`;
};

/** Whether a plan would change anything at all. */
export function planChangesAnything(plan: SetupPlan): boolean {
  return plan.settings.some((line) => line.change !== "same") || plan.admins.some((line) => line.change !== "same")
    || plan.users.some((line) => line.change !== "same") || plan.engineLicenses.length > 0;
}

function sections(plan: Pick<SetupPlan, "settings" | "admins" | "users" | "engineLicenses">, tense: Tense, notes: Readonly<Record<string, { verified?: boolean; note?: string }>> = {}): string[] {
  const out: string[] = [];
  const moved = plan.settings.filter((line) => line.change !== "same");
  const same = plan.settings.filter((line) => line.change === "same");
  if (plan.settings.length) {
    out.push(tense === "plan"
      ? `Settings: ${moved.length} would change${same.length ? `, ${same.length} already as written` : ""}.`
      : `Settings: ${moved.length} changed${same.length ? `, ${same.length} already as written` : ""}.`);
    for (const line of moved) out.push(`  ${settingLine(line, tense)}`);
    for (const line of same) out.push(`  ${settingLine(line, tense)}`);
  }
  const people = (rows: PersonLine[], title: string, role: string): void => {
    if (!rows.length) return;
    out.push(`${title}:`);
    for (const row of rows) {
      out.push(`  ${personWords(row)}: ${row.change === "same" ? `already ${role}` : tense === "plan" ? `would become ${role}` : `is now ${role}`}`);
    }
  };
  people(plan.admins, "Organization admins", "an organization admin");
  people(plan.users, "Approved users", "an approved user");
  if (plan.engineLicenses.length) {
    out.push("Engine licenses:");
    for (const license of plan.engineLicenses) {
      out.push(`  ${licenseWords(license, tense)}`);
      const extra = license.id ? notes[license.id] : undefined;
      if (extra?.verified) out.push("    Verified against its server.");
      if (extra?.note) out.push(`    ${extra.note}`);
    }
  }
  return out;
}

/** A plan, line by line. */
export function planLines(plan: SetupPlan): string[] {
  if (!plan.settings.length && !plan.admins.length && !plan.users.length && !plan.engineLicenses.length) return ["The document names nothing to change."];
  const out = sections(plan, "plan");
  if (!planChangesAnything(plan)) out.push("Nothing would change: everything is already as written.");
  else if (plan.restartNeeded.length) out.push(`Needs a gateway restart to take effect: ${plan.restartNeeded.join(", ")}.`);
  return out;
}

/** An applied document, line by line. `running: false` is a gateway that was not running. */
export function appliedLines(applied: SetupApplied, { running = true, missing = [] as readonly string[] } = {}): string[] {
  const notes = Object.fromEntries(applied.engineLicenses.map((line) => [line.id, { verified: line.verified, note: line.note }]));
  const out = sections(applied, "done", notes);
  for (const note of applied.notes) out.push(note);
  if (!running) out.push("The gateway is not running: everything is stored and takes effect when it starts.");
  else if (applied.restartNeeded.length) out.push(`Restart the gateway for these to take effect: ${applied.restartNeeded.join(", ")}.`);
  if (missing.length) {
    out.push("Still missing before people can use this gateway:");
    for (const line of missing) out.push(`  ${line}`);
  }
  return out;
}

/** The current settings as a list: a secret says only whether one is stored. */
export function valueLines(rows: readonly SettingValueRow[]): string[] {
  return rows.map((row) => {
    if (row.secret) return `${row.key}: ${row.configured ? "(secret, set)" : "(secret, not set)"}`;
    const text = JSON.stringify(row.value);
    const value = text === undefined ? "(not set)" : text.length > 200 ? `${text.slice(0, 200)}…` : text;
    return `${row.key}: ${value}${row.stored ? "" : " (default)"}`;
  });
}
