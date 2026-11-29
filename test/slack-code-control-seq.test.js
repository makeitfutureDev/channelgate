// PL-02: model-authored fenced code that contains a literal Slack control sequence must reach the
// native markdown_text stream byte-exact (a renderer shows `&lt;` inside code literally), while no
// broadcast or mention outside code may ever be emitted live — however the deltas are sliced.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { defangControlSeqs, createMentionStream } = await import("../src/slack/format.js");
const { splitCode } = await import("../src/platforms/format/code-regions.ts");

const SAMPLE = [
  "Here is the sample <!channel>:",
  "",
  "```javascript",
  "const count = 2;",
  'if (count < 3) console.log("<!channel>");',
  "```",
  "",
  "Done <@U123>.",
].join("\n");
const EXPECTED = SAMPLE.replace("sample <!channel>", "sample &lt;!channel>").replace("Done <@U123>", "Done &lt;@U123>");

// Every way of slicing the text into two deltas, plus one-char deltas.
function slicings(text) {
  const out = [[...text]];
  for (let i = 1; i < text.length; i++) out.push([text.slice(0, i), text.slice(i)]);
  return out;
}
function streamed(parts) {
  const s = createMentionStream(null);
  return parts.map((p) => s.push(p)).join("") + s.flush();
}
// No unescaped control sequence may appear outside the one sanctioned code line.
function liveOutsideCode(out) {
  return out.split("\n").filter((l) => !l.includes('console.log("<!channel>")')).some((l) => /<[!@#]/.test(l));
}

test("one-shot defang keeps fenced code byte-exact and still defangs prose", () => {
  assert.equal(defangControlSeqs(SAMPLE), EXPECTED);
});

test("stream keeps a fenced control sequence literal under every two-delta split and one-char deltas", () => {
  for (const parts of slicings(SAMPLE)) {
    const out = streamed(parts);
    assert.equal(out, EXPECTED, `split ${JSON.stringify(parts.slice(0, 2).map((p) => p.length))}`);
  }
});

test("stream defangs prose after the fence closes, including when the closer straddles deltas", () => {
  const text = "```\ncode <!here>\n```\nafter <!channel>";
  for (const parts of slicings(text)) {
    assert.equal(streamed(parts), "```\ncode <!here>\n```\nafter &lt;!channel>");
  }
});

test("a longer opener is not closed by a shorter run", () => {
  const text = "````\n```\n<!here> still code\n````\n<!channel>";
  for (const parts of slicings(text)) assert.equal(streamed(parts), "````\n```\n<!here> still code\n````\n&lt;!channel>");
});

test("doubtful fences fall back to defanging: list, blockquote, indented and HTML contexts", () => {
  for (const text of [
    "- ```\n  x\n  ```\n<!channel>\n```",
    "> ```\n<!channel>",
    "  ```\n  x\n```\n<!channel>\n```",
    "<div>\n```\n<!channel>\n```",
    "\t```\n<!channel>",
  ]) {
    for (const parts of slicings(text)) {
      assert.equal(liveOutsideCode(streamed(parts)), false, `${JSON.stringify(text)} ${parts.length}`);
    }
    assert.equal(/<!channel>/.test(defangControlSeqs(text)), false, JSON.stringify(text));
  }
});

test("inline code spans follow CommonMark run lengths, escapes and paragraph scope", () => {
  // Unmatched ``` then a single backtick: CommonMark renders all of it as prose.
  assert.equal(defangControlSeqs("x ``` <!channel> `"), "x ``` &lt;!channel> `");
  // An escaped backtick does not open a span.
  assert.equal(defangControlSeqs("x \\` <!channel> `"), "x \\` &lt;!channel> `");
  // A span left open on one line may close on the next — later backticks are not trusted.
  assert.equal(defangControlSeqs("a `x\ny` <!channel> `z`"), "a `x\ny` &lt;!channel> `z`");
  // A blank line ends the paragraph and restores trust.
  assert.equal(defangControlSeqs("a `x\n\n`<!here>` <!channel>"), "a `x\n\n`<!here>` &lt;!channel>");
  // Matched spans stay byte-exact.
  assert.equal(defangControlSeqs("`<@U1>` and ``a`<!here>`b`` and <@U1>"), "`<@U1>` and ``a`<!here>`b`` and &lt;@U1>");
  for (const text of ["x ``` <!channel> `", "a `codex` <!channel> `y", "a `x\ny` <!channel> `z`"]) {
    for (const parts of slicings(text)) assert.equal(/<!channel>/.test(streamed(parts)), false, `${JSON.stringify(text)} ${JSON.stringify(parts)}`);
  }
});

test("a span is never decided on a backtick run that may still grow", () => {
  // "`<!here>`" alone would be a span, but the next delta makes the closer a "``" run.
  const out = streamed(["say `<!here>`", "` more"]);
  assert.equal(/<!here>/.test(out), false, out);
});

test("splitCode pieces always concatenate back to the input", () => {
  for (const text of [SAMPLE, "a `b` c\n```\nd\n", "", "~~~\n```\n~~~\n"]) {
    assert.equal(splitCode(text).map((p) => p.text).join(""), text);
  }
});
