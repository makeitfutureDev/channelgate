// The workspace half of a Composio SDK identity, for whichever surface the subject belongs to: the
// Slack team for Slack users and channels, the Entra tenant for Microsoft Teams ones, the Chat
// app's Google Cloud project for Google Chat ones. Every caller that names a Composio identity (a
// run, the inventory, Activity connections) asks here, so a person is the same Composio user
// everywhere.
import { googleChatProjectId, resolveTeamsConfig } from "../config/settings.js";
import { getUser } from "../config/store.js";
import { composioSubjectPlatform } from "../ee/composio-sessions.js";
import { capabilitiesFor } from "../platforms/registry.js";

const GOOGLE_CHAT_USER = /^users\/[A-Za-z0-9_-]{1,128}$/;

// Each kind of workspace a chat system declares (its `composioWorkspace` capability): where the
// value comes from, and what to tell a person when it is unknown.
const WORKSPACES = Object.freeze({
  "slack-team": Object.freeze({
    // Supplied by the run (the conversation's own team), with the deployment's default behind it.
    fromRun: true,
    resolve: ({ slackTeamId }) => String(slackTeamId || process.env.CG_SLACK_TEAM_ID || "").trim(),
    missing: "The Slack workspace identity required for Composio SDK connections is not available.",
  }),
  "entra-tenant": Object.freeze({
    resolve: () => resolveTeamsConfig().tenantId,
    missing: "The Microsoft Teams tenant ID required for Composio SDK connections is not configured (Settings → Microsoft Teams).",
  }),
  "gcp-project": Object.freeze({
    resolve: () => googleChatProjectId(),
    missing: "The Google Cloud project ID required for Composio SDK connections is not available: save a Google Chat service-account key that contains its project_id (Settings → Google Chat).",
  }),
});
const NO_IDENTITY = "The Composio identity for this conversation is not available.";

// The capabilities of the chat system an identity subject belongs to.
const subjectCapabilities = ({ kind = "", id = "" } = {}) => capabilitiesFor(composioSubjectPlatform({ kind, id }));
const workspaceOf = (subject) => WORKSPACES[subjectCapabilities(subject).composioWorkspace] || null;

// The kind of workspace (`slack-team`, `entra-tenant`, `gcp-project`) the subject's chat system
// names Composio identities in, or "" when it names none.
export function composioWorkspaceKind({ kind = "", id = "" } = {}) {
  return workspaceOf({ kind, id }) ? String(subjectCapabilities({ kind, id }).composioWorkspace) : "";
}

// Is that workspace one only a run can supply (a conversation's own Slack team), rather than one
// the gateway's settings hold for every conversation of its chat system?
export function composioWorkspaceFromRun({ kind = "", id = "" } = {}) {
  return workspaceOf({ kind, id })?.fromRun === true;
}

export function composioWorkspaceId({ kind = "", id = "", slackTeamId = "" } = {}) {
  const workspace = workspaceOf({ kind, id });
  return workspace ? workspace.resolve({ slackTeamId }) : "";
}

// What to tell a person when that workspace is unknown.
export function composioWorkspaceMissing({ kind = "", id = "" } = {}) {
  return workspaceOf({ kind, id })?.missing || NO_IDENTITY;
}

export const GOOGLE_CHAT_AUTHOR_UNRECORDED = "The Google Chat account ID of this person is not recorded yet. It is recorded when they send the app a message in Google Chat.";

// The workspace and the subject a Composio identity is named from. Slack and Teams subjects are
// their ids unchanged. A Google Chat author is known to the gateway by e-mail, but is named to
// Composio by the immutable `users/<id>` the transport records from Google's own events on every
// message and card click (`googleChatUserName`): an address can be renamed or reassigned to
// another person, and must never carry connected accounts with it. No recorded resource → no
// subject (`missing` says why); never a guess and never the e-mail.
export async function composioSubject({ kind = "", id = "", slackTeamId = "" } = {}, { loadUser = getUser } = {}) {
  const workspaceId = composioWorkspaceId({ kind, id, slackTeamId });
  let subject = String(id || "").trim();
  const googleChatAuthor = kind === "user" && subjectCapabilities({ kind, id: subject }).composioSubjectFromRecordedResource === true;
  if (googleChatAuthor && !GOOGLE_CHAT_USER.test(subject)) {
    const record = await loadUser(subject);
    subject = GOOGLE_CHAT_USER.test(record?.googleChatUserName || "") ? record.googleChatUserName : "";
  }
  const missing = !workspaceId ? composioWorkspaceMissing({ kind, id })
    : !subject ? (googleChatAuthor ? GOOGLE_CHAT_AUTHOR_UNRECORDED : NO_IDENTITY) : "";
  return { workspaceId, id: subject, missing };
}
