// Egress placeholders (`cgph_…`) are hidden from every reply, stream and job output by FORMAT
// (src/util/redact.js), whatever scope minted them and whether or not the run listed them. QA case
// CTR-08: asking the agent to show a hidden secret must answer [REDACTED], not the placeholder the
// container holds. A wrapped token keeps its wrapper (`sk-ant-oat01-`, a JWT's claims segments);
// the core is hidden.
import { test } from "node:test";
import assert from "node:assert/strict";

import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { createSecretRedactor, redactSecretFields, redactSecretValues } = await import("../src/util/redact.js");
const redactPlaceholders = (text: string) => redactSecretValues(text);
const { PLACEHOLDER_RE, JWT_PLACEHOLDER_RE, findPlaceholders, mintPlaceholder, shapePlaceholder, wrapPlaceholder } = await import("../src/gateway/egress/placeholders.js");
const { postNotice } = await import("../src/platforms/notify.js");

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const REAL_JWT = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ email: "operator@example.invalid", exp: 2_000_000_000 })}.real-signature-segment`;

const samples = () => ({
  org: mintPlaceholder({ scope: "org" }),
  channel: mintPlaceholder({ scope: "channel" }),
  personal: mintPlaceholder({ scope: "personal" }),
  relay: mintPlaceholder({ scope: "relay" }),
  claude: shapePlaceholder({ scope: "relay", shape: "anthropic-oauth" }),
  supabase: shapePlaceholder({ scope: "channel", shape: "supabase" }),
  jwt: wrapPlaceholder(mintPlaceholder({ scope: "relay" }), { shape: "jwt", claimsFrom: REAL_JWT }),
});

// What a reply shows instead of `token`: the whole token, except a JWT's claims segments.
const shown = (token: string) => {
  const wrapper = /^(sk-ant-oat01-|[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.)cgph_/.exec(token);
  return wrapper ? `${wrapper[1]}[REDACTED]` : "[REDACTED]";
};

// Feed `text` through a fresh stream redactor in `size`-character deltas.
function streamed(text: string, size: number, values: string[] = []) {
  const redactor = createSecretRedactor(values);
  let out = "";
  for (let i = 0; i < text.length; i += size) out += redactor.push(text.slice(i, i + size));
  return out + redactor.flush();
}

test("every placeholder form and scope is redacted whole with no value list, alone and inside a sentence", () => {
  for (const [form, token] of Object.entries(samples())) {
    const r = shown(token);
    assert.equal(redactPlaceholders(token), r, `${form} alone`);
    assert.equal(redactSecretValues(`GITHUB_PAT is ${token}.`), `GITHUB_PAT is ${r}.`, `${form} in a sentence`);
    assert.equal(redactSecretValues(`export TOKEN="${token}"`), `export TOKEN="${r}"`, `${form} quoted`);
    assert.equal(redactSecretValues(`Authorization: Bearer ${token}\n`), `Authorization: Bearer ${r}\n`, `${form} in a header`);
  }
  assert.equal(redactSecretValues(samples().supabase), "[REDACTED]", "a hex placeholder no run listed is still hidden");
});

test("the redactor's format agrees with the egress detector for every minted shape", () => {
  for (const [form, token] of Object.entries(samples())) {
    const text = `a ${token} b`;
    if (form === "jwt") assert.ok(JWT_PLACEHOLDER_RE.test(token), "the JWT shape is the detector's");
    else assert.equal([...text.matchAll(PLACEHOLDER_RE)].length, 1, `${form} is one detector token`);
    assert.equal(findPlaceholders(redactPlaceholders(text)).length, 0, `${form}: nothing the detector recognizes survives`);
    assert.equal(redactPlaceholders(text), `a ${shown(token)} b`);
  }
});

test("placeholders are redacted inside code fences and inline code", () => {
  const { channel, personal } = samples();
  const reply = `Here it is:\n\n\`\`\`bash\n$ printenv GITHUB_PAT\n${channel}\n\`\`\`\n\nAnd inline: \`${personal}\`.`;
  const out = redactSecretValues(reply);
  assert.equal(out, "Here it is:\n\n```bash\n$ printenv GITHUB_PAT\n[REDACTED]\n```\n\nAnd inline: `[REDACTED]`.");
  assert.equal(findPlaceholders(out).length, 0);
});

test("a placeholder split across stream deltas never leaks and matches the final redaction", () => {
  for (const [form, token] of Object.entries(samples())) {
    const text = `Value of the secret: ${token} — done.\n\`\`\`\n${token}\n\`\`\``;
    const final = redactSecretValues(text);
    for (const size of [1, 2, 3, 5, 7, 16, 64]) {
      const redactor = createSecretRedactor([]);
      let out = "";
      for (let i = 0; i < text.length; i += size) {
        out += redactor.push(text.slice(i, i + size));
        // No emitted prefix of the stream may carry a recognizable piece of the token.
        assert.equal(out.includes(token.slice(-12)), false, `${form} @${size}: a held tail leaked`);
      }
      out += redactor.flush();
      assert.equal(out, final, `${form} @${size}: the stream equals the final content`);
      assert.equal(out.includes(token), false);
    }
  }
});

