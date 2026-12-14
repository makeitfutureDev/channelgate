// Two wording regressions found in live QA, both "the model followed the most explicit text":
//
// 1. DMCONV-NEW-01: in the person's OWN direct message, "ask the <channel> channel …" is THEIR
//    request and goes through my_conversations with action `send` (a new thread under their name,
//    no card; send_to_my_conversation before 0.7.3).
//    send_agent_message's description used to claim the same "ask #sales …" phrase, and both
//    engines picked agent mail and posted a confirmation card. The two tools must no longer claim
//    the same phrase, and the guide must say which one wins in a DM.
// 2. CO-17: "use your account, not mine" names LOGICAL identities. When the agent's connection is
//    signed in as the requester, the model must still use composio-agent (and say the owner
//    matches) instead of refusing — and must never switch to composio-user. The rule is stated in
//    the run preamble, the gateway-usage guide and the managed instruction block, consistently.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { createGatewayMcpServer, ctxFromClaims, createDirectDaemonIpc } = await load("../src/mcp/gateway-server.js");
const { setUser, upsertChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { composioIdentityPreamble } = await load("../src/gateway/mcp.js");
const { gatewayInstructionsBlock } = await load("../src/gateway/folders.js");

const guideDir = fileURLToPath(new URL("../src/gateway/gateway-usage/", import.meta.url));
const guide = (rel: string) => readFile(path.join(guideDir, rel), "utf8");
const flat = (text: string) => text.replace(/\s+/g, " ");

const actor = "U_DM_ROUTE", dm = "D_DM_ROUTE", thread = "1700000000.000900";
let slug = "";

test.before(async () => {
  await setUser(actor, { approved: true, isAdmin: false, name: "Requester" });
  const entry = await upsertChannelEntry(dm, { name: "Requester", type: "im", isDM: true });
  slug = entry.slug;
  await saveChannelMeta(slug, { channelId: dm, type: "im", isDM: true, dmUserId: actor });
});

async function toolDescriptions(engine: string): Promise<Record<string, string>> {
  const ctx = ctxFromClaims({ channelId: dm, slug, authorId: actor, threadKey: thread, engine, origin: "slack_foreground", principalTrusted: true, toolset: "full" },
    { daemon: createDirectDaemonIpc({}) });
  const server = createGatewayMcpServer(ctx);
  const client = new Client({ name: `dm-route-${engine}`, version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const out: Record<string, string> = {};
    for (const tool of (await client.listTools()).tools as { name: string; description?: string }[]) out[tool.name] = tool.description || "";
    return out;
  } finally { await client.close(); await server.close(); }
}

for (const engine of ["claude", "codex"]) {
  test(`${engine}: in a DM, "ask the <channel> channel …" belongs to my_conversations send, not agent mail`, async () => {
    const tools = await toolDescriptions(engine);
    const own = flat(tools.my_conversations || "");
    const mail = flat(tools.send_agent_message || "");
    assert.ok(own && mail, "both tools are offered in the person's DM");

    // The person's own-conversation tool claims the phrase, for their DM, and names the other tool as NOT it.
    assert.match(own, /OWN direct message this is the tool for "ask #sales …", "ask the <channel> channel …"/);
    assert.match(own, /not send_agent_message/);
    // Agent mail no longer triggers on the bare phrase; it sends the DM case to the other tool.
    assert.doesNotMatch(mail, /Use when the user names a channel \("ask #sales/);
    assert.match(mail, /Agent-to-agent mail: use when YOU need another channel's agent's answer/);
    assert.match(mail, /OWN direct message, "ask #sales …" .* use my_conversations with action `send` and `channel` instead \(no card\)/);
    // THREAD-REPLAY-FILES-01: a named thread is found, read and sent into with this tool, never a Composio post.
    assert.match(own, /For one of their threads \("read the planning thread in #sales", "send this into that thread"\), find it with `list` \(`channel`, `query`\), then `read` or `send`; not a Composio chat search or post: a message posted with their own chat account is not a request to the agent there and brings no answer back\./);
  });
}

test("the guide routes the person's own \"ask #channel …\" to my_conversations send and keeps agent mail for agent-to-agent work", async () => {
  const skill = flat(await guide("SKILL.md"));
  assert.match(skill, /Two tools reach another channel; pick by WHOSE request it is\./);
  assert.match(skill, /OWN direct message, "ask #sales …", "ask the <channel> channel …" or "tell #dev to …" is THEIR request: read `references\/my-conversations\.md` and use `my_conversations` \(action `send`\)/);
  assert.match(skill, /When YOU need that agent's ANSWER for the task you are doing here .* use `send_agent_message`/);
  assert.match(skill, /\| Consult another channel's agent for YOUR task here \(agent-to-agent/);
  assert.match(skill, /in their DM, "ask #sales …" \/ "ask the <channel> channel …" lands here/);

  const mine = flat(await guide("references/my-conversations.md"));
  assert.match(mine, /"ask #sales for the pipeline", "ask the <channel> channel which branch it is on"/);

  // Every agent-mail page that mentions the bare phrase does so only to hand it to the other tool;
  // the typed `@agent ask #sales <text>` directive is a separate gateway feature and stays.
  for (const rel of ["references/agent-mail.md", "platforms/googlechat/agent-mail.md"]) {
    const text = await guide(rel);
    const intro = flat(text.split("There is also a typed form")[0]);
    assert.match(intro, /when the task YOU are doing here needs what ANOTHER/, rel);
    assert.match(intro, /Not for the person's own request from their direct message\..*use `my_conversations` \(action `send`\) with `channel`/, rel);
    const claim = intro.split("**Not for the person's own request")[0];
    assert.doesNotMatch(claim, /"ask (#sales|Sales Team) what the pipeline is"/, `${rel} no longer claims the person's phrase for agent mail`);
  }
});

const PRONOUN = /Pronouns select the LOGICAL identity, not a service-account owner/;

test("pronouns name logical Composio identities in the preamble, the guide and the managed block", async () => {
  const preamble = flat(composioIdentityPreamble({ user: true, agent: true }));
  assert.match(preamble, PRONOUN);
  assert.match(preamble, /"your account" means `composio-agent` and "my account" means `composio-user`, even when both connections are signed in as the same person/);
  assert.match(preamble, /never authorizes using the other identity instead, and never blocks the identity the requester explicitly asked for/);
  assert.match(preamble, /Matching service owners never authorize substituting identities/, "the substitution rule is unchanged");

  const skill = flat(await guide("SKILL.md"));
  assert.match(skill, PRONOUN);
  assert.match(skill, /"your account" means `composio-agent` and "my account" means `composio-user`, even when both connections are signed in as the same person/);
  assert.match(skill, /never blocks the identity the requester explicitly asked for: use it for the request, and say in the answer that its connected account is the requester's own — do not refuse or ask to confirm/);
  assert.match(skill, /never overrides an explicit identity restriction \(a restriction names a logical identity, not an owner\)/);

  // The managed block has a hard 4 KB budget, so it states the same rule tersely; the "My X" /
  // "Your X" bullets beside it already map the pronouns to the two identities.
  const block = flat(gatewayInstructionsBlock({}));
  assert.match(block, /Logical identities do not prove who owns an account; "my"\/"your" pick them even if one person owns both/);
  assert.match(block, /Matching owners never authorize switching identities, nor block the one asked for: use it, say so\./);
  assert.match(block, /"My X" is the requester's X.*served ONLY by `composio-user`/);
  assert.match(block, /"Your X" \/ "the agent's X" never touches `composio-user`/);
});
