// Which person a `channel_ssh` `user` argument names (src/mcp/tools/ssh-access.js).
//
// The tool's own listing shows people by display name, so an agent asked to "revoke Apps' access"
// passes `user: "Apps"`. Until 2026-12 any token of id-like characters was taken AS the account id:
// "Apps" was on no list, the tool answered "Apps has no SSH access here", and the person shown as
// Apps kept the access a manager believed was removed. The rule now:
//
//   • omitted → the verified requester; a chat mention → its account id (as before);
//   • a value that is the requester's id, the id of someone holding access here, or the id of a
//     known account (the gateway's user records) → that id (as before);
//   • anything else is never treated as an id. Where the caller allows names (revoke), it is
//     matched against the display names of the people holding access in THIS conversation —
//     case-insensitive, a leading @ ignored — and exactly one match is that person; several or
//     none are answered in words. Grant never resolves a name: it must name its person exactly.
//
// Account ids differ in shape per chat system; nothing here guesses a shape or names a chat system.
import { parseUserRef } from "./ssh-access.js";

export interface SshPerson { id: string; name: string }

export type SshUserTarget =
  | { kind: "person"; id: string; byName: boolean }
  | { kind: "ambiguous"; input: string; matches: SshPerson[] }
  | { kind: "unknown"; input: string; holders: SshPerson[] }
  | { kind: "empty" };

export interface SshUserLookup {
  /** The verified requester ("" when none). */
  requester: string;
  /** Who holds SSH access in this conversation (its `sshUsers`). */
  holders: string[];
  /** The gateway's user record for an id, or null. */
  lookup: (id: string) => Promise<{ name?: unknown } | null | undefined>;
  /** Whether a display name may be resolved against the holders (revoke: yes; grant: no). */
  byName: boolean;
}

const MENTION = /^<@[^|>\s]+(?:\|[^>]*)?>$/;

/** A display name as compared: trimmed, leading @ dropped, case folded. */
export function sshNameKey(value: unknown): string {
  return String(value ?? "").trim().replace(/^@+/, "").trim().toLocaleLowerCase();
}

/** An input echoed back in an answer: one line, no markup, bounded. */
export function sshEchoInput(value: unknown): string {
  return String(value ?? "").replace(/[`*_~<>|\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
}

/** How the tool names a person: `@Name (`id`)`, or the id alone when no record names them. */
export function sshPersonLabel({ id, name }: SshPerson): string {
  return name ? `@${name} (\`${id}\`)` : `\`${id}\``;
}

export async function sshPeople(ids: string[], lookup: SshUserLookup["lookup"]): Promise<SshPerson[]> {
  return Promise.all(ids.map(async (id) => ({ id, name: String((await lookup(id))?.name ?? "").trim() })));
}

export async function resolveSshUser(input: unknown, { requester, holders, lookup, byName }: SshUserLookup): Promise<SshUserTarget> {
  if (input === undefined) return requester ? { kind: "person", id: requester, byName: false } : { kind: "empty" };
  const raw = String(input ?? "").trim();
  if (!raw) return { kind: "empty" };
  if (MENTION.test(raw)) {
    const id = parseUserRef(raw);
    return id ? { kind: "person", id, byName: false } : { kind: "empty" };
  }
  const id = parseUserRef(raw);
  if (id && (id === requester || holders.includes(id) || (await lookup(id)))) return { kind: "person", id, byName: false };
  if (!byName) return { kind: "unknown", input: raw, holders: [] };
  const people = await sshPeople(holders, lookup);
  const key = sshNameKey(raw);
  const matches = key ? people.filter((person) => person.name && sshNameKey(person.name) === key) : [];
  if (matches.length === 1) return { kind: "person", id: matches[0].id, byName: true };
  if (matches.length > 1) return { kind: "ambiguous", input: raw, matches };
  return { kind: "unknown", input: raw, holders: people };
}
