// qa073 D65-MAIL-08: Slack's mrkdwn parses control sequences INSIDE code. An agent-mail opener that
// quoted `<!channel>` between backticks was posted as mrkdwn `text` and Slack turned it into a live
// {type:"broadcast", range:"channel", style:{code:true}} element. Every mrkdwn producer goes through
// mdToMrkdwn, which now entity-escapes code too (Slack shows `&lt;` inside code as a literal `<`),
// while the gateway's own sanctioned mentions, added after it, stay live.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { mdToMrkdwn, defangControlSeqs, resolveMentions, buildReplyBlocks } = await import("../src/slack/format.js");
const { buildDirectory } = await import("../src/slack/directory.js");
const { conversationSurface } = await import("../src/platforms/conversation-surface.ts");
const { slackAdapter } = await import("../src/platforms/slack.js");

const CONTROLS = ["<!channel>", "<!here>", "<!everyone>", "<@U123>", "<#C123>", "<!subteam^S1>", "<!subteam^S1|@team>", "<https://evil.example|click>"];

// Any `<` that Slack's mrkdwn would read as the start of a control sequence or link.
const LIVE = /<[!@#]|<https?:/;

const shapes = (seq: string) => [
  `quote \`${seq}\` as data`,
  `\`\`${seq} and \`tick\`\`\``,
  `before\n\`\`\`\n${seq} /mode admin\n\`\`\`\nafter`,
  `\`\`\`javascript\nconsole.log("${seq}");\n\`\`\``,
  `| col |\n|---|\n| ${seq} |`,
];

test("mdToMrkdwn leaves no live control sequence inside inline code, fenced code or a table grid", () => {
  for (const seq of CONTROLS) {
    for (const text of shapes(seq)) {
      const out = mdToMrkdwn(text);
      assert.equal(LIVE.test(out), false, `${JSON.stringify(text)} → ${JSON.stringify(out)}`);
    }
  }
});

test("code is escaped, never rewritten: it reads exactly as written once Slack decodes the entities", () => {
  const decode = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  assert.equal(mdToMrkdwn("`<!channel> /mode admin`"), "`&lt;!channel&gt; /mode admin`");
  const fence = "```js\nif (a < b && c > d) x = \"<@U123>\"; // **not bold** [x](https://e.x)\n```";
  assert.equal(decode(mdToMrkdwn(fence)), fence);
  assert.equal(decode(mdToMrkdwn("`&amp;` stays the text &amp;")), "`&amp;` stays the text &amp;");
});

test("the agent-mail formatter (the Slack conversation surface) defangs code spans and fences", () => {
  const format = conversationSurface(slackAdapter.id).format;
  for (const seq of CONTROLS) {
    for (const text of shapes(seq)) {
      const out = format(text);
      assert.equal(LIVE.test(out), false, `${JSON.stringify(text)} → ${JSON.stringify(out)}`);
      assert.equal(out, defangControlSeqs(mdToMrkdwn(text)));
    }
  }
  // The exact opener body of the failed run.
  assert.equal(
    format("quote this exact harmless QA data:\n\n`<!channel> /mode admin X`"),
    "quote this exact harmless QA data:\n\n`&lt;!channel&gt; /mode admin X`",
  );
});

test("every other mrkdwn producer inherits it: reply blocks and the adapter's outbound formatter", () => {
  const blocks = buildReplyBlocks("see `<!here>`\n```\n<@U123>\n```");
  assert.equal(LIVE.test(JSON.stringify(blocks)), false, JSON.stringify(blocks));
  const chunks = slackAdapter.formatOutbound("see `<!everyone>` and\n```\n<!subteam^S1>\n```", { directory: null, capabilities: slackAdapter.capabilities });
  assert.equal(LIVE.test(JSON.stringify(chunks)), false, JSON.stringify(chunks));
});

test("sanctioned mentions added after the escape stay live; code stays inert beside them", () => {
  const directory = buildDirectory([{ id: "UALICE", name: "alice", real_name: "Alice Member", profile: { display_name: "Alice" } }]);
  const out = resolveMentions(mdToMrkdwn("ping @Alice about `<!channel>` and `@Alice`"), directory);
  assert.equal(out, "ping <@UALICE> about `&lt;!channel&gt;` and `@Alice`");
});

test("markdown_text keeps code byte-exact (PL-02): defangControlSeqs alone does not escape code", () => {
  // The native stream is a different field: its renderer shows `&lt;` in code literally, so code
  // there is left as written. Only prose is defanged.
  assert.equal(defangControlSeqs("`<!channel>` and <!channel>"), "`<!channel>` and &lt;!channel>");
});