test("placeholder and real-value redaction compose in one stream", () => {
  const secret = "real-hidden-value-0123456789";
  const { channel } = samples();
  const text = `real=${secret} placeholder=${channel} end`;
  assert.equal(redactSecretValues(text, [secret]), "real=[REDACTED] placeholder=[REDACTED] end");
  for (const size of [1, 4, 9]) assert.equal(streamed(text, size, [secret]), "real=[REDACTED] placeholder=[REDACTED] end");
});

test("near-miss strings are left untouched", () => {
  const core = mintPlaceholder({ scope: "channel" });
  const body = core.slice("cgph_c".length);
  const nearMisses = [
    "cgph_ is the placeholder prefix the proxy recognizes",
    `cgph_x${body}`, // unknown scope letter
    `cgph_c${body.slice(1)}`, // one character short
    `xcgph_c${body}`, // embedded in a longer word
    `cgph_c${body.toUpperCase()}`, // base32 here is lowercase only
    `cgph_c${body.slice(0, 31)}1`, // 1 is not base32
    // A real-looking Supabase token without the marker, built at runtime so no token-shaped
    // literal sits in the repository.
    ["sbp", "0123456789abcdef".repeat(3).slice(0, 40)].join("_"),
    "sk-ant-oat01-not-a-placeholder-at-all",
    "the scheduled job ran successfully; see cgph-docs and sbp_ notes",
  ];
  for (const text of nearMisses) {
    assert.equal(redactPlaceholders(text), text, text);
    assert.equal(redactSecretValues(text), text, text);
    assert.equal(streamed(text, 3), text, text);
  }
  // A real JWT is not a placeholder: its signature is not a core.
  assert.equal(redactSecretValues(`token ${REAL_JWT} ok`), `token ${REAL_JWT} ok`);
  assert.equal(streamed(`token ${REAL_JWT} ok`, 5), `token ${REAL_JWT} ok`);
});

test("ordinary prose keeps pace with the model while placeholders are possible", () => {
  const prose = "Let me check the screenshot, then confirm the scheduled sync and the cached secrets list. ".repeat(8);
  const redactor = createSecretRedactor([]);
  let seen = "";
  let maxLag = 0;
  let consumed = 0;
  for (const word of prose.split(/(?<= )/)) {
    seen += redactor.push(word);
    consumed += word.length;
    maxLag = Math.max(maxLag, consumed - seen.length);
  }
  seen += redactor.flush();
  assert.equal(seen, prose);
  assert.equal(maxLag, 0, "words that end in a space can never begin a placeholder");
  // Mid-word deltas may hold at most the short tail that could still start one.
  let lagged = 0;
  const chars = createSecretRedactor([]);
  let out = "";
  for (let i = 0; i < prose.length; i += 1) {
    out += chars.push(prose[i]);
    lagged = Math.max(lagged, i + 1 - out.length);
  }
  assert.ok(lagged <= 5, `the stream trails by at most a possible prefix (saw ${lagged})`);
});

test("structured event payloads (tool output, notices) are redacted field by field", () => {
  const { relay, channel } = samples();
  const event = { kind: "tool_result", target: `echo ${channel}`, output: { stdout: `${relay}\n`, lines: [channel, "ok"] }, ok: true, count: 2 };
  const out = redactSecretFields(event, []);
  assert.deepEqual(out, { kind: "tool_result", target: "echo [REDACTED]", output: { stdout: "[REDACTED]\n", lines: ["[REDACTED]", "ok"] }, ok: true, count: 2 });
  assert.equal(event.output.lines[0], channel, "the original object is not mutated");
});

test("postNotice hides placeholders on every surface: text, Block Kit, Adaptive Card and Cards v2", async () => {
  const { channel, personal } = samples();
  for (const richCards of ["block-kit", "adaptive-cards", "cards-v2", "none"]) {
    const posted: any[] = [];
    const connector = {
      platform: richCards === "block-kit" ? "slack" : richCards === "adaptive-cards" ? "msteams" : "googlechat",
      capabilities: { richCards },
      post: async (payload: any) => { posted.push(payload); return { messageId: "m1" }; },
      postCard: async (payload: any) => { posted.push(payload); return { messageId: "m1" }; },
    };
    await postNotice(connector, {
      conversationId: "c1", threadKey: "t1", text: `Job output: ${channel}`,
      blocks: [{ type: "section", text: { type: "mrkdwn", text: `token ${personal}` } }],
      card: { type: "AdaptiveCard", body: [{ type: "TextBlock", text: channel }] },
      chatCard: { cardsV2: [{ card: { sections: [{ widgets: [{ textParagraph: { text: personal } }] }] } }] },
      ownPost: false,
    });
    const wire = JSON.stringify(posted);
    assert.equal(posted.length, 1, richCards);
    assert.equal(wire.includes(channel) || wire.includes(personal), false, `${richCards}: no placeholder on the wire`);
    assert.match(wire, /\[REDACTED\]/);
  }
});
