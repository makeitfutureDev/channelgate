// The Composio identity strings, written out literally for every chat system and kind. Each string
// is the Composio user id a person's or a channel's connected accounts live under: a change of one
// byte orphans those connections. So this file pins the exact output and every refusal message of
// composioIdentity (src/ee/composio-sessions.js), and must stay green across any refactor of it.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { composioIdentity, composioSubjectPlatform } = await load("../src/ee/composio-sessions.js");

const TENANT_MIXED = "3F2504E0-4f89-11D3-9a0C-0305E82C3301";
const PROJECT = "cg-chat-project-1";

test("valid identities produce the exact strings, for every chat system and kind", () => {
  const rows: [Record<string, string>, string][] = [
    // Slack: team id, then the user or channel id, both unchanged.
    [{ workspaceId: "T0ABC123", kind: "user", id: "U0PERSON1" }, "slack:T0ABC123:user:U0PERSON1"],
    [{ workspaceId: "T0ABC123", kind: "channel", id: "C0ROOM123" }, "slack:T0ABC123:channel:C0ROOM123"],
    [{ workspaceId: "T0ABC123", kind: "channel", id: "G0PRIVATE" }, "slack:T0ABC123:channel:G0PRIVATE"],
    [{ workspaceId: "  T0ABC123 ", kind: "user", id: " U0PERSON1  " }, "slack:T0ABC123:user:U0PERSON1"],
    // Microsoft Teams: the tenant lowercased, a Bot Framework user id, the native conversation id.
    [{ workspaceId: TENANT_MIXED, kind: "user", id: "29:1AbC-x_Y" }, "msteams:3f2504e0-4f89-11d3-9a0c-0305e82c3301:user:29:1AbC-x_Y"],
    [{ workspaceId: TENANT_MIXED, kind: "channel", id: "teams:19:abcDEF@thread.tacv2" }, "msteams:3f2504e0-4f89-11d3-9a0c-0305e82c3301:channel:19:abcDEF@thread.tacv2"],
    [{ workspaceId: ` ${TENANT_MIXED} `, kind: "user", id: " 29:1AbC-x_Y " }, "msteams:3f2504e0-4f89-11d3-9a0c-0305e82c3301:user:29:1AbC-x_Y"],
    // Google Chat: the Cloud project, the immutable users/<id>, and the space without its gchat: prefix.
    [{ workspaceId: PROJECT, kind: "user", id: "users/1234567890" }, "googlechat:cg-chat-project-1:user:users/1234567890"],
    [{ workspaceId: PROJECT, kind: "channel", id: "gchat:spaces/AAAAq1w2E3r" }, "googlechat:cg-chat-project-1:channel:spaces/AAAAq1w2E3r"],
    [{ workspaceId: ` ${PROJECT} `, kind: "user", id: " users/1234567890 " }, "googlechat:cg-chat-project-1:user:users/1234567890"],
  ];
  for (const [input, expected] of rows) assert.equal(composioIdentity(input), expected, JSON.stringify(input));
});

test("every refusal keeps its exact message and order", () => {
  const rows: [Record<string, string>, string][] = [
    // The kind is checked first, before any chat system is read.
    [{ workspaceId: "T0ABC123", kind: "org", id: "U0PERSON1" }, "invalid Composio identity kind"],
    [{ workspaceId: "", kind: "", id: "" }, "invalid Composio identity kind"],
    [{ workspaceId: "not a tenant", kind: "team", id: "29:x" }, "invalid Composio identity kind"],
    // Slack: the workspace, then the subject.
    [{ workspaceId: "", kind: "user", id: "U0PERSON1" }, "invalid Composio workspace identifier"],
    [{ workspaceId: "T0ABC123", kind: "user", id: "../U1" }, "invalid Composio user identifier"],
    [{ workspaceId: "T0ABC123", kind: "channel", id: "C0 ROOM" }, "invalid Composio channel identifier"],
    [{ workspaceId: "T 0", kind: "user", id: "../U1" }, "invalid Composio workspace identifier"],
    // A Teams-looking user id that fails the Teams pattern is a Slack subject, and a GUID is not a Slack workspace.
    [{ workspaceId: TENANT_MIXED, kind: "user", id: "29:bad id" }, "invalid Composio workspace identifier"],
    // Microsoft Teams: the tenant, then the conversation.
    [{ workspaceId: "tenant-1", kind: "user", id: "29:1AbC" }, "invalid Composio Microsoft Teams tenant identifier"],
    [{ workspaceId: TENANT_MIXED, kind: "channel", id: "teams:-bad" }, "invalid Composio Microsoft Teams channel identifier"],
    [{ workspaceId: TENANT_MIXED, kind: "channel", id: "teams:" }, "invalid Composio Microsoft Teams channel identifier"],
    [{ workspaceId: "tenant-1", kind: "channel", id: "teams:-bad" }, "invalid Composio Microsoft Teams tenant identifier"],
    // Google Chat: the project, then the author or space; an e-mail address is never an author.
    [{ workspaceId: "Bad_Project", kind: "user", id: "users/1234567890" }, "invalid Composio Google Chat project identifier"],
    [{ workspaceId: PROJECT, kind: "user", id: "users/a/b" }, "invalid Composio Google Chat user identifier"],
    [{ workspaceId: PROJECT, kind: "user", id: "ana@example.test" }, "invalid Composio Google Chat user identifier"],
    [{ workspaceId: PROJECT, kind: "user", id: `users/${"a".repeat(129)}` }, "invalid Composio Google Chat user identifier"],
    [{ workspaceId: PROJECT, kind: "channel", id: "gchat:spaces/x y" }, "invalid Composio Google Chat channel identifier"],
    [{ workspaceId: PROJECT, kind: "channel", id: "gchat:rooms/AAAA" }, "invalid Composio Google Chat channel identifier"],
    [{ workspaceId: "Bad_Project", kind: "user", id: "ana@example.test" }, "invalid Composio Google Chat project identifier"],
  ];
  for (const [input, message] of rows) {
    assert.throws(() => composioIdentity(input), { message }, JSON.stringify(input));
  }
});

test("the chat system an identity subject belongs to", () => {
  const rows: [Record<string, string>, string][] = [
    [{ kind: "user", id: "U0PERSON1" }, "slack"],
    [{ kind: "channel", id: "C0ROOM123" }, "slack"],
    [{ kind: "user", id: "29:1AbC-x_Y" }, "msteams"],
    [{ kind: "channel", id: "teams:19:abc@thread.tacv2" }, "msteams"],
    [{ kind: "user", id: "users/1234567890" }, "googlechat"],
    [{ kind: "user", id: "ana@example.test" }, "googlechat"],
    [{ kind: "channel", id: "gchat:spaces/AAAA" }, "googlechat"],
    [{ kind: "channel", id: "users/1234567890" }, "slack"],
    [{ kind: "user", id: "gchat:spaces/AAAA" }, "slack"],
  ];
  for (const [input, expected] of rows) assert.equal(composioSubjectPlatform(input), expected, JSON.stringify(input));
});
