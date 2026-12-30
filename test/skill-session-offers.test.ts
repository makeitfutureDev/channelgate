// A resumed session is told which skills it was offered earlier and may no longer use
// (src/gateway/skills/session-offers.ts). Stopping delivery is not enough: a harness that resumes
// its own history still lists a withdrawn skill from there. Proven at the run boundary with the
// prompt-echo stubs, whose "answer" is the prompt the gateway built, for Claude Code and Codex.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir } from "node:fs/promises";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(projectRoot, "test", "fixtures", "prompt-echo")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
const scratch = ensureTestEnv() as string;
const { useFakeRuntime } = await import("./runtime-fake.js");
await useFakeRuntime();
process.env.CG_WORKSPACE_DIR = path.join(scratch, "session-offer-workspaces");

const { setUser, upsertChannelEntry, saveChannelMeta, getChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { runMessage } = await import("../src/gateway/run.js");
const { effectiveWorkDir } = await import("../src/gateway/folders.js");
const catalog: any = await import("../src/gateway/skills/catalog.js");
const { turnSkillOffer, withdrawnSkillsPreamble, recordSessionSkillOffer, sessionSkillPreamble } = await import("../src/gateway/skills/session-offers.ts");
const { pruneSessionSkillOffers, readSessionSkillOffers, SESSION_SKILL_OFFER_TTL_MS } = await import("../src/gateway/skills/session-offers-store.ts");

const WITHDRAWN = /has been withdrawn and is not available now/;
const OTHERS = /offered earlier in this conversation to another person are not available/;

const md = (name: string, description: string) => ({ path: "SKILL.md", content: `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nMarker ${name.toUpperCase()}-REF.\n` });

// ── The rule, without a run ────────────────────────────────────────────────────────────────────

test("the note names a withdrawn shared skill and the author's own, never another person's", () => {
  const previous = new Map<string, string[]>([["", ["team-style", "kept"]], ["U_A", ["mine", "still-mine"]], ["U_B", ["their-secret"]]]);
  const current = { owner: "U_A", shared: ["kept"], personal: ["still-mine"] };
  const note = withdrawnSkillsPreamble(previous, current);
  assert.match(note, /the skill "mine" that this conversation offered earlier has been withdrawn/);
  assert.match(note, /the skill "team-style" that this conversation offered earlier has been withdrawn/);
  assert.match(note, OTHERS, "another person's withdrawn skills are mentioned once, without names");
  assert.doesNotMatch(note, /their-secret/);
  assert.doesNotMatch(note, /"kept"|"still-mine"/);
  assert.equal(note.match(/\[Gateway note:/g)?.length, 3, "one sentence per named skill, one for other people's");
});

test("no change, a fresh record and the other person's own turn say nothing they should not", () => {
  assert.equal(withdrawnSkillsPreamble(new Map(), { owner: "U_A", shared: [], personal: [] }), "", "nothing recorded: nothing to say");
  assert.equal(withdrawnSkillsPreamble(new Map([["", ["a"]], ["U_A", ["b"]]]), { owner: "U_A", shared: ["a"], personal: ["b"] }), "");
  // A skill moved between tiers is still available: no sentence.
  assert.equal(withdrawnSkillsPreamble(new Map([["U_A", ["b"]]]), { owner: "U_A", shared: ["B"], personal: [] }), "");
  // B's own turn names B's withdrawn skill to B, and A's skill (still A's) is not named.
  const forB = withdrawnSkillsPreamble(new Map([["U_A", ["mine"]], ["U_B", ["their-secret"]]]), { owner: "U_B", shared: [], personal: [] });
  assert.match(forB, /"their-secret"/);
  assert.doesNotMatch(forB, /"mine"/);
  // A turn with no trusted author never has another person's skill named to it.
  const anonymous = withdrawnSkillsPreamble(new Map([["U_A", ["mine"]]]), { owner: "", shared: [], personal: [] });
  assert.match(anonymous, OTHERS);
  assert.doesNotMatch(anonymous, /mine/);
});

test("the turn's offer splits personal grants from thread grants, and Clean offers nothing", () => {
  assert.deepEqual(turnSkillOffer({ authorId: "U_A", sharedSkills: ["org"], userSkills: ["mine", "thread-skill"], threadSkills: ["thread-skill"], clean: false }),
    { owner: "U_A", shared: ["org", "thread-skill"], personal: ["mine"] });
  assert.deepEqual(turnSkillOffer({ authorId: "", sharedSkills: ["org"], userSkills: ["x"], clean: false }), { owner: "", shared: ["org"], personal: [] });
  assert.deepEqual(turnSkillOffer({ authorId: "U_A", sharedSkills: ["org"], userSkills: ["mine"], clean: true }), { owner: "U_A", shared: [], personal: [] });
});

test("recording replaces the author's and the shared rows, keeps another person's, and ages out", () => {
  recordSessionSkillOffer("rec-slug", "sess-1", { owner: "U_A", shared: ["org"], personal: ["mine"] });
  recordSessionSkillOffer("rec-slug", "sess-1", { owner: "U_B", shared: ["org"], personal: ["theirs"] });
  assert.deepEqual([...readSessionSkillOffers("rec-slug", "sess-1")].sort(), [["", ["org"]], ["U_A", ["mine"]], ["U_B", ["theirs"]]]);
  recordSessionSkillOffer("rec-slug", "sess-1", { owner: "U_A", shared: [], personal: [] });
  assert.deepEqual([...readSessionSkillOffers("rec-slug", "sess-1")], [["U_B", ["theirs"]]], "empty rows are removed");
  assert.equal(sessionSkillPreamble("other-slug", "sess-1", { owner: "U_B", shared: [], personal: [] }), "", "another conversation's record is never read");
  assert.equal(pruneSessionSkillOffers(Date.now() + SESSION_SKILL_OFFER_TTL_MS + 1000), 1);
  assert.equal(readSessionSkillOffers("rec-slug", "sess-1").size, 0);
});

// ── At the run boundary, for both harnesses ───────────────────────────────────────────────────

async function conversation(channelId: string, name: string, engine: string, skills: string[]) {
  const entry = await upsertChannelEntry(channelId, { name, type: "channel" });
  const meta = { channelId, name, type: "channel", template: "custom", engine, cleanMode: false, allowNetwork: false, memory: false, skills };
  await saveChannelMeta(entry.slug, meta);
  await mkdir(effectiveWorkDir(entry.slug, meta), { recursive: true });
  return entry;
}

for (const engine of ["claude", "codex"]) {
  test(`${engine}: a resumed session is told a withdrawn skill once; a fresh one and another person's skill are never named`, async () => {
    saveSettings({ engine, agentMemory: false, memoryReviewEvery: 0, composioMode: "personal" });
    const tag = engine.toUpperCase();
    const author = `U_OFFER_A_${tag}`;
    const other = `U_OFFER_B_${tag}`;
    const mine = `offer-mine-${engine}`;
    const theirs = `offer-theirs-${engine}`;
    const team = `offer-team-${engine}`;
    catalog.putSkillRevision({ files: [md(mine, "the author's personal skill")], ownerKind: "local", visibility: "personal", createdBy: author });
    catalog.putSkillRevision({ files: [md(theirs, "another person's personal skill")], ownerKind: "local", visibility: "personal", createdBy: other });
    catalog.putSkillRevision({ files: [md(team, "a conversation skill")], ownerKind: "local" });
    await setUser(author, { name: "Offer Author", approved: true, isAdmin: false, skills: [mine] });
    await setUser(other, { name: "Offer Other", approved: true, isAdmin: false, skills: [theirs] });
    const channelId = `C_OFFER_${tag}`;
    const entry = await conversation(channelId, `offer-${engine}`, engine, [team]);
    const threadKey = engine === "claude" ? "9300.001" : "9300.002";
    const send = (authorId: string, text: string, key = threadKey) => runMessage({ channelId, authorId, text, threadKey: key, origin: "slack_foreground", preferCold: true });

    const first = await send(author, "use my skill please");
    assert.ok(!first.engineError, String(first.content));
    assert.doesNotMatch(first.content, WITHDRAWN, "a fresh session remembers nothing");

    const same = await send(author, "and again");
    assert.doesNotMatch(same.content, WITHDRAWN, "nothing changed: nothing to say");
    assert.doesNotMatch(same.content, OTHERS);

    // The author removes their own grant and replies in the same thread.
    await setUser(author, { skills: [] });
    const resumed = await send(author, "is my skill still there?");
    assert.match(resumed.content, new RegExp(`the skill "${mine}" that this conversation offered earlier has been withdrawn`));
    assert.equal(resumed.content.match(new RegExp(WITHDRAWN.source, "g"))?.length, 1);
    assert.match(resumed.content, /\]\n\nis my skill still there\?$/, "the note precedes the unchanged request");

    const later = await send(author, "one more");
    assert.doesNotMatch(later.content, WITHDRAWN, "said once per session");

    // Another person with their own personal skill speaks in the thread; their skill is never
    // named to the author afterwards, only that skills offered to someone else are unavailable.
    const theirTurn = await send(other, "use mine");
    assert.doesNotMatch(theirTurn.content, new RegExp(mine), "the author's skill is not named to the other person");
    const back = await send(author, "back to me");
    assert.match(back.content, OTHERS);
    assert.doesNotMatch(back.content, new RegExp(theirs));

    // A conversation skill removed is named to whoever resumes the session next.
    await saveChannelMeta(entry.slug, { ...(await getChannelMeta(entry.slug)), skills: [] });
    const unshared = await send(author, "and the team skill?");
    assert.match(unshared.content, new RegExp(`the skill "${team}" that this conversation offered earlier has been withdrawn`));

    // A new thread starts a fresh session: nothing withdrawn to tell.
    const fresh = await send(author, "new thread", `${threadKey}9`);
    assert.doesNotMatch(fresh.content, WITHDRAWN);
    assert.doesNotMatch(fresh.content, OTHERS);
  });
}
