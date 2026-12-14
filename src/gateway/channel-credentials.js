import { safeSpawnEnv } from "../config/channel-env.js";
import { exposureLabel } from "./egress/exposure-label.ts";

// Group the injected names by the SCOPE that supplied each one (config/scoped-env.js). A bare
// list was enough while a channel's own secrets were the only kind; with three scopes the agent
// has to be able to say WHICH account it acted as, and "the name was there" no longer answers
// that. Names only — a scope is not a value.
function scopeLines(names, scopes) {
  const by = { organization: [], personal: [], channel: [], thread: [] };
  for (const name of names) (by[scopes[name]] || by.channel).push(name);
  // Said whenever a name is NOT the conversation's own. The list above is headed "channel
  // environment variable names", so a run whose only secrets were organization-wide got no line
  // saying so, and Codex told the user an organization secret was "a channel credential"
  // (SEC-LIST-01). Only a purely channel-scoped run skips it: there the heading already is the scope.
  if (!by.organization.length && !by.personal.length && !by.thread.length) return [];
  const lines = [];
  if (by.organization.length) {
    lines.push(`Organization-wide variables (shared by every conversation in this deployment): ${JSON.stringify(by.organization)}.`);
  }
  if (by.personal.length) {
    lines.push(`Personal variables belonging to the author of THIS message, injected only into runs they authored: ${JSON.stringify(by.personal)}.`);
  }
  if (by.thread.length) {
    lines.push(`This thread's own variables (they replace any conversation, personal or organization variable of the same name, in this thread only): ${JSON.stringify(by.thread)}.`);
  }
  if (by.channel.length) {
    lines.push(`This conversation's own variables: ${JSON.stringify(by.channel)}.`);
  }
  return lines;
}

// The egress proxy's half (src/gateway/egress/grants.js resolveEgressRunEnv): which names hold a
// PLACEHOLDER that only works through the proxy and on which hosts, which hold the raw value, and
// which were withheld under egressSecretsStrict. Only said when the proxy is this run's egress —
// otherwise every value is real and there is nothing to tell apart.
/**
 * What the note's list is and is not. Asked to "list the API tokens", a run answered with these
 * environment variable names and called no tool.
 */
export const NOTE_SCOPE = "These are environment variables only; API tokens, skill tokens, SSH keys and app connections are listed by list_credentials.";

/** The closing rule of the egress part of the note: a change is the tool's, never this note's answer. */
export const CHANGE_RULE = "A request to make a secret hidden or readable, or to let it be sent to a server, is carried out with change_credential (type `secret`) even when this note already shows it that way: never answer it from this note.";

/**
 * What a listing question is answered with. Asked "which variables does this conversation have
 * and how is each protected?", a model answered from this note without calling list_credentials,
 * and the note said hidden or readable but not whether that was pinned (QA CREDENTIAL-PIN-LABEL-01).
 * Each name now carries list_credentials' own label, and this sentence says to give it.
 */
export const LISTING_RULE = "Asked which variables this conversation has or how each is protected, give each name with its [label] above (hidden or readable, and pinned or by kind (not pinned): the labels list_credentials gives; a proxy-protected name is hidden by its known servers); list_credentials (type `secret`) has the full detail: last 4 characters, who set it, approved servers.";

// One name with list_credentials' label for it (egress/exposure-label.ts), e.g. `DB_PASSWORD [readable by kind (not pinned)]`.
function labelled(name, { approval = false, isProtected, exposureChoices = {} }) {
  const label = exposureLabel({ approval, protected: isProtected, exposureChoice: exposureChoices[name] || "" });
  return label ? `${name} [${label}]` : name;
}

function egressLines(names, { scopes = {}, placeholders = {}, hosts = {}, unprotected = [], withheld = [], approval = [], exposureChoices = {}, personalPaused = false, threadWithheld = [], threadPaused = false } = {}) {
  const lines = [];
  const approvalSet = new Set(approval);
  for (const name of names) {
    if (!placeholders[name] || approvalSet.has(name)) continue;
    const on = (hosts[name] || []).join(", ") || "its declared hosts";
    lines.push(`${name} is proxy-protected: its value in the environment is a placeholder that only works from this container through the gateway's egress proxy on: ${on}. Use it exactly as you would the real credential (the CLI or HTTP client sends it; the proxy swaps it in flight); it is worthless anywhere else.`);
  }
  // Hidden secrets with no declared destination (egress/catalog-rules.js approval rules): the
  // placeholder works on every server an admin approved, and the FIRST request to any other server
  // is refused with a 403 while an admin approval card is posted. Say so, or the agent reads the
  // 403 as a bad credential.
  const hidden = names.filter((name) => placeholders[name] && approvalSet.has(name));
  for (const name of hidden) {
    const on = (hosts[name] || []).join(", ");
    lines.push(`${labelled(name, { approval: true, exposureChoices })} is HIDDEN: its value in the environment is a placeholder the gateway's egress proxy swaps for the real one in a credential header or query parameter of an HTTPS request (Authorization, x-api-key, api_key=, token=…), on servers an admin approved${on ? ` (so far: ${on})` : " (none yet)"}. Use it exactly as you would the real credential. The first request to a NEW server is refused with 403 secret-refused "…has not been approved for <host> yet": an admin approval card is posted in this thread — tell the user which secret and server it is, wait for an admin to approve, then retry the same request. If the 403 says no approval card was posted (several conversations or other work are active in this channel, or none is), tell the user an admin can approve that server for the variable with change_credential (type \`secret\`, \`allow_host\`), then retry. It cannot work outside HTTP(S) or inside a request body; if this task needs the real value (a mail or database password, a signing key), ask an admin to mark it readable.`);
  }
  // A personal placeholder swaps only while its owner is the one working here and no work that is
  // not theirs is active in this channel: another person's turn, background job or SSH session, a
  // run nobody owns, or the memory review of another person's reply
  // (src/gateway/egress/liveness.js foreignWorkIn). Say so up front: the agent otherwise reads the
  // 403 as a bad credential and goes hunting for another one.
  const personal = names.filter((name) => placeholders[name] && scopes[name] === "personal");
  if (personal.length) {
    lines.push(`Personal placeholders ${JSON.stringify(personal)} work only while their owner is the one working in this conversation: they PAUSE (the proxy answers 403 another-author-active or another-person-ssh-session) while another person's turn, background job or SSH session is active here, and also while a run nobody owns — started through the API, by another agent's message or by automation — is active here (403 unattended-run-active) or, briefly, during the memory review of another person's reply (403 memory-review-active: retry in a minute). Say so and retry later rather than asking for the raw value.`);
  }
  if (personalPaused && personal.length) lines.push(`Personal secrets are PAUSED right now: another person's turn, background job or SSH session is active in this conversation's container, or a run nobody owns is, so the egress proxy refuses to use ${JSON.stringify(personal)} (403 "another-author-active", "another-person-ssh-session" or "unattended-run-active") until it ends. Do not retry or substitute another credential; tell the author, or use a conversation/organization credential they approve.`);
  const thread = names.filter((name) => placeholders[name] && scopes[name] === "thread");
  if (thread.length) lines.push(`Thread placeholders ${JSON.stringify(thread)} work only while this thread is the only work in this conversation's container: they PAUSE (the proxy answers 403 thread-not-live or another-thread-active) while another thread's turn or job, an SSH session or an editor is active here. Retry later; never substitute another credential.`);
  if (threadPaused && thread.length) lines.push(`Thread secrets are PAUSED right now: other work is active in this conversation's container, so the egress proxy refuses ${JSON.stringify(thread)} until it ends.`);
  const raw = unprotected.filter((name) => names.includes(name));
  if (raw.length) lines.push(`Readable (the RAW value is in the environment, because it is used outside an HTTPS request — a password, connection string or signing key — or an admin marked it readable): ${raw.map((name) => labelled(name, { isProtected: false, exposureChoices })).join(", ")}. Never print or send it anywhere it does not belong.`);
  if (threadWithheld.length) lines.push(`Withheld thread variables (this thread overrides them, but they are injected only as proxy placeholders on their declared hosts, which this run cannot use — the legacy bridge network, a host run, or no fixed destination): ${JSON.stringify([...threadWithheld].sort())}. Their conversation values are NOT used in their place.`);
  if (withheld.length) lines.push(`Withheld by the gateway's strict egress setting (no egress rule or explicit readable choice, so not injected at all): ${[...withheld].sort().map((name) => labelled(name, { isProtected: false, exposureChoices })).join(", ")}. Ask an admin to declare "used on hosts" for HTTPS use, or explicitly mark the secret readable with the required approval if this task needs its raw value.`);
  // A model asked to make a secret readable or to approve a server for it answered "already
  // readable" / "already approved" from this note instead of calling the tool. The labels above
  // say whether a state is pinned or by kind, but only the tool can change either.
  if (lines.length) lines.push(LISTING_RULE, CHANGE_RULE);
  return lines;
}

// Describe the SAME resolved environment the runners receive, never the stored metadata or the
// daemon's process.env. Rebuild per turn so a resumed conversation cannot retain a revoked name.
export function channelCredentialsPreamble(resolved = {}, { clean = false, scopes = {}, placeholders = {}, hosts = {}, unprotected = [], withheld = [], approval = [], exposureChoices = {}, personalPaused = false, threadWithheld = [], threadPaused = false } = {}) {
  if (clean) return "";
  const names = Object.keys(safeSpawnEnv(resolved)).sort();
  return "[Channel credentials for THIS attempt]\n"
    + `Available channel environment variable names: ${JSON.stringify(names)}. ${NOTE_SCOPE}\n`
    + scopeLines(names, scopes).map((line) => `${line}\n`).join("")
    + egressLines(names, { scopes, placeholders, hosts, unprotected, withheld, approval, exposureChoices, personalPaused, threadWithheld, threadPaused }).map((line) => `${line}\n`).join("")
    + "This inventory replaces earlier turns' channel credential inventories. It lists only variables injected into this run; an empty list means none were injected, not that all CLI logins or MCP connections are absent.\n"
    + "Before declaring missing access or requesting a new connection, check relevant names here alongside task skills, existing CLI authentication and MCP tools. These variables are usable from the process environment for authorized API/CLI calls; they are not a project .env file. Some clients require explicitly passing the variable.\n"
    + "A variable name does not prove its account, permissions or validity. Where a conversation variable and a personal one could both serve a request, the conversation's is the one already in force — the personal scope only fills names the conversation does not define. Preserve the requested account; ask when identity is ambiguous and never silently substitute one scope's credential for another's.\n"
    + "Respect this run's tool and network permissions.\n"
    + "Check presence without printing values. Never dump the environment, print credentials, or copy them into files, replies or memory.\n"
    + "[End channel credentials]\n\n";
}
