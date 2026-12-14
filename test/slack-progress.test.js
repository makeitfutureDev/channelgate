import { test } from "node:test";
import assert from "node:assert/strict";

import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const { setAssistantStatus, startProgress } = await import("../src/slack/app.js");
const { progressFromCodexEvent } = await import("../src/engines/codex.js");

test("local transcription can use Slack's native compact and prominent status fields", async () => {
  const calls = [];
  const client = { apiCall: async (method, payload) => calls.push([method, payload]) };
  await setAssistantStatus(client, "C1", "111.222", "is transcribing voice locally…", ["Transcribing voice locally…"]);
  // The native session lifecycle is asserted first (that is what shows Slack's Stop button), then
  // the phrase rides the legacy surface, which is the only one that accepts it.
  assert.deepEqual(calls, [
    ["agents.sessions.setStatus", { channel_id: "C1", thread_ts: "111.222", status: "processing", username: "AI agent" }],
    ["assistant.threads.setStatus", {
      channel_id: "C1",
      thread_ts: "111.222",
      status: "is transcribing voice locally…",
      loading_messages: ["Transcribing voice locally…"],
    }],
  ]);
});

test("assistant loading messages are clipped to Slack's 50-character limit", async () => {
  let sent;
  const client = {
    apiCall: async (_method, payload) => {
      sent = payload;
      if (payload.loading_messages.some((message) => message.length > 50)) {
        throw new Error("must be less than 51 characters");
      }
    },
  };

  const accepted = await setAssistantStatus(client, "C_LIMIT", "111.223", "is thinking…", [
    "gpt-5.6-sol · Thinking — tracing every recovery edge across the gateway",
  ]);

  assert.equal(accepted, true, "the normalized request should be accepted by Slack");
  assert.equal(sent.loading_messages[0].length, 50);
  assert.match(sent.loading_messages[0], /…$/);
});

test("assistant loading-message clipping never splits a surrogate pair", async () => {
  let sent;
  const client = { apiCall: async (_method, payload) => { sent = payload; } };

  await setAssistantStatus(client, "C_EMOJI", "111.224", "is thinking…", [
    `${"A".repeat(48)}😀tail`,
  ]);

  assert.equal(sent.loading_messages[0], `${"A".repeat(48)}…`);
  assert.equal(sent.loading_messages[0].length, 49);
});

test("assistant loading-message rotation stays within Slack's ten-message limit", async () => {
  let sent;
  const client = {
    apiCall: async (_method, payload) => {
      sent = payload;
      if (payload.loading_messages.length > 10) throw new Error("too many loading messages");
    },
  };

  const accepted = await setAssistantStatus(
    client,
    "C_ROTATION",
    "111.225",
    "is thinking…",
    Array.from({ length: 12 }, (_, index) => `Phase ${index + 1}`),
  );

  assert.equal(accepted, true);
  assert.equal(sent.loading_messages.length, 10);
});

// Pull every task_update chunk (the native tool/plan card rows) out of the recorded append/stop
// payloads, in call order — the timeline streams them as { chunks: [{ type: "task_update", ... }] }.
function taskUpdates(calls) {
  const out = [];
  for (const c of calls) {
    if (c[0] !== "append" && c[0] !== "stopStream") continue;
    for (const ch of c[1]?.chunks || []) if (ch.type === "task_update") out.push(ch);
  }
  return out;
}

function planUpdates(calls) {
  const out = [];
  for (const call of calls) {
    if (call[0] !== "append" && call[0] !== "stopStream") continue;
    for (const chunk of call[1]?.chunks || []) if (chunk.type === "plan_update") out.push(chunk);
  }
  return out;
}

function terminalTaskUpdates(calls) {
  const stop = [...calls].reverse().find((call) =>
    call[0] === "stopStream" && call[1]?.chunks?.some((chunk) => chunk.type === "task_update"));
  return (stop?.[1]?.chunks || []).filter((chunk) => chunk.type === "task_update");
}

function heartbeatUpdates(calls) {
  return taskUpdates(calls).filter((chunk) => chunk.id.startsWith("heartbeat-"));
}

// What Slack actually SHOWS after a stream of task chunks: a row's title/status are replaced in
// place, while its rich `details`/`output` are APPENDED to whatever that row already renders.
// Asserting on this reconstruction is what proves a stage's output appears exactly once instead
// of two or three times (published live, again on the status flip, again in the terminal seal).
function renderedRows(calls) {
  const rendered = new Map();
  for (const chunk of taskUpdates(calls)) {
    const row = rendered.get(chunk.id) || { id: chunk.id, details: "", output: "" };
    if (chunk.title !== undefined) row.title = chunk.title;
    if (chunk.status !== undefined) row.status = chunk.status;
    if (chunk.details !== undefined) row.details += chunk.details;
    if (chunk.output !== undefined) row.output += chunk.output;
    if (chunk.sources !== undefined) row.sources = chunk.sources;
    rendered.set(chunk.id, row);
  }
  return rendered;
}

// Some card tests model an ordinary channel thread where Slack refuses
// assistant.threads.setStatus. The toolbox is independent of that temporary status surface and
// must remain live/persistent either way. Unique channel ids keep the module-level "setStatus
// refused for this thread" cache from leaking between tests.
let cardChannelSeq = 0;
const cardChannel = () => `C_CARD_${++cardChannelSeq}`;
const refuseStatus = (calls = null) => async (method, payload) => {
  calls?.push(["apiCall", method, payload]);
  if (method === "assistant.threads.setStatus") throw new Error("invalid_thread");
};
// Drain a status round-trip where a test needs to inspect its effects.
const cardReady = () => new Promise((resolve) => setImmediate(resolve));

// SLK-205: checking that a later update contains the model misses the generic first paint.
// Exercise the shared progress entry point and inspect the first write on BOTH Slack surfaces.
for (const [engine, model, name, statusName] of [
  ["claude", "claude-opus-4-8", "Opus 4.8 (high)", "Opus 4.8 (high)"],
  ["codex", "gpt-6.1-sol", "GPT-6.1 Sol (medium)", "gpt-6.1-sol (medium)"],
]) {
  test(`${engine} names the configured model in the first native status write`, async () => {
    const calls = [];
    const client = {
      apiCall: async (method, payload) => calls.push([method, payload]),
      chatStream: () => ({ append: async () => {}, stop: async () => {} }),
      chat: { postMessage: async () => {} },
    };
    const progress = startProgress("stream", client, `C_FIRST_MODEL_${engine}`, "111.222");
    try {
      // Runtime resolution is asynchronous; a generic request must not be sent eagerly while
      // constructing the controller, even if Slack answers it before the announcement arrives.
      await cardReady();
      progress.onRuntimeResolved({ engine, model });
      await cardReady();

      const native = calls.filter(([method]) => method === "agents.sessions.setStatus");
      assert.equal(native[0]?.[1].status, "processing");
      assert.equal(native[0]?.[1].username, name);
      const legacy = calls.filter(([method]) => method === "assistant.threads.setStatus");
      assert.equal(legacy[0]?.[1].status, `is gathering information… · ${statusName}`);
      assert.ok(legacy[0]?.[1].loading_messages[0].startsWith(`${statusName} · `));
    } finally {
      await progress.stop();
    }
    assert.equal(calls.at(-1)[1].status, "active", "the terminal clear still lands");
  });
}

test("an unknown model keeps the generic native name until the CLI reports it", async () => {
  const calls = [];
  const client = {
    apiCall: async (method, payload) => calls.push([method, payload]),
    chatStream: () => ({ append: async () => {}, stop: async () => {} }),
    chat: { postMessage: async () => {} },
  };
  const progress = startProgress("stream", client, "C_FIRST_UNKNOWN_MODEL", "111.222");
  try {
    progress.onRuntimeResolved({ engine: "claude" });
    await cardReady();
    const native = () => calls.filter(([method]) => method === "agents.sessions.setStatus");
    assert.equal(native()[0]?.[1].username, "AI agent");

    progress.onEvent({ kind: "runtime_model", model: "claude-opus-4-8" });
    await cardReady();
    assert.equal(native().at(-1)[1].username, "Opus 4.8 (high)");
  } finally {
    await progress.stop();
  }
});

test("stream progress keeps a persistent toolbox while assistant status stays temporary", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: async (method, payload) => calls.push(["apiCall", method, payload]),
    chatStream: (payload) => {
      calls.push(["chatStream", payload]);
      return streamer;
    },
    chat: {
      postMessage: async (payload) => calls.push(["postMessage", payload]),
      update: async (payload) => calls.push(["update", payload]),
    },
  };

  const progress = startProgress("stream", client, "C123", "1720000000.000000", {
    authorId: "U123",
    teamId: "T123",
    dir: null,
  });

  progress.onRuntimeResolved({ engine: "claude", model: "claude-opus-4-8[1m]" });
  await cardReady(); // one status write is in flight at a time; drain it before the next phase
  progress.onEvent({ kind: "tool_use", name: "Bash", target: "npm test" });
  await cardReady();
  progress.onDelta("Final answer.");
  await progress.finalize({
    content: "Final answer.",
    durationMs: 1000,
    usage: { input_tokens: 10, output_tokens: 2 },
  });

  assert.equal(progress.ownsFinal, true);
  const streamStart = calls.find((c) => c[0] === "chatStream");
  assert.ok(streamStart, "native chat stream should start");
  assert.equal(streamStart[1].task_display_mode, "plan", "tool/plan rows group into one card via plan display mode");
  assert.ok(calls.some((c) => c[0] === "append"), "answer text should stream through append");
  assert.ok(calls.some((c) => c[0] === "stopStream"), "native stream should be finalized");
  assert.ok(
    calls.some((c) => c[0] === "apiCall" && c[1] === "assistant.threads.setStatus" && /using Bash/.test(c[2].status)),
    "tool progress should use native assistant status"
  );
  assert.ok(
    calls.some((c) => c[0] === "apiCall" && c[1] === "assistant.threads.setStatus" && c[2].status === "is gathering information… · Opus 4.8 1M (high)"),
    "the compact activity status should identify the resolved model"
  );
  assert.ok(
    calls.some((c) =>
      c[0] === "apiCall" &&
      c[1] === "assistant.threads.setStatus" &&
      c[2].loading_messages?.[0] === "Opus 4.8 1M (high) · Gathering information…"
    ),
    "the prominent loading indicator should identify the resolved model"
  );
  assert.ok(
    calls.some((c) => c[0] === "apiCall" && c[1] === "assistant.threads.setStatus" && c[2].status === "is using Bash(npm test)… · Opus 4.8 1M (high)"),
    "later activity phases should retain the model"
  );
  assert.equal(calls.some((c) => c[0] === "postMessage"), false, "stream mode should not post activity log");
  assert.equal(calls.some((c) => c[0] === "update"), false, "stream mode should not update activity log");

  // The two native surfaces have different lifetimes: tool history stays in the finalized
  // message, while the assistant status is explicitly cleared when the run ends.
  const toolbox = new Map(terminalTaskUpdates(calls).map((row) => [row.id, row]));
  const bash = [...toolbox.values()].find((row) => /Bash\(npm test\)/.test(row.title));
  assert.ok(bash, "an assistant thread must retain the tool row in its message toolbox");
  assert.equal(bash.status, "complete", "the persistent tool row must be terminal at completion");
  assert.equal(
    calls.some((c) => c[0] === "append" && /details in the card above/i.test(c[1]?.markdown_text || "")),
    false,
    "the persistent toolbox should not add a duplicate text recap"
  );
  const statuses = calls
    .filter((c) => c[0] === "apiCall" && c[1] === "assistant.threads.setStatus")
    .map((c) => c[2].status);
  assert.equal(statuses.at(-1), "", "the temporary assistant status must clear after finalization");
});

test("live progress is posted in a separate first message and never splits the answer", async () => {
  const calls = [];
  let sequence = 0;
  const client = {
    apiCall: async () => {},
    chatStream: () => {
      const id = `stream-${++sequence}`;
      const stream = {
        id,
        ts: undefined,
        append: async (payload) => {
          stream.ts ??= `111.22${sequence}`;
          calls.push(["append", id, payload]);
        },
        stop: async (payload) => calls.push(["stopStream", id, payload]),
      };
      return stream;
    },
    chat: { postMessage: async () => {}, update: async () => {} },
  };
  const progress = startProgress("stream", client, "C_ORDER", "111.222", { authorId: "U1", teamId: "T1" });

  progress.onEvent({ kind: "tool_use", id: "tool-1", name: "Read", target: "message.js" });
  progress.onDelta("The uninterrupted answer begins ");
  progress.onEvent({ kind: "thinking", summary: "checking the result" });
  progress.onDelta("and ends here.");
  await progress.finalize({ content: "The uninterrupted answer begins and ends here." });

  const cardWrites = calls.filter((call) => call[0] === "append" && call[2]?.chunks);
  const answerWrites = calls.filter((call) => call[0] === "append" && call[2]?.markdown_text);
  assert.ok(cardWrites.length > 0, "the progress card stays live during the run");
  assert.equal(cardWrites[0][1], "stream-1", "the first helper is the dedicated progress stream");
  assert.equal(answerWrites[0][1], "stream-2", "the second helper is the dedicated answer stream");
  assert.ok(calls.indexOf(cardWrites[0]) < calls.indexOf(answerWrites[0]), "the card is posted before answer text");
  assert.equal(answerWrites.some((call) => call[2]?.chunks), false, "task chunks never enter the answer message");
  assert.equal(cardWrites.some((call) => call[2]?.markdown_text), false, "answer Markdown never enters the card message");
  assert.equal(answerWrites.map((call) => call[2].markdown_text).join(""), "The uninterrupted answer begins and ends here.");
});

test("persistent toolbox appends immediately restore the temporary assistant status", async () => {
  const calls = [];
  let visibleStatus = "";
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => {
      calls.push(["append", payload]);
      // Slack clears assistant.threads status whenever this app writes in the thread.
      visibleStatus = "";
    },
    stop: async () => {},
  };
  const client = {
    apiCall: async (method, payload) => {
      calls.push(["apiCall", method, payload]);
      if (method === "assistant.threads.setStatus") visibleStatus = payload.status;
    },
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };

  const progress = startProgress("stream", client, "C_STATUS_RESTORE", "111.222", {
    authorId: "U1",
    teamId: "T1",
  });
  progress.onRuntimeResolved({ engine: "codex", model: "gpt-5.6-sol" });
  progress.onEvent({ kind: "tool_use", name: "Bash", target: "npm test" });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.ok(calls.some((call) => call[0] === "append" && call[1]?.chunks), "the durable toolbox wrote its tool row");
  assert.match(visibleStatus, /using Bash\(npm test\)/,
    "the live status must be reasserted after Slack clears it for the toolbox append");

  await progress.stop();
  assert.equal(visibleStatus, "", "the temporary status still disappears at the terminal boundary");
});

test("tool completion advances the live status and terminal toolbox immediately", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: async (method, payload) => calls.push(["apiCall", method, payload]),
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };
  const progress = startProgress("stream", client, "C_TOOL_END", "111.222", {
    authorId: "U1",
    teamId: "T1",
  });

  progress.onEvent({ kind: "tool_use", id: "tool-1", name: "Bash", target: "npm test" });
  progress.onEvent({ kind: "tool_result", id: "different-tool", name: "Read", target: "other.js", status: "completed" });
  await cardReady();
  assert.equal(
    taskUpdates(calls).filter((candidate) => /Bash\(npm test\)/.test(candidate.title)).at(-1)?.status,
    "in_progress",
    "a stale result id must not close whichever unrelated tool happens to be active",
  );
  progress.onEvent({ kind: "tool_result", id: "tool-1", name: "Bash", target: "npm test", status: "completed" });
  await cardReady();
  await cardReady();

  const statuses = calls
    .filter((call) => call[0] === "apiCall" && call[1] === "assistant.threads.setStatus")
    .map((call) => call[2].status);
  assert.ok(statuses.some((status) => /finished Bash\(npm test\)/.test(status)),
    "the temporary surface should stop claiming a completed tool is still running");

  await progress.finalize({ content: "Tests passed." });
  const row = terminalTaskUpdates(calls).find((candidate) => /Bash\(npm test\)/.test(candidate.title));
  assert.equal(row?.status, "complete", "the durable row should close as soon as the result arrives");
  assert.equal(statuses.includes(""), false, "precondition: terminal clear happens only during finalize");
  assert.equal(
    calls.filter((call) => call[0] === "apiCall" && call[1] === "assistant.threads.setStatus").at(-1)[2].status,
    "",
  );
});

// Slack renders the toolbox header from the AGGREGATE row statuses: a single row flagged `error`
// collapses the entire card to a red "Something went wrong" banner, even when the turn recovered
// and answered. A grep that matched nothing or a sed on a path that moved is not a failed turn, so
// a tool failure is reported in its own row's label and nowhere else.
test("a failed tool labels its own row without flagging the whole card as an error", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: async () => {},
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };
  const progress = startProgress("stream", client, "C_TOOL_FAIL", "111.222", { authorId: "U1", teamId: "T1" });

  progress.onEvent({ kind: "tool_use", id: "tool-1", name: "Bash", target: "sed -n '1,40p' missing.js" });
  progress.onEvent({ kind: "tool_result", id: "tool-1", name: "Bash", target: "sed -n '1,40p' missing.js", status: "failed" });
  progress.onEvent({ kind: "tool_use", id: "tool-2", name: "Read", target: "app.js" });
  progress.onEvent({ kind: "tool_result", id: "tool-2", name: "Read", target: "app.js", status: "completed" });
  await cardReady();
  await progress.finalize({ content: "Answered anyway." });

  const rows = terminalTaskUpdates(calls).filter((row) => row.id.startsWith("tool-"));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.status), ["complete", "complete"],
    "no row may carry `error`, which Slack would render as a card-wide failure header");
  assert.match(rows[0].title, /^⚠️ .*· failed$/, "the failure stays visible on the row that actually failed");
  assert.doesNotMatch(rows[1].title, /failed/, "a healthy sibling row is untouched");
  assert.equal(taskUpdates(calls).some((row) => row.status === "error"), false,
    "not even a transient append may flag an error status");
});

// A dead stream is a delivery accident, not the run's verdict. Slack ends a stream on its own
// (an append delayed past its window by rate limiting, an age cap) and then renders that message
// as a bare "Something went wrong" — which is how a recovered turn came to sit under a red error
// banner while its correct answer was posted right below. The card state is still perfectly good,
// so it is republished into a fresh stream and the stranded copy is removed.
function deadStreamError() {
  return Object.assign(new Error("message_not_in_streaming_state"), {
    data: { error: "message_not_in_streaming_state" },
  });
}

test("a card stream Slack ends mid-run is republished instead of stranded as 'Something went wrong'", async () => {
  const calls = [];
  const streams = [];
  const client = {
    apiCall: refuseStatus(),
    chatStream: (args) => {
      const id = `stream-${streams.length + 1}`;
      const stream = {
        id,
        ts: `1720000000.00020${streams.length + 1}`,
        // Slack ends the FIRST card stream after its opening append; everything sent to it later
        // fails, exactly as the live gateway saw under heavy chat.appendStream rate limiting.
        append: async (payload) => {
          calls.push(["append", payload, id]);
          if (id === "stream-1" && calls.filter((c) => c[0] === "append" && c[2] === "stream-1").length > 1) {
            throw deadStreamError();
          }
        },
        stop: async (payload) => calls.push(["stopStream", payload, id]),
      };
      streams.push(stream);
      calls.push(["chatStream", args, id]);
      return stream;
    },
    chat: {
      postMessage: async () => {},
      update: async () => {},
      delete: async (payload) => calls.push(["delete", payload]),
    },
  };

  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", {
    authorId: "U1",
    teamId: "T1",
  });
  progress.onEvent({ kind: "tool_use", id: "tool-1", name: "Bash", target: "cat missing.txt" });
  await cardReady();
  // The tool the model went on to handle: the harness reports it as an error, so the row is
  // labelled — and that alone must never cost the turn its card.
  progress.onEvent({ kind: "tool_result", id: "tool-1", name: "Bash", target: "cat missing.txt", status: "failed" });
  progress.onEvent({ kind: "tool_use", id: "tool-2", name: "Read", target: "notes.md" });
  progress.onEvent({ kind: "tool_result", id: "tool-2", name: "Read", target: "notes.md", status: "completed" });
  await cardReady();
  await cardReady();
  await progress.finalize({ content: "Answered anyway." });

  const cardStreams = [...new Set(calls.filter((call) => call[0] === "append" || call[0] === "stopStream")
    .filter((call) => (call[1]?.chunks || []).length)
    .map((call) => call[2]))];
  assert.ok(cardStreams.includes("stream-2"),
    "a card whose stream Slack ended must be republished, not abandoned mid-run");
  const replacement = calls
    .filter((call) => call[2] === "stream-2")
    .flatMap((call) => call[1]?.chunks || [])
    .filter((chunk) => chunk.type === "task_update");
  assert.ok(replacement.some((row) => /^⚠️ Bash\(cat missing\.txt\).*· failed$/.test(row.title)),
    "the replacement carries the full history, warning row included");
  assert.ok(replacement.some((row) => /Read\(notes\.md\)/.test(row.title)),
    "rows that never reached the dead message are recovered too");
  assert.equal(replacement.some((row) => row.status === "error"), false,
    "a handled tool failure is a row label, never a card-wide error state");
  assert.deepEqual(calls.filter((call) => call[0] === "delete").map((call) => call[1].ts), [streams[0].ts],
    "the stranded message renders an error banner and nothing else, so it must not survive");
  const deleteAt = calls.findIndex((call) => call[0] === "delete");
  const replacementAt = calls.findIndex((call) => call[2] === "stream-2" && call[0] === "append");
  assert.ok(replacementAt >= 0 && deleteAt > replacementAt,
    "the replacement is made durable before the stranded copy is removed");
  const sealed = calls.find((call) => call[0] === "stopStream" && call[2] === "stream-2");
  assert.ok((sealed?.[1]?.chunks || []).some((chunk) => chunk.type === "task_update"),
    "the replacement is sealed with the finished toolbox");
});

test("a terminal seal that finds the stream already gone republishes the finished toolbox", async () => {
  const calls = [];
  const streams = [];
  const client = {
    apiCall: refuseStatus(),
    chatStream: (args) => {
      const id = `stream-${streams.length + 1}`;
      const stream = {
        id,
        ts: `1720000000.00030${streams.length + 1}`,
        append: async (payload) => calls.push(["append", payload, id]),
        stop: async (payload) => {
          calls.push(["stopStream", payload, id]);
          if (id === "stream-1") throw deadStreamError();
        },
      };
      streams.push(stream);
      calls.push(["chatStream", args, id]);
      return stream;
    },
    chat: {
      postMessage: async () => {},
      update: async () => {},
      delete: async (payload) => calls.push(["delete", payload]),
    },
  };

  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", {
    authorId: "U1",
    teamId: "T1",
  });
  progress.onEvent({ kind: "tool_use", id: "tool-1", name: "Bash", target: "npm test" });
  progress.onEvent({ kind: "tool_result", id: "tool-1", name: "Bash", target: "npm test", status: "failed" });
  await cardReady();
  await progress.finalize({ content: "Recovered and answered." });

  const republished = calls.find((call) =>
    call[0] === "stopStream" && call[2] !== "stream-1" && (call[1]?.chunks || []).some((chunk) => chunk.type === "task_update"));
  assert.ok(republished, "a toolbox whose seal found a dead stream is published to a live one");
  assert.ok(republished[1].chunks.some((chunk) => /^⚠️ Bash\(npm test\).*· failed$/.test(chunk.title)),
    "the republished card keeps the warning on the row that actually failed");
  assert.equal(republished[1].chunks.some((chunk) => chunk.status === "error"), false,
    "and still reports no card-level failure for a turn that answered");
  assert.deepEqual(calls.filter((call) => call[0] === "delete").map((call) => call[1].ts), [streams[0].ts],
    "the stranded 'Something went wrong' copy is removed");
});

// The other half of the contract: the card CAN report a failure — when the agent itself declares
// the stage failed through `report_progress`. Suppressing that too would trade one wrong signal
// for another.
test("a stage the agent itself declares failed keeps its error status", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000400",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };
  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", {
    authorId: "U1",
    teamId: "T1",
  });
  progress.onEvent({
    kind: "report_progress",
    title: "Migration",
    steps: [{ id: "verify", title: "Verify the migration", status: "error", details: "", output: "", sources: [] }],
  });
  await cardReady();
  await progress.finalize({ content: "The migration could not be verified." });

  assert.equal(terminalTaskUpdates(calls).find((row) => row.id === "report-verify")?.status, "error",
    "`error` stays available for a stage the agent declares failed");
});

test("answer-stream appends restore the temporary status on a bounded cadence", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
  let visibleStatus = "";
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => {
      calls.push(["append", payload]);
      // Slack removes the native assistant status after any app-authored message activity.
      visibleStatus = "";
    },
    stop: async () => {},
  };
  const client = {
    apiCall: async (method, payload) => {
      calls.push(["apiCall", method, payload]);
      if (method === "assistant.threads.setStatus") visibleStatus = payload.status;
    },
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };

  const progress = startProgress("stream", client, "C_STATUS_DELTA", "111.222", {
    authorId: "U1",
    teamId: "T1",
  });
  progress.onRuntimeResolved({ engine: "codex", model: "gpt-5.6-sol" });
  await cardReady();

  progress.onDelta("The answer is streaming.");
  await cardReady();
  assert.equal(visibleStatus, "", "the stream append models Slack clearing the status");

  t.mock.timers.tick(1_499);
  await cardReady();
  assert.equal(visibleStatus, "", "answer tokens must not trigger an unbounded status write per append");

  t.mock.timers.tick(1);
  await cardReady();
  assert.match(visibleStatus, /putting it all together/, "the current phase should return promptly while the answer streams");

  await progress.stop();
  assert.equal(visibleStatus, "", "the delayed restoration cannot outlive the run");
});

test("assistant status writes are serialized so the terminal clear is last", async () => {
  const pending = [];
  const applied = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const client = {
    apiCall: (method, payload) => new Promise((resolve) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      pending.push(() => {
        applied.push({ method, ...payload });
        inFlight -= 1;
        resolve();
      });
    }),
    chatStream: () => ({ ts: "1720000000.000100", append: async () => {}, stop: async () => {} }),
    chat: { postMessage: async () => {}, update: async () => {} },
  };

  const progress = startProgress("stream", client, "C_STATUS_ORDER", "111.222", {
    authorId: "U1",
    teamId: "T1",
  });
  progress.onRuntimeResolved({ engine: "claude", model: "claude-opus-4-8" });
  progress.onEvent({ kind: "tool_use", name: "Read", target: "progress.js" });
  progress.onRuntimeResolved({ engine: "codex", model: "gpt-6.1-sol" });
  let stopped = false;
  const stopPromise = progress.stop().then(() => { stopped = true; });

  // Drain whichever calls the controller chose to retain. A serialized controller exposes only
  // one unresolved Slack request at a time; stop() must eventually enqueue the clear behind it.
  for (let turns = 0; turns < 20 && !stopped; turns += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    pending.shift()?.();
  }
  await stopPromise;

  assert.equal(maxInFlight, 1, "status requests must not race or apply out of order");
  assert.equal(applied.at(-1).status, "active", "native idle must be the last status write");
  const native = applied.filter((p) => p.method === "agents.sessions.setStatus");
  assert.deepEqual(native.map((p) => [p.status, p.username]), [
    ["processing", "Opus 4.8 (high)"], ["active", "GPT-6.1 Sol (medium)"],
  ], "a coalesced terminal clear carries the latest model and cannot be followed by stale processing");
});

test("an assistant-thread status line carries thinking summaries and the loading line mirrors the activity", async () => {
  const calls = [];
  const client = {
    apiCall: async (method, payload) => calls.push([method, payload]),
    chatStream: () => ({ append: async () => {}, stop: async () => {} }),
    chat: { postMessage: async () => {} },
  };
  const progress = startProgress("stream", client, "C_ASSIST_THINK", "111.222", { authorId: "U1", teamId: "T1" });

  progress.onRuntimeResolved({ engine: "claude", model: "claude-opus-4-8" });
  progress.onEvent({ kind: "thinking", summary: "weighing the two schema options" });
  await cardReady();
  await progress.stop();

  const statusCalls = calls.filter((c) => c[0] === "assistant.threads.setStatus");
  assert.ok(
    statusCalls.some((c) => c[1].status === "is thinking — weighing the two schema options · Opus 4.8 (high)"),
    "the status should carry the reasoning gist"
  );
  assert.ok(
    statusCalls.some((c) => (c[1].loading_messages || []).includes("Opus 4.8 (high) · Thinking — weighing the two sch…")),
    "the prominent loading line should mirror the live activity, model first"
  );
  assert.equal(statusCalls.at(-1)[1].status, "", "stopping the run clears the temporary status");
});

test("an ordinary channel thread keeps the live toolbox when assistant status is unavailable", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(calls),
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };
  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U1", teamId: "T1", dir: null });

  // Fired before the failed status round-trip resolves: the independent toolbox is already live.
  progress.onEvent({ kind: "tool_use", name: "Read", target: "early.js" });
  await cardReady();
  progress.onEvent({ kind: "tool_use", name: "Bash", target: "npm test" });
  progress.onDelta("Answer.");
  await progress.finalize({ content: "Answer.", durationMs: 5, usage: { input_tokens: 1, output_tokens: 1 } });

  const finalById = new Map(terminalTaskUpdates(calls).map((row) => [row.id, row]));
  const read = [...finalById.values()].find((row) => /Read\(early\.js\)/.test(row.title));
  const bash = [...finalById.values()].find((row) => /Bash/.test(row.title));
  assert.ok(read, "the pre-resolution tool row is retained in the toolbox");
  assert.ok(bash, "later tool rows stream live");
  assert.equal(read.status, "complete");
  assert.equal(bash.status, "complete");
});

test("Codex command rows are sealed into the persistent terminal toolbox", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };
  const progress = startProgress("stream", client, cardChannel(), "111.222", { authorId: "U1", teamId: "T1" });
  await cardReady();

  progress.onRuntimeResolved({ engine: "codex", model: "gpt-5.6-sol" });
  const mapped = progressFromCodexEvent({ type: "item.started", item: { id: "cmd-1", type: "command_execution", command: "npm test" } });
  assert.deepEqual(mapped, { event: { kind: "tool_use", id: "cmd-1", name: "npm test" } });
  progress.onEvent(mapped.event);
  progress.onDelta("Codex answer.");
  await progress.finalize({ content: "Codex answer.", durationMs: 5, usage: { input_tokens: 1, output_tokens: 1 } });

  const codexToolbox = terminalTaskUpdates(calls);
  const row = codexToolbox.find((candidate) => candidate.title === "npm test");
  assert.ok(row, "the mapped Codex command must survive in Slack history");
  assert.equal(row.status, "complete");
});

test("stream progress updates its model label when the runtime falls back to Codex", async () => {
  const calls = [];
  const client = {
    apiCall: async (method, payload) => calls.push([method, payload]),
    chatStream: () => ({ append: async () => {}, stop: async () => {} }),
    chat: { postMessage: async () => {} },
  };
  const progress = startProgress("stream", client, "C1", "111.222", { authorId: "U1", teamId: "T1" });

  progress.onRuntimeResolved({ engine: "claude", model: "claude-sonnet-4-6" });
  await cardReady();
  progress.onRuntimeResolved({ engine: "codex", model: "gpt-5.4" });
  await cardReady();
  await progress.stop();

  const statuses = calls.filter((c) => c[0] === "assistant.threads.setStatus").map((c) => c[1].status);
  const loadingMessages = calls.filter((c) => c[0] === "assistant.threads.setStatus").flatMap((c) => c[1].loading_messages || []);
  assert.ok(statuses.includes("is gathering information… · Sonnet 4.6 (high)"));
  assert.ok(statuses.includes("is gathering information… · gpt-5.4 (medium)"));
  assert.ok(loadingMessages.includes("Sonnet 4.6 (high) · Gathering information…"));
  assert.ok(loadingMessages.includes("gpt-5.4 (medium) · Gathering information…"));
  const native = calls.filter(([method]) => method === "agents.sessions.setStatus").map(([, payload]) => payload);
  assert.ok(native.some((p) => p.status === "processing" && p.username === "Sonnet 4.6 (high)"));
  assert.ok(native.some((p) => p.status === "processing" && p.username === "GPT-5.4 (medium)"));
  assert.equal(native.at(-1).status, "active");
  assert.equal(native.at(-1).username, "GPT-5.4 (medium)");
});

test("a reused session starts with its new runtime model and effort", async () => {
  const calls = [];
  const client = {
    apiCall: async (method, payload) => calls.push([method, payload]),
    chatStream: () => ({ append: async () => {}, stop: async () => {} }),
    chat: { postMessage: async () => {} },
  };
  const options = { authorId: "U1", teamId: "T1" };
  const first = startProgress("stream", client, "C_REUSE_NAME", "1", options);
  first.onRuntimeResolved({ engine: "claude", model: "opus[1m]" });
  await cardReady();
  await first.stop();
  const second = startProgress("stream", client, "C_REUSE_NAME", "1", options);
  await cardReady();
  second.onRuntimeResolved({ engine: "codex" });
  await cardReady();
  second.onEvent({ kind: "runtime_model", model: "gpt-6.1-sol" });
  await cardReady();
  await second.stop();
  const names = calls.filter(([method]) => method === "agents.sessions.setStatus").map(([, p]) => [p.status, p.username]);
  assert.deepEqual(names, [["processing", "Opus 1M (high)"], ["active", "Opus 1M (high)"],
    ["processing", "GPT-6.3 Astra (medium)"], ["processing", "GPT-6.1 Sol (medium)"], ["active", "GPT-6.1 Sol (medium)"]]);
});

test("completed-run footer carries the fixed labelled menu: Files, Variables, Settings", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: async () => {},
    chatStream: () => streamer,
    chat: { postMessage: async (payload) => calls.push(["postMessage", payload]) },
  };
  const progress = startProgress("stream", client, "C_FILES", "111.222", {
    isDM: false,
    authorId: "U_REQUESTER",
    teamId: "T1",
    dir: null,
  });

  progress.onDelta("Done.");
  await progress.finalize({
    content: "Done.",
    cwd: "/tmp/channel",
    sessionId: "session-1",
    engine: "codex",
    durationMs: 5,
    usage: { input_tokens: 1, output_tokens: 1 },
  });

  const stop = calls.find((call) => call[0] === "stopStream");
  // Stats, the menu, then Slack's native 👍/👎 feedback controls.
  assert.deepEqual(stop[1].blocks.map((block) => block.type), ["context", "actions", "context_actions"]);
  assert.equal(stop[1].blocks[2].elements[0].type, "feedback_buttons");
  assert.equal(stop[1].blocks[2].elements[0].action_id, "cg_reply_feedback");
  const buttons = stop[1].blocks[1].elements;
  // No 💻 control: the resume command lives in Settings → Resume Session, not on every reply.
  assert.deepEqual(buttons.map((button) => button.text.text), ["📂 Files", "🔑 Variables", "⚙️ Settings", "📊 Dashboard"]);
  const settings = buttons.find((button) => button.action_id === "cg_channel_settings");
  assert.deepEqual(JSON.parse(settings.value), { o: "open", c: "C_FILES", t: "111.222", u: "U_REQUESTER" });
  const files = buttons.find((button) => button.text.text === "📂 Files");
  assert.equal(files.action_id, "cg_channel_files");
  assert.equal(files.accessibility_label, "Open channel files");
  assert.deepEqual(JSON.parse(files.value), { o: "open", c: "C_FILES", t: "111.222", u: "U_REQUESTER" });
  const secrets = buttons.find((button) => button.text.text === "🔑 Variables");
  assert.equal(secrets.action_id, "cg_channel_secrets");
  assert.equal(secrets.accessibility_label, "Manage channel variables");
  assert.deepEqual(JSON.parse(secrets.value), { o: "open", c: "C_FILES", t: "111.222", u: "U_REQUESTER" });
});

test("completed-run footer adds one direct-preview button per referenced workspace file", async (t) => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const root = await mkdtemp(path.join(os.tmpdir(), "gateway-review-files-"));
  await mkdir(path.join(root, "docs"));
  await writeFile(path.join(root, "docs", "review spec.md"), "# Review\n");
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const streamer = { ts: "1.1", append: async () => {}, stop: async (payload) => calls.push(payload) };
  const client = { apiCall: async () => {}, chatStream: () => streamer, chat: { postMessage: async () => {} } };
  const progress = startProgress("stream", client, "C1", "111.222", { authorId: "U1", teamId: "T1" });
  progress.onDelta("Done.");
  await progress.finalize({
    content: `Review [the specification](${root}/docs/review%20spec.md) and \`${root}/docs/review spec.md\`.`,
    cwd: root,
    durationMs: 1,
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  const buttons = calls[0].blocks.find((block) => block.type === "actions").elements;
  assert.deepEqual(buttons.map((button) => button.text.text), ["📂 Files", "🔑 Variables", "⚙️ Settings", "📊 Dashboard", "📄 review spec.md"]);
  assert.deepEqual(JSON.parse(buttons.at(-1).value), { o: "open_file", c: "C1", t: "111.222", u: "U1", p: "docs/review spec.md" });
});

test("invalid footer blocks finalize the existing stream without duplicating the answer", async () => {
  const calls = [];
  let stopAttempts = 0;
  let streamCount = 0;
  const client = {
    apiCall: async () => {},
    chatStream: () => {
      const isAnswer = ++streamCount === 2;
      return {
        ts: `1720000000.00010${streamCount}`,
        append: async (payload) => calls.push(["append", payload]),
        stop: async (payload) => {
          if (!isAnswer) {
            calls.push(["progressStop", payload]);
            return;
          }
          stopAttempts += 1;
          calls.push(["stopStream", payload]);
          if (stopAttempts === 1) {
            throw Object.assign(new Error("An API error occurred: invalid_blocks"), {
              data: { error: "invalid_blocks" },
            });
          }
        },
      };
    },
    chat: { postMessage: async (payload) => calls.push(["postMessage", payload]) },
  };
  const progress = startProgress("stream", client, "C_FOOTER_RECOVERY", "111.222", {
    authorId: "U1",
    teamId: "T1",
    dir: null,
  });

  progress.onEvent({ kind: "tool_use", name: "Read", target: "progress.js" });
  await progress.finalize({ content: "Completed answer.", durationMs: 5, usage: { input_tokens: 1, output_tokens: 1 } });

  const stops = calls.filter((call) => call[0] === "stopStream");
  assert.equal(stops.length, 2);
  assert.ok(stops[0][1]?.blocks, "the normal footer is attempted first");
  assert.match(stops[0][1].markdown_text, /Completed answer/,
    "a tool-only turn buffers its answer in the first terminal request");
  assert.deepEqual(stops[1][1]?.blocks?.map((block) => block.type), ["context", "actions"],
    "the retry drops the rejected feedback controls and keeps the plain stats footer");
  assert.equal(stops[1][1]?.markdown_text, undefined,
    "the retry must not append markdown already retained in ChatStreamer's buffer");
  const recoveredTool = calls.find((call) => call[0] === "progressStop")?.[1]?.chunks
    ?.find((chunk) => chunk.type === "task_update" && /Read/.test(chunk.title));
  assert.equal(recoveredTool?.status, "complete", "the separate progress stream seals the durable toolbox snapshot");
  assert.equal(calls.some((call) => call[0] === "postMessage"), false,
    "the authoritative streamed answer must not be duplicated through classic fallback");
});

test("task timeline: tool rows flip in_progress→complete and a TodoWrite plan maps its statuses", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(calls),
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };

  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", {
    authorId: "U1",
    teamId: "T1",
    dir: null,
  });
  await cardReady();

  // A plan snapshot, then two tools, then the answer starts.
  progress.onEvent({ kind: "todos", items: [
    { content: "Read the channel history", status: "in_progress" },
    { content: "Write the summary", status: "pending" },
  ] });
  progress.onEvent({ kind: "tool_use", name: "Read", target: "run.js" });
  progress.onEvent({ kind: "tool_use", name: "Bash", target: "npm test" });
  // Plan advances: first item done, second now running.
  progress.onEvent({ kind: "todos", items: [
    { content: "Read the channel history", status: "completed" },
    { content: "Write the summary", status: "in_progress" },
  ] });
  progress.onDelta("Here is the summary.");
  await progress.finalize({ content: "Here is the summary.", durationMs: 5, usage: { input_tokens: 1, output_tokens: 1 } });

  const rows = taskUpdates(calls);
  // Final state per row id (task_update rows update in place by id).
  const finalById = new Map();
  for (const r of rows) finalById.set(r.id, r);
  const byTitle = (re) => [...finalById.values()].find((r) => re.test(r.title));

  const read = byTitle(/Read\(run\.js\)/);
  const bash = byTitle(/Bash/);
  assert.ok(read && bash, "both tool rows should be present");
  assert.equal(read.status, "complete", "an earlier tool completes when the next tool starts");
  assert.equal(bash.status, "complete", "the last tool completes when the answer text begins");

  const planA = byTitle(/Read the channel history/);
  const planB = byTitle(/Write the summary/);
  assert.ok(planA && planB, "both plan rows should be present");
  assert.equal(planA.status, "complete", "a completed todo maps to complete");
  assert.equal(planB.status, "in_progress", "an in-progress todo maps to in_progress");
  // The plan re-uses the same row id across snapshots rather than duplicating rows.
  assert.equal([...finalById.keys()].filter((id) => id.startsWith("plan-")).length, 2, "plan rows are stable by item text");
});

test("task timeline keeps native subagents concurrent and updates each stable row independently", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(calls),
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };
  const progress = startProgress("stream", client, cardChannel(), "111.222", {
    authorId: "U1",
    teamId: "T1",
  });
  await cardReady();

  progress.onEvent({
    kind: "agent_activity",
    id: "agent-a",
    engine: "claude",
    name: "researcher",
    description: "Check Claude events",
    status: "running",
    aliasIds: ["thread-agent-a"],
  });
  progress.onEvent({
    kind: "agent_activity",
    id: "agent-b",
    engine: "codex",
    name: "reviewer",
    description: "Check Slack rows",
    status: "running",
  });
  progress.onEvent({
    kind: "agent_activity",
    id: "thread-agent-a",
    engine: "claude",
    status: "completed",
    elapsedMs: 9_200,
    tokens: 39_900,
    toolUses: 4,
    lastTool: "Read",
  });

  // The first agent finishing must not finish its sibling.
  await new Promise((resolve) => setImmediate(resolve));
  let finalById = new Map(taskUpdates(calls).map((row) => [row.id, row]));
  assert.equal([...finalById.values()].find((row) => /researcher/.test(row.title)).status, "complete");
  assert.equal([...finalById.values()].find((row) => /reviewer/.test(row.title)).status, "in_progress");

  progress.onEvent({
    kind: "agent_activity",
    id: "agent-b",
    engine: "codex",
    status: "failed",
    description: "Check Slack rows",
    elapsedMs: 6_000,
  });
  progress.onDelta("Review complete.");
  await progress.finalize({
    content: "Review complete.",
    durationMs: 10,
    usage: { input_tokens: 1, output_tokens: 1 },
  });

  finalById = new Map(taskUpdates(calls).map((row) => [row.id, row]));
  const researcher = [...finalById.values()].find((row) => /researcher/.test(row.title));
  const reviewer = [...finalById.values()].find((row) => /reviewer/.test(row.title));
  assert.match(researcher.title, /9s/);
  assert.match(researcher.title, /39\.9k tokens/);
  assert.match(researcher.title, /4 tools/);
  assert.match(researcher.title, /Read/);
  assert.equal(researcher.status, "complete");
  assert.match(reviewer.title, /^⚠️ 🤖/);
  assert.match(reviewer.title, /6s/);
  assert.equal(reviewer.status, "complete");
  assert.equal([...finalById.keys()].filter((id) => id.startsWith("agent-")).length, 2);
});

test("real Codex multi-agent JSONL becomes one card row per child", async () => {
  // Lines from the ROLLOUT of a Codex turn (CLI 0.152.0, multi_agent_version v2) whose two children
  // left no trace on the card: the spawn is a collaboration function call, the lifecycle rides
  // SubAgentActivity items, and the only collab tool call is an EMPTY `wait`. NOTE what this test
  // does and does not prove: `codex exec --json` forwards NONE of the identity-bearing lines below
  // (verified against CLI 0.153.4 — see the SLK-203 test further down), so this covers the mapping
  // for a stream that does carry them, and the live card is covered by the runner-level test in
  // test/codex-message-to-reply-e2e.js instead.
  const lines = [
    { type: "response_item", payload: { type: "function_call", name: "spawn_agent", namespace: "collaboration", arguments: "{\"task_name\":\"sandbox_reviewer\",\"fork_turns\":\"all\",\"message\":\"gAAAAABqnJuNTot2…\"}", call_id: "call_A" } },
    { type: "event_msg", payload: { type: "item_completed", item: { type: "SubAgentActivity", id: "call_A", kind: "started", agent_thread_id: "thread-A", agent_path: "/root/sandbox_reviewer" } } },
    { type: "response_item", payload: { type: "function_call", name: "spawn_agent", namespace: "collaboration", arguments: "{\"task_name\":\"connector_reviewer\",\"fork_turns\":\"all\",\"message\":\"gAAAAABqnJuQ7H6Hl3…\"}", call_id: "call_B" } },
    { type: "event_msg", payload: { type: "item_completed", item: { type: "SubAgentActivity", id: "call_B", kind: "started", agent_thread_id: "thread-B", agent_path: "/root/connector_reviewer" } } },
    // The wait, as `codex exec --json` reports it: an empty collab item, started then completed.
    { type: "item.started", item: { type: "collab_tool_call", id: "item_5", tool: "wait", status: "in_progress", receiver_thread_ids: [], receiver_agents: [], agents_states: {} } },
    { type: "item.completed", item: { type: "collab_tool_call", id: "item_5", tool: "wait", status: "completed", receiver_thread_ids: [], receiver_agents: [], agents_states: {} } },
    { type: "event_msg", payload: { type: "item_completed", item: { type: "SubAgentActivity", id: "subagent-completed-1", kind: "completed", agent_thread_id: "thread-A", agent_path: "/root/sandbox_reviewer" } } },
    { type: "event_msg", payload: { type: "item_completed", item: { type: "SubAgentActivity", id: "subagent-completed-2", kind: "completed", agent_thread_id: "thread-B", agent_path: "/root/connector_reviewer" } } },
  ];

  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };
  const progress = startProgress("stream", client, cardChannel(), "111.222", { authorId: "U1", teamId: "T1" });
  await cardReady();
  progress.onRuntimeResolved({ engine: "codex", model: "gpt-5.6-sol" });

  for (const line of lines) {
    const mapped = progressFromCodexEvent(line);
    assert.ok(mapped, `every subagent line must map to progress: ${JSON.stringify(line).slice(0, 80)}`);
    if (mapped.event) progress.onEvent(mapped.event);
    for (const event of mapped.events || []) progress.onEvent(event);
  }
  progress.onDelta("Both reviews are in.");
  await progress.finalize({ content: "Both reviews are in.", durationMs: 10, usage: { input_tokens: 1, output_tokens: 1 } });

  const rows = terminalTaskUpdates(calls);
  const sandbox = rows.find((row) => /sandbox_reviewer/.test(row.title));
  const connector = rows.find((row) => /connector_reviewer/.test(row.title));
  assert.ok(sandbox && connector, "each child must own a row on the card");
  assert.equal(sandbox.status, "complete");
  assert.equal(connector.status, "complete");
  // The spawn call and the lifecycle items describe the SAME child: one row each, not two.
  assert.equal(rows.filter((row) => row.id.startsWith("agent-")).length, 2);
  // The children's names must never be an encrypted spawn payload.
  assert.ok(!rows.some((row) => /gAAAA/.test(row.title)), "an encrypted spawn message must never reach a row title");
  assert.ok(rows.some((row) => row.title === "wait_agent"), "the coordination step is visible too");
});

test("SLK-203: a Codex turn's subagent rows survive the anonymous wait item", async () => {
  // What the runner really emits for a Codex turn with two children, in order: the coordination
  // tool row (all `codex exec --json` reports), then a named row per child announced live from the
  // children's own rollouts, then the terminal row carrying the metrics the rollouts hold. Before
  // the fix the card had the first of those three and nothing else.
  const calls = [];
  const streamer = {
    ts: "1720000000.000101",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };
  const progress = startProgress("stream", client, cardChannel(), "111.223", { authorId: "U1", teamId: "T1" });
  await cardReady();
  progress.onRuntimeResolved({ engine: "codex", model: "gpt-5.6-codex" });

  progress.onEvent({ kind: "tool_use", id: "item_1", name: "wait_agent" });
  progress.onEvent({ kind: "agent_activity", id: "child-sandbox", engine: "codex", name: "sandbox_reviewer", status: "running" });
  progress.onEvent({ kind: "agent_activity", id: "child-connector", engine: "codex", name: "connector_reviewer", status: "running" });
  progress.onEvent({ kind: "tool_result", id: "item_1", name: "wait_agent", status: "completed" });
  progress.onEvent({ kind: "agent_activity", id: "child-sandbox", engine: "codex", name: "sandbox_reviewer", status: "completed", elapsedMs: 24_000, tokens: 4_010 });
  progress.onEvent({ kind: "agent_activity", id: "child-connector", engine: "codex", name: "connector_reviewer", status: "completed", elapsedMs: 20_000, tokens: 6_010 });
  progress.onDelta("Both reviews are in.");
  await progress.finalize({ content: "Both reviews are in.", durationMs: 10, usage: { input_tokens: 1, output_tokens: 1 } });

  const rows = terminalTaskUpdates(calls);
  const sandbox = rows.find((row) => /sandbox_reviewer/.test(row.title));
  const connector = rows.find((row) => /connector_reviewer/.test(row.title));
  assert.ok(sandbox && connector, "each child owns a card row of its own");
  assert.equal(rows.filter((row) => row.id.startsWith("agent-")).length, 2);
  assert.equal(sandbox.status, "complete");
  assert.equal(connector.status, "complete");
  // The rollout metrics reach the row: how long the child ran and what it spent.
  assert.match(sandbox.title, /24s/);
  assert.match(sandbox.title, /4k tokens/);
  assert.match(connector.title, /20s/);
  // A live announcement followed by the terminal one is ONE row, never two.
  assert.equal(new Set(rows.filter((row) => row.id.startsWith("agent-")).map((row) => row.id)).size, 2);
  // And the coordination step the model actually called stays on the card next to them.
  assert.ok(rows.some((row) => row.title === "wait_agent"));
});

test("in an assistant thread the shimmer makes parallel agent work visible", async () => {
  const calls = [];
  const client = {
    apiCall: async (method, payload) => calls.push([method, payload]),
    chatStream: () => ({ append: async () => {}, stop: async () => {} }),
    chat: { postMessage: async () => {} },
  };
  const progress = startProgress("stream", client, "C_ASSIST_AGENTS", "111.222", { authorId: "U1", teamId: "T1" });
  progress.onEvent({ kind: "agent_activity", id: "agent-a", name: "researcher", status: "running" });
  progress.onEvent({ kind: "agent_activity", id: "agent-b", name: "reviewer", status: "running" });
  await cardReady();
  await progress.stop();
  assert.ok(
    calls.some((call) => call[0] === "assistant.threads.setStatus" && /coordinating 2 agents/.test(call[1].status)),
    "the native shimmer should make parallel agent work visible",
  );
});

test("task timeline terminalizes a subagent with no completion event", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };
  const progress = startProgress("stream", client, cardChannel(), "111.222", {
    authorId: "U1",
    teamId: "T1",
  });
  await cardReady();

  progress.onEvent({
    kind: "agent_activity",
    id: "agent-missing",
    name: "general-purpose",
    description: "Wait for a terminal event",
    status: "running",
  });
  await progress.finalize({
    content: "Done.",
    durationMs: 10,
    usage: { input_tokens: 1, output_tokens: 1 },
  });

  const finalById = new Map(taskUpdates(calls).map((row) => [row.id, row]));
  const row = [...finalById.values()].find((candidate) => /general-purpose/.test(candidate.title));
  assert.equal(row.status, "complete");
  assert.match(row.title, /^⚠️ 🤖/);
  assert.match(row.title, /status unavailable/);
});

test("stopping a turn closes every running subagent row as stopped", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };
  const progress = startProgress("stream", client, cardChannel(), "111.222", {
    authorId: "U1",
    teamId: "T1",
  });
  await cardReady();

  progress.onEvent({
    kind: "agent_activity",
    id: "agent-stopped",
    name: "reviewer",
    description: "Review the changes",
    status: "running",
  });
  await progress.stop();

  const finalById = new Map(terminalTaskUpdates(calls).map((row) => [row.id, row]));
  const row = [...finalById.values()].find((candidate) => /reviewer/.test(candidate.title));
  assert.equal(row.status, "complete");
  assert.match(row.title, /^⚠️ 🤖/);
  assert.match(row.title, /stopped/);
});

test("task timeline failure logs a sanitized code without dropping the streamed answer", async (t) => {
  const calls = [];
  const warnings = [];
  t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => {
      // Fail the first task_update append (a workspace that can't render task chunks).
      if ((payload?.chunks || []).some((c) => c.type === "task_update")) {
        const error = new Error("secret payload must never reach logs");
        error.data = { error: "invalid_arguments" };
        throw error;
      }
      calls.push(["append", payload]);
    },
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async (p) => calls.push(["postMessage", p]) },
  };

  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U1", teamId: "T1", dir: null });
  await cardReady();
  progress.onEvent({ kind: "tool_use", name: "Bash", target: "x" }); // task_update append rejects
  progress.onDelta("The answer.");
  await progress.finalize({ content: "The answer.", durationMs: 5, usage: { input_tokens: 1, output_tokens: 1 } });

  // Card failed, but the answer still streamed and finalized natively (no plain-post fallback).
  assert.ok(calls.some((c) => c[0] === "append" && /answer/i.test(c[1]?.markdown_text || "")), "answer text still streams after a card failure");
  assert.ok(calls.some((c) => c[0] === "stopStream"), "stream still finalizes natively");
  assert.equal(terminalTaskUpdates(calls).length, 0, "a disabled card is not retried during stopStream");
  assert.equal(calls.some((c) => c[0] === "postMessage"), false, "a card failure must not force the plain-post fallback");
  assert.equal(warnings.length, 1, "the failure site should warn once");
  assert.match(warnings[0], /\(invalid_arguments\)/);
  assert.doesNotMatch(warnings[0], /secret|payload/i, "diagnostics must never include error messages or request payloads");
});

test("progress report joins rich semantic stages and tool history in one durable toolbox", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: {
      postMessage: async (payload) => {
        calls.push(["postMessage", payload]);
        return { ts: "1720000000.000200" };
      },
      update: async (payload) => calls.push(["update", payload]),
    },
  };
  const progress = startProgress("stream", client, "C_PLAN", "1720000000.000000", {
    authorId: "U1",
    teamId: "T1",
  });
  await cardReady();

  progress.onEvent({
    kind: "report_progress",
    title: "Prepare customer launch",
    steps: [
      {
        id: "collect-context",
        title: "Collect context",
        status: "in_progress",
        details: "Read the customer record.",
        output: "Three meetings found.",
        sources: [{ url: "https://example.com/customer", text: "CRM record" }],
      },
      { id: "draft", title: "Draft launch brief", status: "pending", details: "", output: "", sources: [] },
    ],
  });
  progress.onEvent({
    kind: "report_progress",
    title: "Prepare customer launch",
    steps: [
      {
        id: "collect-context",
        title: "Collect context",
        status: "complete",
        details: "Read the customer record.",
        output: "Three meetings found.",
        sources: [{ url: "https://example.com/customer", text: "CRM record" }],
      },
      { id: "draft", title: "Draft launch brief", status: "in_progress", details: "", output: "", sources: [] },
    ],
  });
  // An identical authoritative snapshot should not spend another chat.update call.
  progress.onEvent({
    kind: "report_progress",
    title: "Prepare customer launch",
    steps: [
      {
        id: "collect-context",
        title: "Collect context",
        status: "complete",
        details: "Read the customer record.",
        output: "Three meetings found.",
        sources: [{ url: "https://example.com/customer", text: "CRM record" }],
      },
      { id: "draft", title: "Draft launch brief", status: "in_progress", details: "", output: "", sources: [] },
    ],
  });
  progress.onEvent({ kind: "tool_use", name: "Bash", target: "npm test" });
  progress.onDelta("Launch brief ready.");
  await progress.finalize({ content: "Launch brief ready.", durationMs: 5, usage: { input_tokens: 1, output_tokens: 1 } });

  assert.equal(calls.filter((call) => call[0] === "postMessage").length, 0,
    "semantic progress must not create a third persistent Slack message");
  assert.equal(calls.filter((call) => call[0] === "update").length, 0,
    "all progress-report revisions belong to the answer stream");

  const liveReportRows = calls
    .filter((call) => call[0] === "append")
    .flatMap((call) => taskUpdates([call]))
    .filter((task) => task.id.startsWith("report-"));
  assert.equal(liveReportRows.length, 4,
    "two changed snapshots should emit two rows each; the identical snapshot must deduplicate");
  assert.deepEqual(planUpdates(calls).map((chunk) => chunk.title), [
    "Prepare customer launch",
    "Prepare customer launch",
  ], "the plan title streams once live and is sealed once in the terminal snapshot");

  // Slack appends rich output, so the stage's details/output ride the chunk that first publishes
  // them and are never repeated — not on the status flip, not in the terminal seal.
  const collectRows = liveReportRows.filter((task) => task.id === "report-collect-context");
  assert.equal(collectRows[0].output, "Three meetings found.", "the stage publishes its output once");
  assert.equal("output" in collectRows[1], false, "an unchanged output is not re-sent when the status flips");
  assert.equal("details" in collectRows[1], false, "an unchanged detail is not re-sent either");
  assert.equal(renderedRows(calls).get("report-collect-context").output, "Three meetings found.",
    "the finished card must render the stage output exactly once");

  const terminal = new Map(terminalTaskUpdates(calls).map((task) => [task.id, task]));
  assert.deepEqual(terminal.get("report-collect-context"), {
    type: "task_update",
    id: "report-collect-context",
    title: "Collect context",
    status: "complete",
    sources: [{ type: "url", url: "https://example.com/customer", text: "CRM record" }],
  }, "the seal replaces the row's title/status without appending its output a third time");
  assert.deepEqual(terminal.get("report-draft"), {
    type: "task_update",
    id: "report-draft",
    title: "Draft launch brief",
    status: "in_progress",
  });
  assert.ok([...terminal.values()].some((task) => /Bash/.test(task.title)),
    "ordinary tool history must share the same terminal toolbox");
});

test("progress-report toolbox writes restore the independent temporary assistant status", async () => {
  let visibleStatus = "";
  const streamWrites = [];
  const client = {
    apiCall: async (method, payload) => { if (method === "assistant.threads.setStatus") visibleStatus = payload.status; },
    chatStream: () => ({
      ts: "1720000000.000100",
      append: async (payload) => {
        streamWrites.push(payload);
        visibleStatus = "";
      },
      stop: async () => {},
    }),
    chat: { postMessage: async () => {}, update: async () => {} },
  };
  const progress = startProgress("stream", client, "C_PLAN_STATUS", "111.222", {
    authorId: "U1",
    teamId: "T1",
  });
  progress.onRuntimeResolved({ engine: "claude", model: "claude-opus-4-8" });
  await cardReady();

  progress.onEvent({
    kind: "report_progress",
    title: "Ship status lifecycle",
    steps: [{ id: "fix", title: "Fix lifecycle", status: "in_progress", details: "", output: "", sources: [] }],
  });
  await cardReady();
  assert.ok(streamWrites[0]?.chunks.some((chunk) => chunk.type === "plan_update"),
    "the first progress-report snapshot should title the durable toolbox");
  assert.match(visibleStatus, /gathering information/, "the live status should return after the toolbox append clears it");

  progress.onEvent({
    kind: "report_progress",
    title: "Ship status lifecycle",
    steps: [{ id: "fix", title: "Fix lifecycle", status: "complete", details: "", output: "Done.", sources: [] }],
  });
  await cardReady();
  assert.ok(streamWrites[1]?.chunks.some((chunk) => chunk.id === "report-fix" && chunk.status === "complete"),
    "the next progress-report snapshot should update the durable toolbox row");
  assert.match(visibleStatus, /gathering information/, "the live status should also return after a toolbox update");

  await progress.stop();
  assert.equal(visibleStatus, "", "toolbox status restoration cannot survive terminal cleanup");
});

test("a rejected progress-report chunk disables only the shared toolbox, not answer streaming", async (t) => {
  const calls = [];
  const warnings = [];
  t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => {
      if (payload?.chunks?.some((chunk) => chunk.type === "plan_update")) {
        throw Object.assign(new Error("secret progress-report payload"), { code: "invalid_chunks" });
      }
      calls.push(["append", payload]);
    },
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async (payload) => calls.push(["postMessage", payload]), update: async () => {} },
  };
  const progress = startProgress("stream", client, cardChannel(), "111.222", { authorId: "U1", teamId: "T1" });
  await cardReady();

  progress.onEvent({
    kind: "report_progress",
    title: "Run checks",
    steps: [{ id: "tests", title: "Run tests", status: "in_progress", details: "", output: "", sources: [] }],
  });
  await cardReady();
  progress.onEvent({ kind: "tool_use", name: "Bash", target: "npm test" });
  progress.onDelta("Checks passed.");
  await progress.finalize({ content: "Checks passed.", durationMs: 5, usage: { input_tokens: 1, output_tokens: 1 } });

  assert.ok(calls.some((call) => call[0] === "append" && /Checks passed/.test(call[1]?.markdown_text || "")),
    "the answer still appends after a toolbox failure");
  assert.equal(taskUpdates(calls).length, 0, "the failed shared toolbox should not be retried at finalization");
  assert.ok(calls.some((call) => call[0] === "stopStream"), "the answer stream still finalizes natively");
  assert.equal(calls.filter((call) => call[0] === "postMessage").length, 0,
    "a toolbox failure must not trigger classic answer fallback");
  assert.equal(warnings.length, 1, "the first toolbox failure should emit one diagnostic");
  assert.match(warnings[0], /task-card append failed \(invalid_chunks\)/i);
  assert.ok(warnings[0].length < 200, "the diagnostic should be bounded and omit payloads");
});

test("progress-report title revisions stay in the same toolbox with stable task ids", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async (payload) => calls.push(["postMessage", payload]), update: async () => {} },
  };
  const progress = startProgress("stream", client, cardChannel(), "111.222", { authorId: "U1", teamId: "T1" });
  await cardReady();

  progress.onEvent({
    kind: "report_progress",
    title: "Run checks",
    steps: [{ id: "tests", title: "Run tests", status: "in_progress", details: "", output: "", sources: [] }],
  });
  progress.onEvent({
    kind: "report_progress",
    title: "Verify checks",
    steps: [{ id: "tests", title: "Run tests", status: "complete", details: "", output: "Passed.", sources: [] }],
  });
  progress.onEvent({ kind: "tool_use", name: "Bash", target: "npm test" });
  progress.onDelta("Checks passed.");
  await progress.finalize({ content: "Checks passed.", durationMs: 5, usage: { input_tokens: 1, output_tokens: 1 } });

  assert.equal(calls.filter((call) => call[0] === "postMessage").length, 0);
  assert.equal(calls.filter((call) => call[0] === "update").length, 0);
  assert.deepEqual(planUpdates(calls).map((chunk) => chunk.title), ["Run checks", "Verify checks", "Verify checks"]);
  const reportRows = terminalTaskUpdates(calls).filter((task) => task.id === "report-tests");
  assert.equal(reportRows.length, 1, "the terminal toolbox should contain one stable row per progress-report step");
  assert.equal(reportRows[0].status, "complete");
  assert.equal("output" in reportRows[0], false, "the seal must not append the output the live chunk already carried");
  assert.equal(renderedRows(calls).get("report-tests").output, "Passed.",
    "the finished card renders the stage output exactly once");
  assert.ok(terminalTaskUpdates(calls).some((task) => /Bash/.test(task.title)));
  assert.ok(calls.some((call) => call[0] === "append" && /Checks passed/.test(call[1]?.markdown_text || "")));
  assert.ok(calls.some((call) => call[0] === "stopStream"));
});

test("progress-report revisions remove stale rich fields from the terminal toolbox row", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async (payload) => calls.push(["postMessage", payload]), update: async () => {} },
  };
  const progress = startProgress("stream", client, cardChannel(), "111.222", { authorId: "U1", teamId: "T1" });
  await cardReady();

  progress.onEvent({
    kind: "report_progress",
    title: "Run checks",
    steps: [{
      id: "tests",
      title: "Run tests",
      status: "in_progress",
      details: "Full repository suite.",
      output: "Running.",
      sources: [{ url: "https://example.com/build", text: "Build" }],
    }],
  });
  progress.onEvent({
    kind: "report_progress",
    title: "Run checks",
    steps: [{ id: "tests", title: "Run tests", status: "complete", details: "", output: "Passed.", sources: [] }],
  });
  progress.onEvent({ kind: "tool_use", name: "Bash", target: "npm test" });
  progress.onDelta("Checks passed.");
  await progress.finalize({ content: "Checks passed.", durationMs: 5, usage: { input_tokens: 1, output_tokens: 1 } });

  assert.equal(calls.filter((call) => call[0] === "postMessage").length, 0,
    "progress-report revisions should remain in the answer stream");
  assert.equal(calls.filter((call) => call[0] === "update").length, 0);
  const row = terminalTaskUpdates(calls).find((task) => task.id === "report-tests");
  assert.deepEqual(row, {
    type: "task_update",
    id: "report-tests",
    title: "Run tests",
    status: "complete",
  }, "the authoritative snapshot drops details/sources it no longer contains and never repeats a delivered output");
  assert.equal(renderedRows(calls).get("report-tests").output, "Running.Passed.",
    "each authoritative output is appended once — the revision, never the seal, changes what the row shows");
  assert.ok(terminalTaskUpdates(calls).some((task) => /Bash/.test(task.title)));
  assert.ok(calls.some((call) => call[0] === "append" && /Checks passed/.test(call[1]?.markdown_text || "")));
  assert.ok(calls.some((call) => call[0] === "stopStream"));
});

test("stopping a run drains progress-report chunks then seals only its active step as interrupted", async () => {
  const calls = [];
  let releaseAppend;
  const appendGate = new Promise((resolve) => { releaseAppend = resolve; });
  let gated = false;
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => {
      calls.push(["append", payload]);
      if (!gated && payload?.chunks?.some((chunk) => chunk.type === "plan_update")) {
        gated = true;
        await appendGate;
      }
    },
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: async () => {},
    chatStream: () => streamer,
    chat: { postMessage: async (payload) => calls.push(["postMessage", payload]), update: async () => {} },
  };
  const progress = startProgress("stream", client, "C1", "111.222", { authorId: "U1", teamId: "T1" });

  progress.onEvent({
    kind: "report_progress",
    title: "Prepare release",
    steps: [
      { id: "done", title: "Build", status: "complete", details: "", output: "Built.", sources: [] },
      { id: "active", title: "Deploy", status: "in_progress", details: "Production deploy.", output: "", sources: [] },
      { id: "later", title: "Verify", status: "pending", details: "", output: "", sources: [] },
    ],
  });
  const stopping = progress.stop();
  let stopResolved = false;
  stopping.then(() => { stopResolved = true; });
  await Promise.resolve();
  assert.equal(stopResolved, false, "stop must wait for queued progress-report chunks");
  releaseAppend();
  await stopping;

  assert.equal(calls.filter((call) => call[0] === "postMessage").length, 0);
  assert.equal(calls.filter((call) => call[0] === "update").length, 0);
  assert.equal(calls.at(-1)[0], "stopStream", "the terminal toolbox snapshot closes the one stream");
  const tasks = terminalTaskUpdates(calls).filter((task) => task.id.startsWith("report-"));
  // Terminal, not `error`: Slack paints the whole card's header from the aggregate row statuses,
  // so flagging a user-requested stop as an error would render "Something went wrong" over a turn
  // that did exactly what was asked. The interruption is carried by the row's own title/output.
  assert.deepEqual(tasks.map((task) => task.status), ["complete", "complete", "pending"]);
  assert.match(tasks[1].title, /^⚠️ /, "the interrupted step stays visually distinct from a clean finish");
  const sealed = renderedRows(calls);
  assert.match(sealed.get("report-active").output, /interrupt/i);
  assert.equal(sealed.get("report-done").output, "Built.",
    "a completed output is preserved and rendered exactly once, not repeated by the seal");
  assert.equal("output" in tasks[0], false, "the seal must not append an output the live chunk already carried");

  const appendsBeforeLateEvent = calls.filter((call) => call[0] === "append").length;
  progress.onEvent({
    kind: "report_progress",
    title: "Prepare release",
    steps: [
      { id: "done", title: "Build", status: "complete", details: "", output: "Built.", sources: [] },
      { id: "active", title: "Deploy", status: "complete", details: "Production deploy.", output: "Deployed.", sources: [] },
      { id: "later", title: "Verify", status: "in_progress", details: "", output: "", sources: [] },
    ],
  });
  await progress.stop();
  assert.equal(calls.filter((call) => call[0] === "append").length, appendsBeforeLateEvent,
    "a late snapshot cannot overwrite the forced interruption state");
  assert.equal(calls.filter((call) => call[0] === "stopStream").length, 1, "stop is terminal and idempotent");
});

test("finalize closes in-stream progress-report intake without changing declared statuses", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: async () => {},
    chatStream: () => streamer,
    chat: {
      postMessage: async (payload) => {
        calls.push(["postMessage", payload]);
        return { ts: "1720000000.000200" };
      },
      update: async (payload) => calls.push(["update", payload]),
    },
  };
  const progress = startProgress("stream", client, "C1", "111.222", { authorId: "U1", teamId: "T1" });

  progress.onEvent({
    kind: "report_progress",
    title: "Prepare release",
    steps: [{ id: "ship", title: "Ship", status: "pending", details: "", output: "", sources: [] }],
  });
  progress.onDelta("Done.");
  await progress.finalize({ content: "Done.", durationMs: 5, usage: { input_tokens: 1, output_tokens: 1 } });
  progress.onEvent({
    kind: "report_progress",
    title: "Prepare release",
    steps: [{ id: "ship", title: "Ship", status: "complete", details: "", output: "Done.", sources: [] }],
  });
  await progress.stop();

  assert.equal(calls.filter((call) => call[0] === "postMessage" || call[0] === "update").length, 0,
    "progress-report state must stay inside the answer stream");
  assert.equal(calls.filter((call) => call[0] === "stopStream").length, 2,
    "the separate progress and answer streams both close exactly once");
  assert.equal(terminalTaskUpdates(calls).find((task) => task.id === "report-ship")?.status, "pending",
    "finalize must not invent a terminal task status");
});

test("failed native and classic final delivery interrupts an active in-stream progress report exactly once", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const calls = [];
  let nativeStopAttempts = 0;
  let postAttempts = 0;
  let streamSeq = 0;
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => {
      const id = ++streamSeq;
      return {
        ts: `1720000000.00010${id}`,
        append: async (payload) => calls.push(["append", payload, id]),
        stop: async (payload) => {
          calls.push(["stopStream", payload, id]);
          if (id === 2) {
            nativeStopAttempts += 1;
            throw new Error("native finalization failed");
          }
        },
      };
    },
    chat: {
      postMessage: async (payload) => {
        postAttempts += 1;
        calls.push(["postMessage", payload]);
        throw new Error("classic fallback failed");
      },
      update: async (payload) => calls.push(["update", payload]),
    },
  };
  const progress = startProgress("stream", client, cardChannel(), "111.222", { authorId: "U1", teamId: "T1" });
  await cardReady();

  progress.onEvent({
    kind: "report_progress",
    title: "Prepare release",
    steps: [{ id: "ship", title: "Ship", status: "in_progress", details: "", output: "", sources: [] }],
  });
  t.mock.timers.tick(20_000);
  await new Promise((resolve) => setImmediate(resolve));
  progress.onDelta("Delivery attempted.");
  await assert.rejects(
    progress.finalize({ content: "Delivery attempted.", durationMs: 5, usage: { input_tokens: 1, output_tokens: 1 } }),
    /classic fallback failed/,
  );
  await progress.stop(); // mirrors the outer run error path
  await progress.stop(); // terminal retries remain idempotent

  const reportRows = taskUpdates(calls).filter((task) => task.id === "report-ship");
  const interruptedRows = reportRows.filter((task) => /interrupt/i.test(task.output || ""));
  const interruptedAppends = calls.filter((call) =>
    call[0] === "append" && taskUpdates([call]).some((task) => task.id === "report-ship" && /interrupt/i.test(task.output || "")));
  assert.equal(interruptedAppends.length, 1,
    "the failed final delivery should emit exactly one interrupted progress-report transition");
  assert.ok(interruptedRows.every((row) => row.status === "complete"),
    "the live transition and terminal snapshot both close the row without a card-wide error");
  assert.match(renderedRows(calls).get("report-ship").output, /interrupt/i,
    "the card renders the interruption once, from the live transition rather than the seal");
  assert.equal(nativeStopAttempts, 1, "the outer stop path must not retry native finalization");
  assert.equal(postAttempts, 1, "only one classic fallback attempt should run");
  assert.ok(heartbeatUpdates(calls).length > 0, "precondition — delivery failed after liveness became visible");
  assert.ok(heartbeatUpdates(calls).every((row) => row.status === "complete"),
    "failed final delivery must not strand an in-progress heartbeat");
  const interruptedAppend = calls.findIndex((call) =>
    call[0] === "append" && taskUpdates([call]).some((task) => task.id === "report-ship" && /interrupt/i.test(task.output || "")));
  assert.ok(interruptedAppend > calls.findIndex((call) => call[0] === "stopStream"),
    "the queued interruption chunk drains after final delivery fails");
});

// The liveness heartbeat. Every other row is event-driven, so a turn that goes quiet — long
// reasoning, a working subagent, API backoff under a usage limit — used to leave a frozen card
// indistinguishable from a dead run. Completed heartbeat pulses tick on a timer instead, carrying
// elapsed time and the last thing we saw, and they must NOT appear for a prompt answer.
test("a silent run grows a ticking heartbeat row that names the last activity", async (t) => {
  // Date too: the row dedupes identical titles, so elapsed time has to genuinely advance for a
  // second beat to be emitted at all — which is exactly the property under test.
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };

  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U123", teamId: "T123", dir: null });
  await cardReady();
  progress.onEvent({ kind: "tool_use", name: "Bash", target: "npm test" });

  // Go quiet: no further engine events, only time passing.
  t.mock.timers.tick(20_000);
  t.mock.timers.tick(20_000);
  await new Promise((r) => setImmediate(r));

  const beats = heartbeatUpdates(calls);
  assert.ok(beats.length >= 2, "the row must tick more than once while nothing else happens");
  assert.ok(beats.every((b) => b.status === "complete"), "liveness pulses never leave a task open");
  assert.match(beats[0].title, /Working/);
  assert.ok(beats.at(-1).title.includes("Bash"), "it should name the last activity we saw");
  assert.notEqual(beats[0].title, beats.at(-1).title, "elapsed time must actually advance");
});

test("a run past five minutes rotates completed heartbeat rows and stays visibly live", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };

  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", {
    authorId: "U123",
    teamId: "T123",
  });
  await cardReady();
  progress.onEvent({ kind: "tool_use", name: "Bash", target: "long audit" });

  // Advance in heartbeat-sized steps so this verifies both sides of the four-minute rotation and
  // several visible pulses beyond Slack's observed ~five-minute failure boundary.
  for (let i = 0; i < 16; i += 1) t.mock.timers.tick(20_000);
  await new Promise((resolve) => setImmediate(resolve));

  const beats = heartbeatUpdates(calls);
  assert.deepEqual([...new Set(beats.map((row) => row.id))], ["heartbeat-0", "heartbeat-1"],
    "the heartbeat identity rotates once before it can reach five minutes");
  assert.ok(beats.every((row) => row.status === "complete"),
    "no live heartbeat update is left in progress, including after rotation");
  assert.match(beats.at(-1).title, /5m20s/, "liveness remains visibly fresh beyond five minutes");

  await progress.finalize({ content: "Audit complete." });
  assert.ok(heartbeatUpdates(calls).every((row) => row.status === "complete"));
});

test("a long pre-answer card rolls to a fresh Slack stream before five minutes", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const calls = [];
  const streams = [];
  const client = {
    apiCall: refuseStatus(),
    chatStream: (args) => {
      const id = `stream-${streams.length + 1}`;
      const stream = {
        id,
        ts: `1720000000.00010${streams.length + 1}`,
        append: async (payload) => calls.push(["append", payload, id]),
        stop: async (payload) => calls.push(["stopStream", payload, id]),
      };
      streams.push(stream);
      calls.push(["chatStream", args, id]);
      return stream;
    },
    chat: {
      postMessage: async () => {},
      update: async () => {},
      delete: async (payload) => calls.push(["delete", payload]),
    },
  };

  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", {
    authorId: "U123",
    teamId: "T123",
  });
  await cardReady();
  progress.onEvent({
    kind: "report_progress",
    title: "Long audit run",
    steps: [{ id: "audit", title: "Audit gateway", status: "in_progress", details: "Trace lifecycle.", output: "", sources: [] }],
  });
  progress.onEvent({ kind: "tool_use", id: "read-1", name: "Read", target: "audit.js" });
  progress.onEvent({ kind: "tool_result", id: "read-1", name: "Read", target: "audit.js", status: "completed" });
  progress.onEvent({ kind: "tool_use", name: "Bash", target: "long audit" });
  await new Promise((resolve) => setImmediate(resolve));

  // The 20-second liveness tick first observes the 4.5-minute rollover threshold at 4m40s.
  for (let i = 0; i < 14; i += 1) t.mock.timers.tick(20_000);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(streams.length, 2, "the old message must not remain in streaming state for five minutes");
  const retired = calls.find((call) => call[0] === "stopStream" && call[2] === "stream-1");
  assert.equal(retired?.[1]?.markdown_text, undefined,
    "the retired progress message contains task chunks only, never answer text");
  assert.equal(retired?.[1]?.chunks?.find((chunk) => chunk.type === "plan_update")?.title, "Long audit run",
    "the retired message must retain its semantic progress-report title");
  assert.equal(retired?.[1]?.chunks?.find((chunk) => chunk.id === "report-audit")?.status, "complete",
    "the retired progress-report step must not leave an abandoned spinner");
  const retiredTool = retired?.[1]?.chunks?.find((chunk) =>
    chunk.type === "task_update" && /long audit/.test(chunk.title));
  assert.equal(retiredTool?.status, "complete",
    "the retired message must keep a terminal toolbox instead of an abandoned spinner");
  const successorTool = calls
    .filter((call) => call[0] === "append" && call[2] === "stream-2")
    .flatMap((call) => call[1]?.chunks || [])
    .find((chunk) => chunk.type === "task_update" && /long audit/.test(chunk.title));
  assert.equal(successorTool?.status, "in_progress",
    "the successor card should resume the task that is still running");
  const successorChunks = calls
    .filter((call) => call[0] === "append" && call[2] === "stream-2")
    .flatMap((call) => call[1]?.chunks || []);
  assert.equal(successorChunks.find((chunk) => chunk.type === "plan_update")?.title, "Long audit run");
  assert.equal(successorChunks.find((chunk) => /Read\(audit\.js\)/.test(chunk.title))?.status, "complete",
    "the replacement toolbox must inherit completed history, not only still-active rows");
  assert.equal(successorChunks.find((chunk) => chunk.id === "report-audit")?.status, "in_progress",
    "the successor toolbox should resume the live semantic progress-report step");
  const firstDelete = calls.findIndex((call) => call[0] === "delete" && call[1].ts === streams[0].ts);
  const successorDurable = calls.findIndex((call) => call[0] === "append" && call[2] === "stream-2");
  assert.ok(firstDelete > successorDurable,
    "the retired message may be removed only after its full replacement is durable");

  // The safeguard is periodic, not a one-shot escape hatch: an hour-long run keeps every
  // individual Slack message below the same boundary.
  for (let i = 0; i < 14; i += 1) t.mock.timers.tick(20_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(streams.length, 3, "the successor must roll again if the run remains active");
  const secondRetired = calls.find((call) => call[0] === "stopStream" && call[2] === "stream-2");
  assert.equal(secondRetired?.[1]?.chunks?.find((chunk) => /long audit/.test(chunk.title))?.status, "complete",
    "every rollover must leave its own durable terminal toolbox");
  assert.deepEqual(
    calls.filter((call) => call[0] === "delete").map((call) => call[1].ts),
    [streams[0].ts, streams[1].ts],
    "each superseded copy should disappear so one compiled reply remains visible",
  );

  progress.onDelta("Audit complete.");
  await progress.finalize({ content: "Audit complete." });
  assert.equal(calls.filter((call) => call[0] === "stopStream" && call[2] === "stream-1").length, 1);
  assert.equal(calls.filter((call) => call[0] === "stopStream" && call[2] === "stream-3").length, 1,
    "finalization closes the current progress-card successor");
  assert.equal(calls.filter((call) => call[0] === "stopStream" && call[2] === "stream-4").length, 1,
    "final delivery closes the separate answer stream");
});

test("a long streamed answer also rolls before its message reaches five minutes", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const calls = [];
  const streams = [];
  const client = {
    apiCall: async () => {}, // assistant thread: persistent toolbox plus temporary status
    chatStream: (args) => {
      const id = `stream-${streams.length + 1}`;
      const stream = {
        id,
        ts: `1720000000.00020${streams.length + 1}`,
        append: async (payload) => calls.push(["append", payload, id]),
        stop: async (payload) => calls.push(["stopStream", payload, id]),
      };
      streams.push(stream);
      calls.push(["chatStream", args, id]);
      return stream;
    },
    chat: {
      postMessage: async () => {},
      update: async () => {},
      delete: async (payload) => calls.push(["delete", payload]),
    },
  };

  const progress = startProgress("stream", client, "C_ASSIST_LONG_ANSWER", "1720000000.000000", {
    authorId: "U123",
    teamId: "T123",
  });
  const answerStart = `\`\`\`js\n${"A".repeat(300)}`;
  progress.onDelta(answerStart);
  await new Promise((resolve) => setImmediate(resolve));

  for (let i = 0; i < 14; i += 1) t.mock.timers.tick(20_000);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(streams.length, 2,
    "answer text must not pin one native stream past Slack's client-side age limit");
  const retiredText = calls.find((call) => call[0] === "stopStream" && call[2] === "stream-1")?.[1]?.markdown_text || "";
  assert.match(retiredText, /refreshing|replaced below/i);
  assert.match(retiredText, /```\n\n_⏳/, "rollover must close an open code fence before its marker");
  const successorText = calls.find((call) => call[0] === "append" && call[2] === "stream-2")?.[1]?.markdown_text || "";
  assert.equal(successorText, answerStart,
    "the replacement must carry the full compiled answer without continuation scaffolding");
  assert.equal(calls.find((call) => call[0] === "delete")?.[1]?.ts, streams[0].ts,
    "the split predecessor should disappear once the compiled replacement exists");

  const answerEnd = "\n```\nFinal sentence.";
  progress.onDelta(answerEnd);
  await progress.finalize({ content: `${answerStart}${answerEnd}` });
  assert.ok(calls.some((call) => call[0] === "append" && call[2] === "stream-2" && /Final sentence/.test(call[1]?.markdown_text || "")));
  assert.equal(calls.filter((call) => call[0] === "stopStream" && call[2] === "stream-2").length, 1);
});

test("a failed rollover cleanup keeps both durable copies without losing the authoritative answer", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const calls = [];
  const warnings = [];
  t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
  const streams = [];
  const client = {
    apiCall: async () => {},
    chatStream: () => {
      const id = `stream-${streams.length + 1}`;
      const stream = {
        id,
        ts: `1720000000.00040${streams.length + 1}`,
        append: async (payload) => calls.push(["append", payload, id]),
        stop: async (payload) => calls.push(["stopStream", payload, id]),
      };
      streams.push(stream);
      return stream;
    },
    chat: {
      postMessage: async () => {},
      update: async () => {},
      delete: async () => { throw Object.assign(new Error("cannot delete secret payload"), { data: { error: "cant_delete_message" } }); },
    },
  };
  const progress = startProgress("stream", client, "C_DELETE_FAIL", "1720000000.000000", {
    authorId: "U123",
    teamId: "T123",
  });
  progress.onDelta("A".repeat(300));
  await cardReady();

  for (let i = 0; i < 14; i += 1) t.mock.timers.tick(20_000);
  await cardReady();

  assert.equal(streams.length, 2, "cleanup failure must not prevent a fresh safe-age stream");
  assert.equal(
    calls.find((call) => call[0] === "append" && call[2] === "stream-2")?.[1]?.markdown_text,
    "A".repeat(300),
    "the successor remains the complete authoritative copy",
  );
  assert.ok(warnings.some((warning) => /cleanup.*cant_delete_message/.test(warning)));
  assert.ok(warnings.every((warning) => !/secret payload/.test(warning)), "cleanup diagnostics must stay sanitized");

  await progress.finalize({ content: "A".repeat(300) });
  assert.equal(calls.filter((call) => call[0] === "stopStream" && call[2] === "stream-2").length, 1,
    "the replacement must still finalize normally");
});

test("a successor that cannot be seeded falls back to one complete classic answer", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const calls = [];
  const warnings = [];
  t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
  const streams = [];
  const client = {
    apiCall: async () => {},
    chatStream: () => {
      const id = `stream-${streams.length + 1}`;
      const stream = {
        id,
        ts: `1720000000.00050${streams.length + 1}`,
        append: async (payload) => {
          calls.push(["append", payload, id]);
          if (id === "stream-2") {
            throw Object.assign(new Error("do not log private answer"), { data: { error: "seed_failed" } });
          }
        },
        stop: async (payload) => calls.push(["stopStream", payload, id]),
      };
      streams.push(stream);
      return stream;
    },
    chat: {
      postMessage: async (payload) => {
        calls.push(["postMessage", payload]);
        return { ts: "1720000000.000599" };
      },
      update: async () => {},
      delete: async (payload) => calls.push(["delete", payload]),
    },
  };
  const progress = startProgress("stream", client, "C_SEED_FAIL", "1720000000.000000");
  const fullAnswer = `${"A".repeat(300)} — safely complete`;
  progress.onDelta("A".repeat(300));
  await cardReady();

  for (let i = 0; i < 14; i += 1) t.mock.timers.tick(20_000);
  await cardReady();

  assert.equal(streams.length, 2, "the rollover should attempt a fresh safe-age stream");
  assert.equal(calls.filter((call) => call[0] === "delete").length, 0,
    "the predecessor must remain until its replacement is durable");
  assert.ok(warnings.some((warning) => /rollover.*seed_failed/.test(warning)));
  assert.ok(warnings.every((warning) => !/private answer/.test(warning)), "rollover diagnostics stay sanitized");

  await progress.finalize({ content: fullAnswer });
  const fallback = calls.find((call) => call[0] === "postMessage");
  assert.ok(fallback?.[1]?.text?.startsWith(fullAnswer),
    "finalization must deliver the complete authoritative answer through the classic fallback");
  assert.equal(calls.filter((call) => call[0] === "stopStream" && call[2] === "stream-2").length, 0,
    "a broken empty successor must not be treated as a successful native reply");
});

test("the rollover age starts when Slack creates the message, not when chatStream is constructed", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const calls = [];
  const streams = [];
  const client = {
    apiCall: async () => {},
    chatStream: () => {
      const id = `stream-${streams.length + 1}`;
      const stream = {
        id,
        ts: undefined,
        append: async (payload) => {
          stream.ts ??= `1720000000.00030${streams.length + 1}`;
          calls.push(["append", payload, id]);
        },
        stop: async (payload) => calls.push(["stopStream", payload, id]),
      };
      streams.push(stream);
      return stream;
    },
    chat: { postMessage: async () => {}, update: async () => {} },
  };
  const progress = startProgress("stream", client, "C_ASSIST_LATE_START", "1720000000.000000", {
    authorId: "U123",
    teamId: "T123",
  });

  // Before answer text exists, only the independently live progress stream may be created/rolled.
  for (let i = 0; i < 16; i += 1) t.mock.timers.tick(20_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.some((call) => call[0] === "append" && call[1]?.markdown_text), false,
    "progress activity must not create a fake answer message");

  progress.onDelta("B".repeat(300));
  await new Promise((resolve) => setImmediate(resolve));
  const answerStreamId = calls.find((call) => call[0] === "append" && call[1]?.markdown_text)?.[2];
  assert.ok(answerStreamId, "the first text delta creates the answer stream lazily");
  for (let i = 0; i < 13; i += 1) t.mock.timers.tick(20_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.some((call) => call[0] === "stopStream" && call[2] === answerStreamId), false,
    "the progress stream's earlier age must not count toward the answer message");

  t.mock.timers.tick(20_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(calls.some((call) => call[0] === "stopStream" && call[2] === answerStreamId),
    "the answer rolls once its own age reaches the threshold");
  await progress.finalize({ content: "B".repeat(300) });
});

test("an abrupt restart cannot strand a heartbeat task because every pulse is terminal", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const calls = [];
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => ({
      ts: "1720000000.000100",
      append: async (payload) => calls.push(["append", payload]),
      stop: async (payload) => calls.push(["stopStream", payload]),
    }),
    chat: { postMessage: async () => {}, update: async () => {} },
  };

  startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U123", teamId: "T123" });
  await cardReady();
  t.mock.timers.tick(20_000);
  await new Promise((resolve) => setImmediate(resolve));

  // Intentionally do not call finalize()/stop(): this models the cleanup hook never running
  // because the daemon process vanished during a restart.
  const beats = heartbeatUpdates(calls);
  assert.equal(beats.length, 1);
  assert.equal(beats[0].status, "complete");
  assert.equal(taskUpdates(calls).some((row) => row.id.startsWith("heartbeat-") && row.status === "in_progress"), false);
});

test("a run that answers promptly never shows a heartbeat row", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };

  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U123", teamId: "T123", dir: null });
  await cardReady();
  progress.onDelta("Quick answer.");
  await progress.finalize({ content: "Quick answer." });

  assert.equal(heartbeatUpdates(calls).length, 0);
});

// A quiet engine is the case that used to look identical to a dead one. The watchdog now reports
// it instead of killing the turn, and the report has to reach the user — otherwise the run is
// still invisible and the whole change is pointless.
test("an engine going quiet is surfaced in the assistant status", async () => {
  const statuses = [];
  const client = {
    apiCall: async (method, payload) => {
      if (method === "assistant.threads.setStatus") statuses.push(payload.status);
    },
    chatStream: () => ({ ts: "1720000000.000100", append: async () => {}, stop: async () => {} }),
    chat: { postMessage: async () => {}, update: async () => {} },
  };

  const progress = startProgress("stream", client, "C_ASSIST_QUIET", "1720000000.000000", { authorId: "U123", teamId: "T123", dir: null });
  progress.onEvent({ kind: "quiet", silentMs: 11 * 60_000, source: "warm" });
  await new Promise((r) => setImmediate(r));

  assert.ok(
    statuses.some((s) => /waiting/i.test(s) && s.includes("11m")),
    "the assistant status should say we are waiting and for how long",
  );
});

test("in a channel thread an engine going quiet immediately refreshes the heartbeat row", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };

  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U123", teamId: "T123", dir: null });
  await cardReady();
  progress.onEvent({ kind: "quiet", silentMs: 11 * 60_000, source: "warm" });
  await new Promise((r) => setImmediate(r));

  const beats = heartbeatUpdates(calls);
  assert.equal(beats.length, 1, "a quiet report should immediately refresh the row, not wait for the next tick");
  assert.match(beats[0].title, /no output for 11m/);
  assert.match(beats[0].title, /still connected/);
});

// Silence with the harness still logging is a different situation from silence with nothing at
// all, and the difference is exactly what tells a user "it is retrying" rather than "it is
// thinking". The watchdog now knows which one it is; the row has to say so.
test("a quiet stretch says whether the harness is still logging", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };

  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U123", teamId: "T123", dir: null });
  await cardReady();
  progress.onEvent({ kind: "quiet", silentMs: 11 * 60_000, livenessMs: 2_000, source: "codex" });
  await new Promise((r) => setImmediate(r));

  const beats = heartbeatUpdates(calls);
  assert.match(beats.at(-1).title, /no output for 11m/);
  assert.match(beats.at(-1).title, /still logging/);

  progress.onEvent({ kind: "quiet", silentMs: 12 * 60_000, livenessMs: null, source: "codex" });
  await new Promise((r) => setImmediate(r));
  assert.match(heartbeatUpdates(calls).at(-1).title, /still connected/, "no stderr at all is the ordinary quiet case");
});

// A turn can stall BEFORE its first token, where "quiet" has not fired yet and the row still says
// "starting". The harness usually knows why (retry, backoff, sign-in) and says so on stderr; that
// note is the difference between a run that looks dead and one that explains itself.
test("a harness diagnostic replaces 'starting' on the heartbeat row", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };

  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U123", teamId: "T123", dir: null });
  await cardReady();
  progress.onEvent({ kind: "engine_note", source: "codex", text: "ERROR: not logged in. Run `codex login` to authenticate." });
  await new Promise((r) => setImmediate(r));

  const beats = heartbeatUpdates(calls);
  assert.equal(beats.length, 1, "a diagnostic should refresh the row immediately");
  assert.match(beats[0].title, /not logged in/);
  assert.doesNotMatch(beats[0].title, /starting/);
});

test("a harness diagnostic is surfaced in the assistant status too", async () => {
  const statuses = [];
  const client = {
    apiCall: async (method, payload) => {
      if (method === "assistant.threads.setStatus") statuses.push(payload.status);
    },
    chatStream: () => ({ ts: "1720000000.000100", append: async () => {}, stop: async () => {} }),
    chat: { postMessage: async () => {}, update: async () => {} },
  };

  const progress = startProgress("stream", client, "C_ASSIST_NOTE", "1720000000.000000", { authorId: "U123", teamId: "T123", dir: null });
  progress.onEvent({ kind: "engine_note", source: "codex", text: "token refresh failed" });
  await new Promise((r) => setImmediate(r));

  assert.ok(statuses.some((s) => /token refresh failed/.test(s)), "the assistant status should name the problem");
});

// Subagents produce the longest silent stretches in a turn: the parent emits nothing at all while
// a child works, so "last event" alone would report something stale and misleading. The row has
// to say what is actually happening — that N children are still running.
test("the heartbeat reports running subagents, and stops once they finish", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };

  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U1", teamId: "T1", dir: null });
  await cardReady();
  progress.onEvent({ kind: "agent_activity", id: "a1", name: "explorer", status: "running" });
  progress.onEvent({ kind: "agent_activity", id: "a2", name: "auditor", status: "running" });
  t.mock.timers.tick(20_000);
  await new Promise((r) => setImmediate(r));

  let beats = heartbeatUpdates(calls);
  assert.match(beats.at(-1).title, /2 subagents running/);

  progress.onEvent({ kind: "agent_activity", id: "a1", name: "explorer", status: "completed" });
  t.mock.timers.tick(20_000);
  await new Promise((r) => setImmediate(r));
  beats = heartbeatUpdates(calls);
  assert.match(beats.at(-1).title, /1 subagent running/);

  progress.onEvent({ kind: "agent_activity", id: "a2", name: "auditor", status: "completed" });
  t.mock.timers.tick(20_000);
  await new Promise((r) => setImmediate(r));
  beats = heartbeatUpdates(calls);
  assert.ok(!/subagent[s]? running/.test(beats.at(-1).title), "finished agents must stop being counted");
});

// QA SLK-203 (Codex): two named children, file_two finishes while file_one and the parent still run.
// A recorded Codex sequence, mapped by the real stdout mapper: the spawn items open each row under
// the CALL id with the child's thread id as an alias, and the completion arrives under the THREAD
// id alone (a `wait` item's agents_states, and the runner's own rollout poll, codex.js
// announceChildAgents). The row closed on its alias already; the heartbeat used to count by the
// raw id, so it kept saying "2 subagents running" until the parent ended. Both now close live.
const SLK203_CODEX_RECORDING = [
  { type: "item.completed", item: { type: "collab_tool_call", id: "call_spawn_one", tool: "spawn_agent", status: "completed",
    receiver_thread_ids: ["019a-thread-one"], agents_states: { "019a-thread-one": { status: "pending_init" } },
    arguments: JSON.stringify({ task_name: "file_one" }) } },
  { type: "item.completed", item: { type: "collab_tool_call", id: "call_spawn_two", tool: "spawn_agent", status: "completed",
    receiver_thread_ids: ["019a-thread-two"], agents_states: { "019a-thread-two": { status: "pending_init" } },
    arguments: JSON.stringify({ task_name: "file_two" }) } },
  { type: "item.started", item: { type: "collab_tool_call", id: "call_wait", tool: "wait", status: "in_progress",
    receiver_thread_ids: ["019a-thread-one", "019a-thread-two"], agents_states: {} } },
  // file_two finished first: the wait returns with ITS state only.
  { type: "item.completed", item: { type: "collab_tool_call", id: "call_wait", tool: "wait", status: "completed",
    receiver_thread_ids: ["019a-thread-one", "019a-thread-two"], agents_states: { "019a-thread-two": { status: "completed", message: "beta" } } } },
];
const slk203Events = () => SLK203_CODEX_RECORDING.flatMap((line) => {
  const mapped = progressFromCodexEvent(line);
  return mapped ? [mapped.event, ...(mapped.events || [])].filter(Boolean) : [];
});
// What the runner's rollout poll emits for the same child (multi-agent v2, where stdout names no
// child at all): its own thread id, with its own elapsed time and tokens.
const SLK203_POLL_CLOSE = { kind: "agent_activity", id: "019a-thread-two", engine: "codex", name: "file_two", status: "completed", elapsedMs: 12_000, tokens: 6_010 };

test("SLK-203 Codex: a child that finishes first closes its row and leaves the heartbeat count while the parent runs", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = { apiCall: refuseStatus(), chatStream: () => streamer, chat: { postMessage: async () => {}, update: async () => {} } };
  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U1", teamId: "T1", dir: null });
  await cardReady();
  const events = slk203Events();
  const opening = events.slice(0, 2);
  assert.deepEqual(opening.map((event) => [event.id, event.name, event.status, event.aliasIds]), [
    ["call_spawn_one", "file_one", "running", ["019a-thread-one"]],
    ["call_spawn_two", "file_two", "running", ["019a-thread-two"]],
  ], "the recording opens two named rows under their call ids");
  for (const event of opening) progress.onEvent(event);
  t.mock.timers.tick(20_000);
  await new Promise((r) => setImmediate(r));
  assert.match(heartbeatUpdates(calls).at(-1).title, /2 subagents running/);

  for (const event of events.slice(2)) progress.onEvent(event);
  progress.onEvent(SLK203_POLL_CLOSE);
  t.mock.timers.tick(20_000);
  await new Promise((r) => setImmediate(r));
  const rows = [...renderedRows(calls).values()].filter((row) => !row.id.startsWith("heartbeat-"));
  assert.equal(rows.find((row) => /file_two/.test(row.title)).status, "complete", "file_two's row closed on its own completion");
  assert.equal(rows.find((row) => /file_one/.test(row.title)).status, "in_progress", "file_one keeps its spinner");
  assert.equal(rows.filter((row) => /file_(one|two)/.test(row.title)).length, 2, "the thread-id completion reused the call-id row");
  assert.match(heartbeatUpdates(calls).at(-1).title, /1 subagent running/, "the heartbeat no longer counts the finished child");

  progress.onEvent({ kind: "agent_activity", id: "019a-thread-one", engine: "codex", name: "file_one", status: "completed", elapsedMs: 14_000, tokens: 4_010 });
  t.mock.timers.tick(20_000);
  await new Promise((r) => setImmediate(r));
  assert.doesNotMatch(heartbeatUpdates(calls).at(-1).title, /subagents? running/);
});

// Teams proves liveness with its typing indicator only (no status text); Google Chat edits the same
// count into its placeholder through the shared conversation progress.
test("SLK-203 Codex: the Google Chat heartbeat counts the same recording the same way", async (t) => {
  const { createConversationProgress } = await import("../src/platforms/conversation-progress.js");
  const { platformOr } = await import("../src/platforms/registry.js");
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  for (const platform of ["googlechat"]) {
    const edits = [];
    const progress = createConversationProgress({ adapter: platformOr(platform), message: { rawConversationId: "wire" },
      placeholder: { messageId: "1" }, connector: { edit: async (body) => edits.push(body) } });
    const events = slk203Events();
    for (const event of events.slice(0, 2)) progress.event(event);
    t.mock.timers.tick(30_000); await flush();
    assert.match(edits.at(-1).text, /2 subagent\(s\) running/, platform);
    for (const event of events.slice(2)) progress.event(event);
    progress.event(SLK203_POLL_CLOSE);
    t.mock.timers.tick(30_000); await flush();
    assert.match(edits.at(-1).text, /1 subagent\(s\) running/, `${platform}: the finished child stops counting`);
    await progress.stop();
  }
});

// Slack renders a card with an open task as FAILED at stream end. Heartbeat pulses are already
// terminal, and a normal close additionally relabels the latest one for clarity.
test("a finished run leaves the latest heartbeat pulse complete", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };

  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U1", teamId: "T1", dir: null });
  await cardReady();
  progress.onEvent({ kind: "tool_use", name: "Bash", target: "npm test" });
  t.mock.timers.tick(20_000); // long enough to grow the row
  await new Promise((r) => setImmediate(r));
  assert.equal(heartbeatUpdates(calls).length, 1, "precondition — the row exists");

  progress.onDelta("All done.");
  await progress.finalize({ content: "All done." });

  const beats = heartbeatUpdates(calls);
  assert.equal(beats.at(-1).status, "complete", "the terminal relabel must not reopen the pulse");
});

test("a stopped run also closes the heartbeat row", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };

  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U1", teamId: "T1", dir: null });
  await cardReady();
  progress.onEvent({ kind: "tool_use", name: "Bash", target: "x" });
  t.mock.timers.tick(20_000);
  await new Promise((r) => setImmediate(r));

  await progress.stop();
  const beats = heartbeatUpdates(calls);
  assert.equal(beats.at(-1).status, "complete");
  assert.match(beats.at(-1).title, /Stopped/);
});

test("a run with steps does not append a toolbox recap line", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = { apiCall: refuseStatus(), chatStream: () => streamer, chat: { postMessage: async () => {}, update: async () => {} } };

  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U1", teamId: "T1", dir: null });
  await cardReady();
  progress.onEvent({ kind: "tool_use", name: "Bash", target: "npm test" });
  progress.onEvent({ kind: "tool_use", name: "Read", target: "a.js" });
  progress.onDelta("Answer text.");
  await progress.finalize({ content: "Answer text." });

  const texts = calls.filter((c) => c[0] === "append" && c[1]?.markdown_text).map((c) => c[1].markdown_text);
  assert.equal(texts.some((text) => /details in the card above/i.test(text)), false);
  assert.equal(texts.some((text) => /🧰/.test(text)), false);
});

test("a plain answer with no steps gets no toolbox recap line", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = { apiCall: refuseStatus(), chatStream: () => streamer, chat: { postMessage: async () => {}, update: async () => {} } };

  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U1", teamId: "T1", dir: null });
  await cardReady();
  progress.onDelta("Just an answer.");
  await progress.finalize({ content: "Just an answer." });

  const texts = calls.filter((c) => c[0] === "append" && c[1]?.markdown_text).map((c) => c[1].markdown_text);
  assert.ok(!texts.some((text) => /details in the card above/i.test(text)), "a plain reply shouldn't carry run bookkeeping");
});

// CMD-207: a stopped run posted its full answer, unmarked, beneath the "🛑 Stopped." card. The
// answer message is created LAZILY by the first append that flushes, so deltas still queued behind
// Slack rate-limit back-pressure were created and posted by the stop path's own chain drain.
test("a stop before anything flushes creates no answer message at all", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: (payload) => {
      calls.push(["chatStream", payload]);
      return streamer;
    },
    chat: { postMessage: async (payload) => calls.push(["postMessage", payload]), update: async () => {} },
  };

  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U1", teamId: "T1", dir: null });
  // Queue the whole answer WITHOUT draining: this is the back-pressure case — Slack has not
  // accepted a single append when the user stops the run.
  progress.onDelta("The answer the user stopped");
  progress.onDelta(" before any of it was posted.");
  await progress.stop();

  const answerText = calls
    .filter((call) => (call[0] === "append" || call[0] === "stopStream") && typeof call[1]?.markdown_text === "string")
    .map((call) => call[1].markdown_text)
    .join("");
  assert.equal(answerText, "", "a stopped run must not post the buffered answer under the stop card");
  assert.equal(calls.some((call) => call[0] === "chatStream"), false, "no answer message may be created by the stop path");
  assert.equal(calls.some((call) => call[0] === "postMessage"), false, "and no classic fallback may deliver it either");
});

// The other half of CMD-207: the run's own finalize() racing the stop. Whatever already reached
// Slack stays (and is marked partial); the rest of the answer must not arrive afterwards.
test("a finalize after a stop is suppressed, and the partial text that landed says so", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: (payload) => {
      calls.push(["chatStream", payload]);
      return streamer;
    },
    chat: { postMessage: async (payload) => calls.push(["postMessage", payload]), update: async () => {} },
  };

  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U1", teamId: "T1", dir: null });
  progress.onDelta("Half the answer");
  await cardReady();
  assert.ok(calls.some((call) => call[0] === "append" && /Half the answer/.test(call[1]?.markdown_text || "")),
    "precondition — the first half really reached Slack");

  await progress.stop();
  await progress.finalize({ content: "Half the answer and the rest of it.", durationMs: 5, usage: { input_tokens: 1, output_tokens: 1 } });

  const written = calls
    .filter((call) => (call[0] === "append" || call[0] === "stopStream") && typeof call[1]?.markdown_text === "string")
    .map((call) => call[1].markdown_text)
    .join("");
  assert.equal(/and the rest of it/.test(written), false, "the finalize must not deliver the answer the stop cut off");
  assert.equal(calls.some((call) => call[0] === "postMessage"), false, "nor may the classic fallback deliver it");
  assert.match(written, /Stopped — partial answer/, "truncated text must never read as a finished answer");
  assert.equal(calls.filter((call) => call[0] === "stopStream").length, 1, "the answer stream closes exactly once");
});

// SLK-204. A model that writes one preamble sentence ("Let me check the tests first…") before its
// first tool call used to lose its whole toolbox: the answer-started guard latched the card OFF
// for the rest of the turn, so every later tool, failed tool and subagent row was dropped. Only
// the content-free liveness pulse is worth suppressing once the answer is under way.
test("a preamble sentence before the first tool call still opens the toolbox", async () => {
  const calls = [];
  let sequence = 0;
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => {
      const id = `stream-${++sequence}`;
      const stream = {
        id,
        ts: undefined,
        append: async (payload) => {
          stream.ts ??= `111.22${sequence}`;
          calls.push(["append", payload, id]);
        },
        stop: async (payload) => calls.push(["stopStream", payload, id]),
      };
      return stream;
    },
    chat: { postMessage: async (payload) => calls.push(["postMessage", payload]), update: async () => {} },
  };
  const progress = startProgress("stream", client, cardChannel(), "111.222", { authorId: "U1", teamId: "T1" });
  await cardReady();

  progress.onDelta("Let me check the tests first. ");
  progress.onEvent({ kind: "tool_use", id: "t1", name: "Bash", target: "npm test" });
  progress.onEvent({ kind: "tool_result", id: "t1", name: "Bash", target: "npm test", status: "failed" });
  progress.onEvent({ kind: "agent_activity", id: "a1", name: "reviewer", description: "review the diff", status: "running" });
  progress.onEvent({ kind: "agent_activity", id: "a1", status: "completed" });
  progress.onDelta("They pass now.");
  await progress.finalize({ content: "Let me check the tests first. They pass now." });

  const rows = [...renderedRows(calls).values()];
  const bash = rows.find((row) => /Bash\(npm test\)/.test(row.title));
  assert.ok(bash, "a tool that runs after the first answer delta must still get its toolbox row");
  assert.equal(bash.status, "complete", "the row still closes terminally");
  assert.match(bash.title, /^⚠️ .* · failed$/, "a failed tool keeps its own failure label");
  assert.ok(rows.some((row) => /🤖 reviewer/.test(row.title)), "subagent rows are not dropped either");
  assert.equal(calls.some((call) => call[0] === "postMessage"), false, "the toolbox stays inside the streams");
  // The card is its own message, so a card opened after the answer began simply lands beneath it —
  // that is strictly better than losing every row for the rest of the turn.
  const cardWrites = calls.filter((call) => call[0] === "append" && call[1]?.chunks);
  const answerWrites = calls.filter((call) => call[0] === "append" && call[1]?.markdown_text);
  assert.ok(cardWrites.length > 0, "the toolbox is streamed");
  assert.notEqual(cardWrites[0][2], answerWrites[0][2], "task chunks and answer text keep separate messages");
});

// The other half of the same guard: a plain text answer must NOT grow a second message whose only
// content is the "⏳ Working" liveness pulse.
test("a text-only turn never opens a card just to show a liveness pulse", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async () => {}, update: async () => {} },
  };
  const progress = startProgress("stream", client, cardChannel(), "111.222", { authorId: "U1", teamId: "T1" });
  await cardReady();

  progress.onDelta("A long answer that takes a while to write. ");
  t.mock.timers.tick(20_000);
  t.mock.timers.tick(20_000);
  await new Promise((resolve) => setImmediate(resolve));
  progress.onDelta("Done.");
  await progress.finalize({ content: "A long answer that takes a while to write. Done." });

  assert.equal(taskUpdates(calls).length, 0, "a text-only turn stays one message with no toolbox");
});

// SLK-202. Slack APPENDS a task row's rich output, so a stage whose output rides the publishing
// chunk, the status flip and the terminal seal is rendered two or three times over.
test("a stage output is delivered once and never re-sent when the card is sealed", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async (payload) => calls.push(["postMessage", payload]), update: async () => {} },
  };
  const progress = startProgress("stream", client, cardChannel(), "111.222", { authorId: "U1", teamId: "T1" });
  await cardReady();

  const step = (status) => ({
    kind: "report_progress",
    title: "Prepare release",
    steps: [{
      id: "collect",
      title: "Collect context",
      status,
      details: "Read the customer record.",
      output: "Three meetings found.",
      sources: [],
    }],
  });
  progress.onEvent(step("in_progress"));
  progress.onEvent(step("complete")); // same rich fields, only the status moved
  progress.onDelta("Ready.");
  await progress.finalize({ content: "Ready.", durationMs: 5, usage: { input_tokens: 1, output_tokens: 1 } });

  const carried = taskUpdates(calls).filter((task) => task.id === "report-collect" && task.output !== undefined);
  assert.equal(carried.length, 1, "exactly one chunk may carry the stage output");
  assert.equal(carried[0].output, "Three meetings found.");
  assert.equal(taskUpdates(calls).filter((task) => task.id === "report-collect" && task.details !== undefined).length, 1,
    "the same holds for the stage's details");
  const sealed = terminalTaskUpdates(calls).find((task) => task.id === "report-collect");
  assert.equal(sealed.status, "complete", "the seal still carries the row's terminal title/status");
  assert.equal("output" in sealed, false, "the seal must not append an already-delivered output");
  assert.equal(renderedRows(calls).get("report-collect").output, "Three meetings found.",
    "the finished card shows the output exactly once");
});

// A stage whose output GROWS (the stop path appends an interruption note to what the step already
// published) must send only the added tail — resending the whole value would render the original
// paragraph twice under Slack's append semantics.
test("a stage output that grows is delivered as the added tail only", async () => {
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => streamer,
    chat: { postMessage: async (payload) => calls.push(["postMessage", payload]), update: async () => {} },
  };
  const progress = startProgress("stream", client, cardChannel(), "111.222", { authorId: "U1", teamId: "T1" });
  await cardReady();

  progress.onEvent({
    kind: "report_progress",
    title: "Prepare release",
    steps: [{ id: "deploy", title: "Deploy", status: "in_progress", details: "", output: "Deployed 3 services.", sources: [] }],
  });
  await progress.stop(); // interruptReport appends its note to the output already published

  const outputs = taskUpdates(calls)
    .filter((task) => task.id === "report-deploy" && task.output !== undefined)
    .map((task) => task.output);
  assert.equal(outputs[0], "Deployed 3 services.");
  assert.equal(outputs.length, 2, "only the publishing chunk and the growth carry an output");
  assert.match(outputs[1], /^\nInterrupted/, "the growth chunk carries only the appended tail");
  assert.equal(renderedRows(calls).get("report-deploy").output, "Deployed 3 services.\nInterrupted before completion.",
    "the card renders the published output once, with the interruption note appended to it");
});

// SLK-206. Slack rate-limited `chat.stopStream` ("Will retry in 30 seconds"). The classic fallback
// then posted the complete answer as a NEW message while the partial streamed one stayed in the
// thread — truncated mid-sentence, no footer — and the footer arrived as yet another message:
// four bot replies for one turn. The recovery now removes the partial copy and puts the footer on
// the answer it posts.
test("a rate-limited stopStream leaves exactly one answer message, with its footer", async () => {
  const calls = [];
  let streamSeq = 0;
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => {
      const id = ++streamSeq;
      const stream = {
        ts: `1720000000.00010${id}`,
        append: async (payload) => calls.push(["append", payload, id]),
        stop: async (payload) => {
          calls.push(["stopStream", payload, id]);
          if (id === 2) {
            throw Object.assign(new Error("A rate limit was exceeded. Will retry in 30 seconds"), {
              data: { error: "ratelimited" },
            });
          }
        },
      };
      return stream;
    },
    chat: {
      postMessage: async (payload) => {
        calls.push(["postMessage", payload]);
        return { ts: "1720000000.000900" };
      },
      update: async (payload) => calls.push(["update", payload]),
      delete: async (payload) => calls.push(["delete", payload]),
    },
  };
  const progress = startProgress("stream", client, cardChannel(), "111.222", { authorId: "U1", teamId: "T1" });
  await cardReady();

  progress.onEvent({ kind: "tool_use", name: "Bash", target: "npm test" });
  progress.onDelta("The answer that was still stream");
  await progress.finalize({
    content: "The answer that was still streaming when Slack said no.",
    durationMs: 5,
    usage: { input_tokens: 1, output_tokens: 1 },
  });

  const deletes = calls.filter((call) => call[0] === "delete");
  assert.deepEqual(deletes.map((call) => call[1].ts), ["1720000000.000102"],
    "only the partial answer message is removed — never the progress card");
  const posts = calls.filter((call) => call[0] === "postMessage").map((call) => call[1]);
  assert.equal(posts.length, 1, "the classic recovery posts exactly one answer message");
  assert.ok(posts[0].text.startsWith("The answer that was still streaming when Slack said no."),
    "the surviving message carries the complete authoritative answer");
  assert.equal(posts[0].blocks[0].text.text, posts[0].text, "the answer rides the message as its own block");
  assert.deepEqual(posts[0].blocks.slice(1).map((block) => block.type), ["context", "actions", "context_actions"],
    "the run-stats footer and its controls ride the same message instead of a stats-only one");
  assert.ok(calls.some((call) => call[0] === "stopStream" && call[2] === 1 && call[1]?.chunks?.length),
    "the toolbox card is still sealed");
  assert.equal(calls.some((call) => call[0] === "update"), false, "no partial message is left to patch up");
});

// SLK-207. Under sustained Slack rate limiting every assistant.threads.setStatus call sleeps its
// own retry-after, and the terminal clear used to be appended to the tail of an UNBOUNDED serial
// chain that finalize() awaited BEFORE writing the answer. Turns whose engine had long finished
// were delivered tens of minutes later, or not at all. Delivery is never gated on the temporary
// status surface again — and the clear still happens.
test("a jammed assistant status never holds back the answer, and still clears afterwards", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [];
  let releaseStatus;
  const rateLimited = new Promise((resolve) => { releaseStatus = resolve; });
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => calls.push(["append", payload]),
    stop: async (payload) => calls.push(["stopStream", payload]),
  };
  const client = {
    apiCall: async (method, payload) => {
      calls.push(["apiCall", method, payload]);
      await rateLimited; // Slack is rate-limiting the status surface: this request does not return
    },
    chatStream: () => streamer,
    chat: {
      postMessage: async (payload) => calls.push(["postMessage", payload]),
      update: async (payload) => calls.push(["update", payload]),
      delete: async (payload) => calls.push(["delete", payload]),
    },
  };
  const progress = startProgress("stream", client, "C_STATUS_JAM", "111.222", { authorId: "U1", teamId: "T1" });
  progress.onDelta("The answer that must not wait.");

  const finalized = progress.finalize({
    content: "The answer that must not wait.",
    durationMs: 5,
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  t.mock.timers.tick(5_000); // the bounded grace the terminal clear is raced against
  await finalized;

  const stop = calls.find((call) => call[0] === "stopStream");
  assert.ok(stop, "the answer is finalized while the status write is still stuck at Slack");
  assert.ok(stop[1]?.blocks?.length, "the delivered answer carries its run-stats footer");
  assert.equal(calls.some((call) => call[0] === "postMessage"), false, "the native answer needed no fallback");
  assert.equal(calls.filter((call) => call[0] === "apiCall").length, 1,
    "the jammed write is the only status request outstanding — nothing piles up behind it");

  releaseStatus();
  await new Promise((resolve) => setImmediate(resolve));
  const statuses = calls.filter((call) => call[0] === "apiCall").map((call) => call[2].status);
  assert.equal(statuses.at(-1), "active", "the terminal native clear is still attempted once Slack answers");
});

// The other half of the same guard: the status queue holds ONE in-flight write and ONE pending
// slot, and the pending slot always carries the latest phase. A turn that changes phase fifty
// times while Slack is slow must cost one status request afterwards, not fifty.
test("rapid activity phases coalesce into one pending assistant status", async () => {
  const statuses = [];
  let release;
  const firstWrite = new Promise((resolve) => { release = resolve; });
  const client = {
    apiCall: async (method, payload) => {
      if (method !== "assistant.threads.setStatus") return; // the native lifecycle write is not a phase
      statuses.push(payload.status);
      if (statuses.length === 1) await firstWrite; // stuck behind Slack's retry-after
    },
    chatStream: () => ({ ts: "1720000000.000100", append: async () => {}, stop: async () => {} }),
    chat: { postMessage: async () => {}, update: async () => {} },
  };
  const progress = startProgress("stream", client, "C_STATUS_COALESCE", "111.222", { authorId: "U1", teamId: "T1" });
  progress.onRuntimeResolved({ engine: "claude", model: "claude-opus-4-8" });
  await cardReady(); // the native lifecycle write precedes the phrase inside the same status write
  assert.equal(statuses.length, 1, "the opening phrase is the write in flight");

  // Thinking summaries: a pure status phase, so this measures the status queue itself and not the
  // card's own (correctly bounded) re-assert after each durable append.
  for (let index = 0; index < 25; index += 1) {
    progress.onEvent({ kind: "thinking", summary: `option ${index}` });
  }
  assert.equal(statuses.length, 1, "no phase may open a second concurrent status request");

  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(statuses.length, 2, "the superseded phases collapse into a single write");
  assert.match(statuses[1], /option 24/, "and that write carries the LATEST phase, never a stale one");

  await progress.stop();
  assert.deepEqual(statuses.slice(2), [""], "the terminal clear is the last write on the thread");
});

// SLK-208. Slack can complete a message's stream server-side (a window blown by rate limiting, or
// the undocumented age cap). Every later append then fails `message_not_in_streaming_state`: the
// old code set `failed`, dropped every remaining delta, and left a message ending mid-word with no
// footer under a red "Something went wrong". The card already reseeded in that case; the answer
// now does too.
test("an answer stream Slack ends mid-reply is reseeded into one complete, footered message", async () => {
  const calls = [];
  let streamSeq = 0;
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => {
      const id = ++streamSeq;
      return {
        ts: `1720000000.00010${id}`,
        append: async (payload) => {
          calls.push(["append", payload, id]);
          if (id === 1 && /completed/.test(payload?.markdown_text || "")) {
            throw Object.assign(new Error("message_not_in_streaming_state"), {
              data: { error: "message_not_in_streaming_state" },
            });
          }
        },
        stop: async (payload) => calls.push(["stopStream", payload, id]),
      };
    },
    chat: {
      postMessage: async (payload) => { calls.push(["postMessage", payload]); return { ts: "1720000000.000900" }; },
      update: async (payload) => calls.push(["update", payload]),
      delete: async (payload) => calls.push(["delete", payload]),
    },
  };
  const progress = startProgress("stream", client, cardChannel(), "111.222", { authorId: "U1", teamId: "T1" });
  await cardReady();

  const answer = "The answer starts here and is completed after Slack ended the stream.";
  progress.onDelta("The answer starts here ");
  progress.onDelta("and is completed after Slack ended the stream.");
  await progress.finalize({ content: answer, durationMs: 5, usage: { input_tokens: 1, output_tokens: 1 } });

  const survivor = calls.filter((call) => call[0] === "append" && call[2] === 2)
    .map((call) => call[1].markdown_text || "").join("");
  assert.equal(survivor, answer, "the replacement message carries the WHOLE answer, deltas included");
  const sealed = calls.find((call) => call[0] === "stopStream" && call[2] === 2);
  assert.ok(sealed?.[1]?.blocks?.length, "the footer lands on the surviving message");
  assert.deepEqual(calls.filter((call) => call[0] === "delete").map((call) => call[1].ts), ["1720000000.000101"],
    "the stranded partial is removed — exactly one answer message survives");
  assert.equal(calls.some((call) => call[0] === "postMessage"), false, "no duplicate answer is posted beneath it");
});

// The same accident on the terminal write: the stream is gone by the time the footer is sent, so
// the reply would keep its text but never get a footer (and the fallback would post a second copy).
test("a stop that finds the answer stream already ended still lands one footered answer", async () => {
  const calls = [];
  let streamSeq = 0;
  const client = {
    apiCall: refuseStatus(),
    chatStream: () => {
      const id = ++streamSeq;
      return {
        ts: `1720000000.00010${id}`,
        append: async (payload) => calls.push(["append", payload, id]),
        stop: async (payload) => {
          calls.push(["stopStream", payload, id]);
          if (id === 1) {
            throw Object.assign(new Error("message_not_in_streaming_state"), {
              data: { error: "message_not_in_streaming_state" },
            });
          }
        },
      };
    },
    chat: {
      postMessage: async (payload) => { calls.push(["postMessage", payload]); return { ts: "1720000000.000900" }; },
      update: async (payload) => calls.push(["update", payload]),
      delete: async (payload) => calls.push(["delete", payload]),
    },
  };
  const progress = startProgress("stream", client, cardChannel(), "111.222", { authorId: "U1", teamId: "T1" });
  await cardReady();

  progress.onDelta("A complete answer.");
  await progress.finalize({ content: "A complete answer.", durationMs: 5, usage: { input_tokens: 1, output_tokens: 1 } });

  const survivor = calls.filter((call) => call[0] === "append" && call[2] === 2)
    .map((call) => call[1].markdown_text || "").join("");
  assert.equal(survivor, "A complete answer.", "the replacement carries the compiled answer");
  const sealed = calls.find((call) => call[0] === "stopStream" && call[2] === 2);
  assert.ok(sealed?.[1]?.blocks?.length, "and receives the footer the dead message could not take");
  assert.deepEqual(calls.filter((call) => call[0] === "delete").map((call) => call[1].ts), ["1720000000.000101"],
    "the dead message is removed instead of being left above the answer");
  assert.equal(calls.some((call) => call[0] === "postMessage"), false, "the classic fallback is not needed");
});

// ── Gateway notes about the turn itself (run.js announceAnswerNote) ───────────────────────────
// A note the ORCHESTRATOR writes (a model it had to substitute) is part of the answer, but a
// streamed answer is written from the live deltas — so a note only prepended to the finished
// `content` reaches nobody. It streams as the head of the message instead, and finalize()
// subtracts it from the authoritative content so it is delivered exactly once.
function streamedMarkdown(calls) {
  return calls
    .filter((call) => call[0] === "append" || call[0] === "stopStream")
    .map((call) => call[1]?.markdown_text || "")
    .join("");
}
function noteClient(calls) {
  const ok = async () => ({ ok: true });
  let seq = 0;
  return {
    apiCall: refuseStatus(calls),
    chatStream: () => {
      const id = `stream.${++seq}`;
      calls.push(["chatStream", { id }]);
      return {
        ts: id,
        append: async (payload) => { calls.push(["append", payload, id]); return { ok: true }; },
        stop: async (payload) => { calls.push(["stopStream", payload || {}, id]); return { ok: true }; },
      };
    },
    chat: {
      postMessage: async (payload) => { calls.push(["postMessage", payload]); return { ok: true, ts: `bot.${++seq}` }; },
      update: ok,
      delete: async (payload) => { calls.push(["delete", payload]); return { ok: true }; },
    },
  };
}
const NOTE = "⚠️ _gpt-nope was rejected before the turn started — using gateway default gpt-5.6._\n\n";

test("a gateway answer note is streamed at the head of the answer and never delivered twice", async () => {
  const calls = [];
  const progress = startProgress("stream", noteClient(calls), cardChannel(), "1730000000.000000", { authorId: "U_NOTE", dir: null });

  progress.onEvent({ kind: "answer_note", scope: "gateway", text: NOTE });
  await cardReady();
  progress.onDelta("The answer itself.");
  await progress.finalize({ content: `${NOTE}The answer itself.`, durationMs: 10, usage: { input_tokens: 4, output_tokens: 2 } });

  const text = streamedMarkdown(calls);
  assert.equal(text.match(/was rejected before the turn started/g).length, 1, `delivered once: ${JSON.stringify(text)}`);
  assert.ok(text.startsWith(NOTE), "the note leads the answer");
  assert.equal(calls.filter(([method]) => method === "chatStream").length, 1, "a text-only reply with a preface stays one message");
  assert.equal(text.match(/The answer itself\./g).length, 1, "and the answer is delivered once");
});

test("a gateway preface followed by tool work keeps the progress card above the answer", async () => {
  const calls = [];
  const progress = startProgress("stream", noteClient(calls), cardChannel(), "1730000001.100000", { authorId: "U_NOTE" });
  progress.onEvent({ kind: "answer_note", scope: "gateway", text: NOTE });
  await cardReady();
  progress.onEvent({ kind: "tool_use", name: "Read", target: "package.json", id: "read-package" });
  await cardReady();
  const writes = calls.filter(([method]) => method === "append");
  assert.ok(writes[0][1].chunks?.some((chunk) => chunk.type === "task_update"), "the first visible stream is the real tool card");
  const noteWrite = writes.find(([, payload]) => payload.markdown_text === NOTE);
  assert.ok(noteWrite, "the warning is live as soon as the tool card opens");
  assert.notEqual(noteWrite[2], writes[0][2], "answer and progress are separate native messages");
  progress.onDelta("The test command is npm test.");
  await progress.finalize({ content: NOTE + "The test command is npm test." });
  assert.equal(streamedMarkdown(calls), NOTE + "The test command is npm test.");
});

test("a completed gateway-warning-only reply is already nonempty", async () => {
  for (const note of [NOTE, ""]) {
    const calls = [];
    const progress = startProgress("stream", noteClient(calls), cardChannel(), "1730000001.200000", { authorId: "U_NOTE" });
    if (note) progress.onEvent({ kind: "answer_note", scope: "gateway", text: note });
    await progress.finalize({ content: note });
    assert.equal(streamedMarkdown(calls), note || "_(empty response)_");
  }
});

test("a tool-only turn still delivers its whole answer under the note", async () => {
  const calls = [];
  const progress = startProgress("stream", noteClient(calls), cardChannel(), "1730000001.000000", { authorId: "U_NOTE", dir: null });

  progress.onEvent({ kind: "answer_note", scope: "gateway", text: NOTE });
  await cardReady();
  // Nothing streams: the engine answered through tools and the reply arrives only on the result.
  await progress.finalize({ content: `${NOTE}Posted the chart.`, durationMs: 10, usage: { input_tokens: 4, output_tokens: 2 } });

  const text = streamedMarkdown(calls);
  assert.equal(text.match(/was rejected before the turn started/g).length, 1, `delivered once: ${JSON.stringify(text)}`);
  assert.equal(text.match(/Posted the chart\./g).length, 1, "the answer is not swallowed by the preface");
});

// A turn can carry several gateway notes, and `content` does not always order them the way they
// were streamed (a failover's content leads with the license warning, then the failover note, while
// an attempt that ran first may have announced something the fallback's content never carries).
// Only an exact whole-preface PREFIX used to be subtracted — any other order delivered a note twice.
const LICENSE = "⚠️ _This conversation is at 90% of its monthly message allowance._\n\n";
const FAILOVER = "⚠️ _Codex hit its usage limit before any tool call — using Claude._\n\n";

test("several streamed notes are each delivered once, whatever order content carries them in", async () => {
  const calls = [];
  const progress = startProgress("stream", noteClient(calls), cardChannel(), "1730000010.000000", { authorId: "U_NOTE", dir: null });
  progress.onEvent({ kind: "answer_note", scope: "gateway", text: FAILOVER });
  progress.onEvent({ kind: "answer_note", scope: "gateway", text: LICENSE });
  await cardReady();
  progress.onDelta("Claude's answer.");
  await progress.finalize({ content: `${LICENSE}${FAILOVER}Claude's answer.`, durationMs: 10, usage: { input_tokens: 4, output_tokens: 2 } });
  const text = streamedMarkdown(calls);
  assert.equal(text.match(/using Claude/g).length, 1, `failover note once: ${JSON.stringify(text)}`);
  assert.equal(text.match(/monthly message allowance/g).length, 1, "license warning once");
  assert.equal(text.match(/Claude's answer\./g).length, 1, "answer once");
});

test("a tool-only failover turn delivers its answer under its notes without repeating them", async () => {
  const calls = [];
  const progress = startProgress("stream", noteClient(calls), cardChannel(), "1730000011.000000", { authorId: "U_NOTE", dir: null });
  // Streamed in the opposite order to content — the case the old prefix check duplicated.
  progress.onEvent({ kind: "answer_note", scope: "gateway", text: FAILOVER });
  progress.onEvent({ kind: "answer_note", scope: "gateway", text: LICENSE });
  await cardReady();
  // Nothing streams: the whole reply arrives on the result, the path that used to duplicate.
  await progress.finalize({ content: `${LICENSE}${FAILOVER}Uploaded qa-note.md.`, durationMs: 10, usage: { input_tokens: 4, output_tokens: 2 } });
  const text = streamedMarkdown(calls);
  assert.equal(text.match(/using Claude/g).length, 1, `failover note once: ${JSON.stringify(text)}`);
  assert.equal(text.match(/monthly message allowance/g).length, 1, "license warning once");
  assert.equal(text.match(/Uploaded qa-note\.md\./g).length, 1, "the answer is delivered, not swallowed");
});

test("a note announced by an attempt whose content never carries it is still shown once, and nothing is lost", async () => {
  const calls = [];
  const progress = startProgress("stream", noteClient(calls), cardChannel(), "1730000012.000000", { authorId: "U_NOTE", dir: null });
  const SKIPPED = "⚠️ _Skipped MCP connection: `crm` — no safe transport._\n\n";
  progress.onEvent({ kind: "answer_note", scope: "gateway", text: SKIPPED });   // the primary's, before it failed over
  progress.onEvent({ kind: "answer_note", scope: "gateway", text: FAILOVER });
  await cardReady();
  await progress.finalize({ content: `${FAILOVER}Posted.`, durationMs: 10, usage: { input_tokens: 4, output_tokens: 2 } });
  const text = streamedMarkdown(calls);
  assert.equal(text.match(/Skipped MCP connection/g).length, 1, `streamed note stays: ${JSON.stringify(text)}`);
  assert.equal(text.match(/using Claude/g).length, 1, "failover note once");
  assert.equal(text.match(/Posted\./g).length, 1, "answer once");
});

test("a gateway note that arrives after the answer began becomes a durable card row", async () => {
  const calls = [];
  const progress = startProgress("stream", noteClient(calls), cardChannel(), "1730000002.000000", { authorId: "U_NOTE", dir: null });

  progress.onDelta("Already writing.");
  await cardReady();
  progress.onEvent({ kind: "answer_note", scope: "gateway", text: "the configured model was substituted" });
  await progress.finalize({ content: "Already writing.", durationMs: 10, usage: { input_tokens: 4, output_tokens: 2 } });

  assert.ok(
    taskUpdates(calls).some((row) => /the configured model was substituted/.test(row.title || "")),
    "a note that can no longer lead the answer is kept as a card row rather than dropped",
  );
  assert.equal(streamedMarkdown(calls).match(/Already writing\./g).length, 1);
});

test("mutable numeric progress counts replace the title instead of accumulating rich details", async () => {
  const calls = [];
  const streamer = { ts: "1720000000.000100", append: async (p) => calls.push(["append", p]), stop: async (p) => calls.push(["stopStream", p]) };
  const client = { apiCall: refuseStatus(), chatStream: () => streamer, chat: { postMessage: async () => {}, update: async () => {} } };
  const progress = startProgress("stream", client, cardChannel(), "111.222", { authorId: "U1", teamId: "T1" });
  await cardReady();
  for (const count of [0, 2, 4]) {
    progress.onEvent({ kind: "report_progress", title: "Validate fixtures", steps: [{ id: "verify", title: "Verify", status: count === 4 ? "complete" : "in_progress", details: `${count}/4 batches checked`, output: `${count} checks passed`, sources: [] }] });
  }
  progress.onEvent({ kind: "report_progress", title: "Validate fixtures", steps: [{ id: "long", title: "Long stage title ".repeat(20), status: "complete", details: `${"Long context ".repeat(30)}4/4`, output: "", sources: [] }] });
  await progress.finalize({ content: "Four fixtures verified.", durationMs: 5, usage: {} });
  assert.match(renderedRows(calls).get("report-long").title, /4\/4/, "long prose cannot hide the current counter behind title truncation");
  const row = renderedRows(calls).get("report-verify");
  assert.equal(row.title, "Verify · 4/4 batches checked · 4 checks passed");
  assert.equal(row.details, "");
  assert.equal(row.output, "");
});

test("Stop releases its caller while a stream append is throttled and later seals partial text", async () => {
  const calls = [];
  let releaseAppend;
  let enteredAppend;
  const appended = new Promise((r) => { enteredAppend = r; });
  const streamer = {
    ts: "1720000000.000100",
    append: async (p) => { calls.push(["append", p]); enteredAppend(); await new Promise((r) => { releaseAppend = r; }); },
    stop: async (p) => calls.push(["stopStream", p]),
  };
  const client = { apiCall: refuseStatus(), chatStream: () => streamer, chat: { postMessage: async () => {}, update: async () => {} } };
  const progress = startProgress("stream", client, cardChannel(), "111.222", { authorId: "U1", teamId: "T1", stopGraceMs: 10 });
  progress.onDelta("Partial fixture answer");
  await appended;
  await progress.stop();
  assert.equal(calls.some(([kind]) => kind === "stopStream"), false, "cleanup is still waiting for the in-flight append");
  releaseAppend();
  for (let i = 0; i < 20 && !calls.some(([kind]) => kind === "stopStream"); i++) await new Promise((r) => setImmediate(r));
  assert.ok(calls.some(([kind, p]) => kind === "stopStream" && /Stopped — partial answer/.test(p.markdown_text)), "background cleanup retains partial-result semantics");
});


for (const mode of ["commentary", "no stream", "truncated commentary"]) {
  test(`answerless notice reaches Slack exactly once after ${mode}`, async () => {
    const calls = [];
    const progress = startProgress("stream", noteClient(calls), cardChannel(), "1730000003.000000", { authorId: "U_NOTICE", dir: null });
    if (mode !== "no stream") {
      progress.onDelta("I will verify the update next.");
      if (mode === "truncated commentary") progress.onDelta("x".repeat(50000));
    }
    const notice = "The engine ended without a final message. Reply here to continue in the same session.";
    const result = { content: notice, answerless: true, engine: "codex", durationMs: 10, usage: { input_tokens: 4, output_tokens: 2 } };
    await progress.finalize(result);
    await progress.finalize(result);
    const native = streamedMarkdown(calls);
    const followups = calls.filter(([method]) => method === "postMessage").map(([, payload]) => payload.text || "").join("\n");
    const delivered = native + followups;
    assert.equal(delivered.split("The engine ended without a final message.").length - 1, 1, "authoritative notice is delivered once");
    assert.equal(delivered.split("<@U_NOTICE>").length - 1, 0, "default replies do not add a requester notification");
    if (mode === "no stream") {
      assert.ok(calls.some(([method, payload]) => method === "stopStream" && payload.blocks?.length), "usage footer still seals the native stream");
    } else {
      // The notice is a follow-up below the stream, so the footer and menu move to it: the reply
      // ENDS with the menu instead of carrying it mid-thread on the streamed head.
      assert.ok(!calls.some(([method, payload]) => method === "stopStream" && payload.blocks?.some((block) => block.type === "actions")), "the streamed head no longer carries the menu");
      const posts = calls.filter(([method]) => method === "postMessage").map(([, payload]) => payload);
      const menu = posts.at(-1)?.blocks?.find((block) => block.type === "actions");
      assert.deepEqual(menu?.elements.map((button) => button.text.text), ["📂 Files", "🔑 Variables", "⚙️ Settings", "📊 Dashboard"], "the last message carries the menu");
    }
    if (mode === "no stream") {
      assert.match(native, /ended without a final message/);
      assert.equal(followups, "", "a short notice needs no extra message when nothing streamed");
    } else {
      assert.match(native, /I will verify the update next/);
      assert.match(followups, /ended without a final message/);
      assert.doesNotMatch(followups, /full answer:|I will verify/, "notice is not mislabeled as a truncated answer or duplicated narration");
    }
  });
}

// A turn that ends in the gateway's words after the engine streamed text (gateway/turn-ending.ts):
// the streamed text is interim and closed as such, and the ending is posted below it as the reply,
// with the footer and the menu. Live case HARNESS-REVOKED-MID-TURN-01, Codex late leg: Codex had
// streamed its opening sentence when the harness was taken off the conversation.
const { notApprovedResult, revokedHarnessRefusal } = await import("../src/gateway/run-attempts/revoked-harness.ts");
const { budgetRefusal } = await import("../src/gateway/channel-budget.js");
const { INTERIM_TEXT_MARK } = await import("../src/gateway/turn-ending.ts");
const { saveChannelMeta: saveEndingMeta, upsertChannelEntry: upsertEndingEntry } = await import("../src/config/store.js");

async function revokedMidTurnResult() {
  const entry = await upsertEndingEntry("D_ENDING_REVOKED", { name: "ending-revoked", type: "im", isDM: true });
  await saveEndingMeta(entry.slug, { channelId: "D_ENDING_REVOKED", name: entry.name, type: "im", isDM: true, approvedEngines: ["harness:claude"] });
  const err = Object.assign(new Error("401 Unauthorized"), { details: { providerError: true, providerKind: "authentication", engine: "codex", usageRecorded: true } });
  const refusal = await revokedHarnessRefusal(err, { engine: "codex", slug: entry.slug, fallbackMeta: {} });
  assert.ok(refusal, "the provider failure is reworded as the refusal");
  return { ...notApprovedResult(refusal, entry.slug), engineStarted: true, durationMs: 10, usage: { input_tokens: 4, output_tokens: 2 } };
}
const gatewayEndings = [
  ["harness revoked mid-turn", revokedMidTurnResult, /^This turn stopped part-way: Codex is not approved/],
  ["spending limit asked again before a later attempt", async () => ({ ...budgetRefusal({ notice: "This channel reached its monthly spending limit of $5.00." }, { slug: "s", engine: "codex", engineStarted: true }), durationMs: 10 }), /reached its monthly spending limit/],
];
for (const [label, makeResult, sentence] of gatewayEndings) {
  test(`${label}: the gateway's ending is posted below streamed text marked interim`, async () => {
    const calls = [];
    const progress = startProgress("stream", noteClient(calls), cardChannel(), "1730000004.000000", { authorId: "U_ENDING", dir: null });
    progress.onDelta("I'll list this folder's files, wait 60 seconds, then report the count.");
    await cardReady();
    const result = await makeResult();
    assert.match(String(result.content), sentence);
    await progress.finalize(result);
    const native = streamedMarkdown(calls);
    const posts = calls.filter(([method]) => method === "postMessage").map(([, payload]) => payload);
    const followups = posts.map((payload) => payload.text || "").join("\n");
    assert.match(followups, sentence, "the gateway's ending reaches the thread");
    assert.match(native, /I'll list this folder's files/, "the streamed text stays where it was");
    assert.ok(native.includes(INTERIM_TEXT_MARK), "and is closed marked as interim, not as the answer");
    assert.equal((native + followups).split(String(result.content).slice(0, 40)).length - 1, 1, "exactly once");
    assert.doesNotMatch(followups, /I'll list this folder's files|full answer:/, "the ending is not mixed with the interim text");
    assert.ok(!calls.some(([method, payload]) => method === "stopStream" && payload.blocks?.some((block) => block.type === "actions")), "the streamed head carries no menu");
    const menu = posts.at(-1)?.blocks?.find((block) => block.type === "actions");
    assert.ok(menu, "the ending carries the reply's menu");
  });
}

test("a normal streamed answer is sealed as the answer, with no interim mark and no follow-up", async () => {
  const calls = [];
  const progress = startProgress("stream", noteClient(calls), cardChannel(), "1730000005.000000", { authorId: "U_ENDING", dir: null });
  progress.onDelta("There are 4 files.");
  await cardReady();
  await progress.finalize({ content: "There are 4 files.", engine: "codex", durationMs: 10, usage: { input_tokens: 4, output_tokens: 2 } });
  assert.match(streamedMarkdown(calls), /There are 4 files\./);
  assert.ok(!streamedMarkdown(calls).includes(INTERIM_TEXT_MARK));
  assert.equal(calls.filter(([method]) => method === "postMessage").length, 0);
  assert.ok(calls.some(([method, payload]) => method === "stopStream" && payload.blocks?.some((block) => block.type === "actions")), "the streamed message carries the menu");
});

test("a stopped turn keeps its partial-answer mark and gets no interim mark", async () => {
  const calls = [];
  const progress = startProgress("stream", noteClient(calls), cardChannel(), "1730000006.000000", { authorId: "U_ENDING", dir: null });
  progress.onDelta("Partial text before the stop.");
  await cardReady();
  await progress.stop();
  const native = streamedMarkdown(calls);
  assert.match(native, /Stopped — partial answer/);
  assert.ok(!native.includes(INTERIM_TEXT_MARK));
});

test("native Stop label carries resolved effort and live phases, then clears activity on stop", async () => {
  const calls = [];
  const client = {
    apiCall: async (method, payload) => calls.push([method, payload]),
    chatStream: () => ({ append: async () => {}, stop: async () => {} }),
    chat: { postMessage: async () => {} },
  };
  const progress = startProgress("stream", client, "C_EFFORT_PHASE", "111.222", { authorId: "U1", teamId: "T1" });
  progress.onRuntimeResolved({ engine: "codex", model: "gpt-6.1-sol", effort: "low" });
  progress.onEvent({ kind: "thinking" });
  await cardReady();
  progress.onEvent({ kind: "tool_use", name: "Read", target: "README.md" });
  await cardReady();
  progress.onDelta("Answer");
  await cardReady();
  progress.onRuntimeResolved({ engine: "claude", model: "claude-opus-4-8", effort: "high" });
  await cardReady();
  await progress.stop();
  const native = calls.filter(([method]) => method === "agents.sessions.setStatus").map(([, payload]) => payload);
  for (const phase of ["Thinking", "Using tools", "Writing"]) {
    assert.ok(native.some((p) => p.status === "processing" && p.username === `GPT-6.1 Sol (low) · ${phase}`));
  }
  assert.equal(native.at(-1).status, "active");
  assert.equal(native.at(-1).username, "Opus 4.8 (high)");
});

test("live runner drops an explicit effort on fallback and never says default", async () => {
  const calls = [];
  const client = {
    apiCall: async (method, payload) => calls.push([method, payload]),
    chatStream: () => ({ append: async () => {}, stop: async () => {} }),
    chat: { postMessage: async () => {} },
  };
  const progress = startProgress("stream", client, "C_EFFORT_DEFAULT", "111.222", { authorId: "U1", teamId: "T1" });
  try {
    progress.onRuntimeResolved({ engine: "claude", model: "claude-opus-4-8", effort: "high" });
    await cardReady();
    progress.onRuntimeResolved({ engine: "codex", model: "gpt-6.1-sol" });
    progress.onEvent({ kind: "tool_use", name: "Read", target: "README.md" });
    await cardReady();
    const native = calls.filter(([method]) => method === "agents.sessions.setStatus").map(([, payload]) => payload);
    assert.equal(native.at(-1).username, "GPT-6.1 Sol (medium) · Using tools");
    const statuses = calls.filter(([method]) => method === "assistant.threads.setStatus").map(([, payload]) => payload);
    assert.match(statuses.at(-1).status, /gpt-6\.1-sol \(medium\)/);
    assert.doesNotMatch(JSON.stringify(statuses.at(-1)), /default/);
    assert.doesNotMatch(JSON.stringify(statuses.at(-1)), /high/);
  } finally { await progress.stop(); }
});

test("parsed shell tasks keep native tool status while real subagents coordinate", async () => {
  const { createStreamConsumer } = await import("../src/engines/stream.js");
  for (const engine of ["claude", "codex"]) {
    const calls = [];
    const client = {
      apiCall: async (method, payload) => calls.push([method, payload]),
      chatStream: () => ({ append: async () => {}, stop: async () => {} }),
      chat: { postMessage: async () => {} },
    };
    const progress = startProgress("stream", client, `C_TASK_TYPE_${engine}`, "111.223",
      { authorId: "U1", teamId: "T1" });
    progress.onRuntimeResolved({ engine, model: engine === "claude" ? "sonnet" : "gpt-6.1-sol" });
    const consumer = createStreamConsumer({ onEvent: progress.onEvent });
    try {
      if (engine === "claude") {
        consumer.consume({ type: "stream_event", event: { type: "content_block_start", index: 0,
          content_block: { type: "tool_use", id: "shell", name: "Bash" } } });
        consumer.consume({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
        consumer.consume({ type: "system", subtype: "task_started", task_id: "shell-task",
          tool_use_id: "shell", task_type: "local_bash", is_backgrounded: false });
        consumer.consume({ type: "system", subtype: "task_progress", task_id: "shell-task" });
      } else {
        progress.onEvent(progressFromCodexEvent({ type: "item.started",
          item: { id: "shell", type: "command_execution", command: "sleep 1" } }).event);
      }
      await cardReady();
      const native = () => calls.filter(([method]) => method === "agents.sessions.setStatus")
        .map(([, payload]) => payload.username || "");
      assert.ok(native().some((name) => name.includes("Using tools")));
      assert.ok(native().every((name) => !name.includes("Coordinating agents")));
      if (engine === "claude") {
        consumer.consume({ type: "system", subtype: "task_started", task_id: "research",
          task_type: "local_agent", description: "Research files" });
        await cardReady();
        assert.ok(native().some((name) => name.includes("Coordinating agents")));
      }
    } finally {
      await progress.stop();
    }
  }
});

test("failed stream fallback clears native processing after delivery", async () => {
  let actual = "active";
  const calls = [];
  const client = {
    apiCall: async (method, payload) => {
      calls.push(method);
      actual = method === "agents.sessions.setStatus" ? payload.status : "processing";
    },
    chatStream: () => ({ stop: async () => {
      actual = "processing";
      throw Object.assign(new Error("user_not_found"), { data: { error: "user_not_found" } });
    } }),
    chat: { postMessage: async () => { calls.push("delivered"); return { ts: "2" }; } },
  };
  const progress = startProgress("stream", client, "C_CONNECT_FINAL", "1", { authorId: "U1", teamId: "T1" });
  await progress.finalize({ content: "Done", durationMs: 1, usage: {} });
  assert.equal(actual, "active");
  assert.equal(calls.at(-1), "agents.sessions.setStatus");
  assert.ok(calls.lastIndexOf("agents.sessions.setStatus") > calls.indexOf("delivered"));
});

// ---------------------------------------------------------------------------------------------
// Idle flush of the SDK's in-memory answer buffer (SLK-209). The real ChatStreamer holds
// `markdown_text` until ~256 characters accumulate and answers `null` for every buffered append;
// only then (or on any `chunks`) does it call Slack. A short sentence ending therefore stayed
// invisible for as long as the model paused afterwards — the "reply stops mid-word" report. These
// fakes reproduce exactly that contract: `null` while buffering, a "flush" record when Slack is
// actually called, the same forced flush on `chunks`.
function bufferingStreamFakes(calls, { bufferSize = 256, beforeFlush = null } = {}) {
  let seq = 0;
  const make = () => {
    const id = `stream-${++seq}`;
    const streamer = {
      ts: undefined,
      buffer: "",
      append: async (payload) => {
        if (payload?.markdown_text) streamer.buffer += payload.markdown_text;
        if (streamer.buffer.length >= bufferSize || payload?.chunks) {
          if (beforeFlush) await beforeFlush(payload);
          calls.push(["flush", id, { text: streamer.buffer, chunks: payload?.chunks ?? null }]);
          streamer.buffer = "";
          streamer.ts ||= `1720000000.0001${seq}`;
          return { ok: true };
        }
        return null;
      },
      stop: async (payload) => {
        if (payload?.markdown_text) streamer.buffer += payload.markdown_text;
        calls.push(["stopStream", id, { text: streamer.buffer, blocks: payload?.blocks }]);
        streamer.buffer = "";
        streamer.ts ||= `1720000000.0001${seq}`;
        return { ok: true };
      },
    };
    return streamer;
  };
  return {
    apiCall: refuseStatus(),
    chatStream: () => make(),
    chat: {
      postMessage: async (payload) => calls.push(["postMessage", payload]),
      update: async () => {},
      delete: async () => {},
    },
  };
}
const flushes = (calls, id) => calls.filter((c) => c[0] === "flush" && (!id || c[1] === id));

test("a short answer tail buffered by the SDK is flushed to Slack after a quiet moment", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const calls = [];
  const client = bufferingStreamFakes(calls);
  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U123", teamId: "T123", dir: null });
  await cardReady();

  progress.onDelta("The migration fai");
  await cardReady();
  assert.equal(flushes(calls).length, 0, "a short delta is buffered, not sent — batching stays intact");

  t.mock.timers.tick(1_499);
  await cardReady();
  assert.equal(flushes(calls).length, 0, "no flush before the idle window elapses");

  t.mock.timers.tick(1);
  await cardReady();
  await cardReady();
  assert.equal(flushes(calls).length, 1, "the idle window pushes the buffered tail to Slack");
  assert.equal(flushes(calls)[0][2].text, "The migration fai", "exactly the buffered text, nothing invented");

  // Nothing new arrived: the timer must not keep firing and must never send an EMPTY flush,
  // which on a helper without a message would create an empty Slack message.
  t.mock.timers.tick(10_000);
  await cardReady();
  assert.equal(flushes(calls).length, 1, "an idle stream with an empty buffer is left alone");

  progress.onDelta("led because the schema drifted.");
  await cardReady();
  await progress.finalize({ content: "The migration failed because the schema drifted.", durationMs: 1, usage: {} });
  const stops = calls.filter((c) => c[0] === "stopStream");
  assert.equal(stops.length, 1, "one answer message is sealed");
  assert.ok(stops[0][2].text.startsWith("led because the schema drifted."),
    "the terminal stop carries only the still-buffered remainder");
  assert.ok(!stops[0][2].text.includes("The migration fai"), "the flushed tail is not sent twice");
  assert.ok(Array.isArray(stops[0][2].blocks) && stops[0][2].blocks.length, "the footer lands on the sealed answer");
  assert.equal(calls.filter((c) => c[0] === "postMessage").length, 0, "no classic fallback duplicate");
});

test("buffered answer text is delivered before a tool call's card row", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const calls = [];
  const client = bufferingStreamFakes(calls);
  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U123", teamId: "T123", dir: null });
  await cardReady();

  progress.onDelta("Let me check the logs first.");
  await cardReady();
  assert.equal(flushes(calls).length, 0, "the sentence is buffered");

  progress.onEvent({ kind: "tool_use", name: "Bash", target: "tail logs", id: "t1" });
  await cardReady();
  await cardReady();
  const answerFlush = calls.findIndex((c) => c[0] === "flush" && c[2].text === "Let me check the logs first.");
  const cardWrite = calls.findIndex((c) => c[0] === "flush" && Array.isArray(c[2].chunks) && c[2].chunks.some((chunk) => chunk?.type === "task_update"));
  assert.ok(answerFlush >= 0, "the tool call flushes the sentence written before it");
  assert.ok(cardWrite >= 0, "the tool row still reaches the card");
  assert.ok(answerFlush < cardWrite, "the reader sees the sentence before the tool row, not after the tool finishes");

  // The flush emptied the buffer; the idle timer must not follow up with an empty flush.
  t.mock.timers.tick(5_000);
  await cardReady();
  assert.equal(flushes(calls).filter((c) => c[2].text.length > 0).length, 1, "exactly one text flush");
  await progress.stop();
});

for (const scenario of [
  { name: "one short delta", deltas: ["Let me check the logs first."] },
  { name: "several short deltas", deltas: ["Let me ", "check the logs ", "first."] },
  { name: "a slow API backlog", deltas: ["Let me ", "check the logs first."], backlog: true },
]) {
  test(`adjacent text/tool callbacks flush the answer before the tool row with ${scenario.name}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const calls = [];
    const gate = Promise.withResolvers();
    let blocked = false;
    const client = bufferingStreamFakes(calls, {
      beforeFlush: scenario.backlog ? async () => {
        if (blocked) return;
        blocked = true;
        await gate.promise;
      } : null,
    });
    const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U123", teamId: "T123", dir: null });
    t.after(async () => {
      gate.resolve();
      await progress.stop();
    });
    await cardReady();
    if (scenario.backlog) {
      progress.onEvent({ kind: "tool_use", name: "Bash", target: "initial request", id: "backlog" });
      await cardReady();
      assert.equal(blocked, true, "the first API request holds the shared queue");
      assert.equal(flushes(calls).length, 0, "the slow request has not completed");
    }

    // Deliberately NO await between any delta and the tool callback: the queued append has
    // not reported the SDK's buffering state when onEvent runs. The backlog case also keeps
    // that append behind an in-flight API call until both callbacks have returned.
    for (const delta of scenario.deltas) progress.onDelta(delta);
    progress.onEvent({ kind: "tool_use", name: "Bash", target: "tail logs", id: "adjacent-tool" });
    gate.resolve();
    await cardReady();

    // Inspect BEFORE stop/finalize or any idle-clock advance, which could mask a missed flush.
    const sentence = scenario.deltas.join("");
    const writes = flushes(calls);
    const answerIndex = writes.findIndex((call) => call[2].text === sentence);
    const toolIndex = writes.findIndex((call) => call[2].chunks?.some((chunk) =>
      chunk.type === "task_update" && chunk.status === "in_progress" && chunk.title.includes("tail logs")));
    assert.ok(toolIndex >= 0, "the adjacent tool row reaches Slack");
    assert.ok(answerIndex >= 0, "the queued text is flushed without waiting for idle or finalization");
    assert.ok(answerIndex < toolIndex, "the full sentence request precedes the tool row request");
    assert.equal(writes.filter((call) => call[2].text).length, 1, "all deltas flush together exactly once");
    assert.notEqual(writes[answerIndex][1], writes[toolIndex][1], "answer and toolbox use separate streams");
    t.mock.timers.tick(5_000);
    await cardReady();
    assert.equal(flushes(calls).length, writes.length, "no duplicate or empty idle flush follows");
  });
}

test("an actively streaming answer keeps batching — the idle flush waits for a real pause", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const calls = [];
  const client = bufferingStreamFakes(calls);
  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U123", teamId: "T123", dir: null });
  await cardReady();

  // Deltas every second for several seconds: each one re-arms the window, so nothing is flushed
  // early and the SDK's own 256-character batching stays in charge.
  for (let i = 0; i < 4; i += 1) {
    progress.onDelta(`word${i} `);
    await cardReady();
    t.mock.timers.tick(1_000);
    await cardReady();
  }
  assert.equal(flushes(calls).length, 0, "a live token stream is never flushed per delta");

  t.mock.timers.tick(1_500);
  await cardReady();
  await cardReady();
  assert.equal(flushes(calls).length, 1, "the first real pause delivers what was buffered");
  assert.equal(flushes(calls)[0][2].text, "word0 word1 word2 word3 ");

  // A delta long enough to trip the SDK's own threshold flushes on its own and disarms the timer.
  progress.onDelta("x".repeat(300));
  await cardReady();
  assert.equal(flushes(calls).length, 2, "the SDK threshold still flushes immediately");
  t.mock.timers.tick(5_000);
  await cardReady();
  assert.equal(flushes(calls).length, 2, "nothing left to flush, so the timer stays quiet");
  await progress.stop();
});

test("a helper that answers nothing for an append never arms the idle flush", async (t) => {
  // The SDK says `null` for "buffered". A client whose append returns undefined (every legacy
  // fake, a nonstandard helper) carries no buffering signal, and a flush against it would be a
  // spurious API call every window for the life of the turn.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const calls = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => { calls.push(["append", payload]); },
    stop: async (payload) => { calls.push(["stopStream", payload]); },
  };
  const client = { apiCall: refuseStatus(), chatStream: () => streamer, chat: { postMessage: async () => {}, update: async () => {} } };
  const progress = startProgress("stream", client, cardChannel(), "1720000000.000000", { authorId: "U123", teamId: "T123", dir: null });
  await cardReady();
  progress.onDelta("short");
  await cardReady();
  t.mock.timers.tick(10_000);
  await cardReady();
  assert.equal(calls.filter((c) => c[0] === "append").length, 1, "no flush-only append is ever sent");
  await progress.stop();
});

// A same-session skill continuation supersedes the first attempt's answer, even when Slack
// has already accepted it. Assert the retained messages, not just result.content.
const SWAP_NOTE = "🔁 _Switched this thread to sonnet for the triage skill._\n\n";
function retainedMarkdown(calls) {
  const deleted = new Set(calls.filter(([method]) => method === "delete").map(([, p]) => p.ts));
  return streamedMarkdown(calls.filter(([, , id]) => !deleted.has(id)));
}
for (const first of ["queued", "delivered", "truncated"]) {
  for (const continuation of ["streamed", "tool-only"]) {
    test(`skill swap replaces a ${first} answer with its preface and ${continuation} continuation`, async () => {
      const calls = [];
      const progress = startProgress("stream", noteClient(calls), cardChannel(), "1730000057.000000", { authorId: "U_NOTE" });
      progress.onEvent({ kind: "answer_note", text: LICENSE });
      progress.onDelta("Abandoned attempt @Unfinished");
      progress.onEvent({ kind: "reply_blocks", blocks: [{ type: "section", text: { type: "mrkdwn", text: "Abandoned visual" } }] });
      if (first === "delivered") await cardReady();
      if (first === "truncated") progress.onDelta("x".repeat(20000));
      progress.onEvent({ kind: "answer_note", scope: "gateway", text: SWAP_NOTE, replace: true });
      if (continuation === "streamed") progress.onDelta("Continued answer.");
      await progress.finalize({ content: SWAP_NOTE + LICENSE + "Continued answer.", usage: {} });
      assert.equal(retainedMarkdown(calls), SWAP_NOTE + LICENSE + "Continued answer.");
      assert.doesNotMatch(JSON.stringify(calls.filter(([m]) => m === "stopStream").at(-1)), /Abandoned visual/);
      assert.equal(calls.filter(([m]) => m === "postMessage").length, 0, "replacement stays native");
    });
  }
}


for (const reset of [{ kind: "answer_note", text: SWAP_NOTE, replace: true }, { kind: "answer_reset" }]) {
  test(`${reset.kind} drops an SDK-only buffer without creating an abandoned message`, async () => {
    const messages = new Map();
    let seq = 0;
    const helpers = [];
    const client = {
      apiCall: refuseStatus(),
      chatStream: () => {
        const helper = { ts: undefined, buffer: "", stops: 0,
          append: async (p) => { helper.buffer += p.markdown_text || ""; return null; },
          stop: async (p = {}) => {
            helper.stops++;
            helper.buffer += p.markdown_text || "";
            helper.ts ||= `buffer.${++seq}`;
            messages.set(helper.ts, helper.buffer);
          },
        };
        helpers.push(helper);
        return helper;
      },
      chat: { delete: async ({ ts }) => messages.delete(ts), update: async () => ({}), postMessage: async () => assert.fail("no fallback needed") },
    };
    const progress = startProgress("stream", client, cardChannel(), "1730000058.000000", { authorId: "U_NOTE" });
    progress.onDelta("Abandoned buffered answer.");
    await cardReady();
    progress.onEvent(reset);
    progress.onDelta("Continued answer.");
    const prefix = reset.text || "";
    await progress.finalize({ content: prefix + "Continued answer." });
    assert.equal(helpers[0].stops, 0, "stop would publish the discarded SDK buffer");
    assert.deepEqual([...messages.values()], [prefix + "Continued answer."]);
  });
}

test("skill swap retries abandoned-message cleanup at finalization and preserves tool rows", async () => {
  const calls = [];
  const client = noteClient(calls);
  let deletes = 0;
  client.chat.delete = async (p) => {
    if (++deletes === 1) throw Object.assign(new Error("rate limited"), { code: "ratelimited" });
    calls.push(["delete", p]);
  };
  const progress = startProgress("stream", client, cardChannel(), "1730000059.000000", { authorId: "U_NOTE" });
  progress.onEvent({ kind: "tool_use", name: "Read", target: "SKILL.md", id: "skill-read" });
  progress.onDelta("Abandoned answer.");
  await cardReady();
  progress.onEvent({ kind: "answer_note", text: SWAP_NOTE, replace: true });
  progress.onDelta("Continued answer.");
  await progress.finalize({ content: SWAP_NOTE + "Continued answer." });
  assert.equal(retainedMarkdown(calls), SWAP_NOTE + "Continued answer.");
  assert.equal(deletes, 2, "terminal cleanup retries the transient deletion failure");
  const cardId = calls.find(([m, p]) => m === "append" && p.chunks?.length)?.[2];
  assert.ok(cardId, "a real tool timeline was delivered");
  assert.ok(!calls.some(([m, p]) => m === "delete" && p.ts === cardId), "the tool timeline is retained");
});

test("native background joins show progress while withholding every attempted final", async () => {
  const { createStreamConsumer } = await import("../src/engines/stream.js");
  const calls = [];
  const progress = startProgress("stream", noteClient(calls), cardChannel(), "1730000060.000000", { authorId: "U_NOTE" });
  const consumer = createStreamConsumer({ onDelta: progress.onDelta, onEvent: progress.onEvent });
  const text = value => consumer.consume({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: value } } });
  try {
    consumer.consume({ type: "assistant", message: { content: [{ type: "tool_use", id: "child", name: "Agent", input: { run_in_background: true } }] } });
    consumer.consume({ type: "system", subtype: "task_started", task_id: "child", task_type: "local_agent", description: "Research", is_backgrounded: true });
    text("Result unavailable when I finished this answer.");
    text("Still waiting.");
    await cardReady();
    assert.equal(streamedMarkdown(calls), "", "no answer markdown is sent while joining");
    assert.ok(taskUpdates(calls).some(row => /Research/.test(row.title)), "the child progress remains visible");
    consumer.consume({ type: "system", subtype: "task_notification", task_id: "child", status: "completed" });
    await cardReady();
    assert.equal(streamedMarkdown(calls), "", "child completion never releases a rejected final");
    text("JOIN-OK");
    consumer.consume({ type: "result", subtype: "success", result: "JOIN-OK" });
    await progress.finalize({ content: consumer.text, usage: {} });
    assert.equal(retainedMarkdown(calls), "JOIN-OK");
  } finally { await progress.stop(); }
});

for (const first of ["queued", "delivered", "truncated"]) {
  test(`background join retires ${first} pre-launch narration using answer replacement`, async () => {
    const calls = [];
    const progress = startProgress("stream", noteClient(calls), cardChannel(), "1730000061.000000", { authorId: "U_NOTE" });
    progress.onEvent({ kind: "answer_note", text: LICENSE });
    progress.onDelta("I will launch an agent @Unfinished");
    if (first === "delivered") await cardReady();
    if (first === "truncated") progress.onDelta("x".repeat(20000));
    progress.onEvent({ kind: "answer_reset" });
    progress.onDelta("JOIN-OK");
    await progress.finalize({ content: LICENSE + "JOIN-OK", usage: {} });
    assert.equal(retainedMarkdown(calls), LICENSE + "JOIN-OK");
  });
}

test("retiring pre-launch narration keeps the native session processing during a join", async () => {
  const calls = [];
  const client = noteClient(calls);
  client.apiCall = async (method, payload) => { calls.push([method, payload]); return { ok: true }; };
  const progress = startProgress("stream", client, "C_JOIN_NATIVE", "1730000062.000000", { authorId: "U_NOTE" });
  try {
    progress.onDelta("Launching a child.");
    await cardReady();
    progress.onEvent({ kind: "answer_reset" });
    progress.onEvent({ kind: "agent_activity", id: "child", status: "running" });
    await cardReady();
    const retired = calls.find(([method]) => method === "stopStream");
    assert.equal(retired?.[1].session_status, "processing", "a mid-turn replacement must keep Slack's Stop button");
  } finally { await progress.stop(); }
});

test("a run with no Slack user to stream to never opens a stream and posts its answer the classic way", async () => {
  // An HTTP run API job under the `api` principal (or a caller-named author) has no Slack user
  // for chat.startStream's recipient_user_id. Every start used to be refused and retried under
  // rate limiting, stalling the shared Slack client for every other request.
  const calls = [];
  const client = {
    apiCall: async (method) => calls.push(["apiCall", method]),
    chatStream: () => { calls.push(["chatStream"]); throw new Error("no stream expected"); },
    chat: {
      postMessage: async (payload) => { calls.push(["postMessage", payload]); return { ok: true, ts: "111.333" }; },
      update: async () => ({ ok: true }),
      delete: async () => ({ ok: true }),
    },
  };
  const progress = startProgress("stream", client, "C_API", "111.222", { isDM: false, authorId: "api", teamId: "T1", menuOwnerId: "", nativeStream: false });
  progress.onEvent({ kind: "tool_use", id: "tool-1", name: "Read", target: "a.md" });
  progress.onDelta("Classic ");
  progress.onDelta("answer.");
  await progress.finalize({ content: "Classic answer.", engine: "claude", durationMs: 5, usage: { input_tokens: 1, output_tokens: 1 } });

  assert.equal(calls.some((call) => call[0] === "chatStream"), false, "no Slack stream is started");
  const posts = calls.filter((call) => call[0] === "postMessage").map((call) => JSON.stringify(call[1]));
  assert.ok(posts.some((text) => text.includes("Classic answer.")), "the whole answer is posted in the thread");
  assert.equal(posts.some((text) => text.includes("recipient_user_id")), false);
});

// SLACK-NATIVE-STATUS-01: Slack's native Stop is shown while the thread's session is `processing`
// on the live message. A rollover replaces that message mid-turn. In a direct message the
// native agents.sessions methods refuse the thread (`not_authorized`) and the session is driven
// through the legacy assistant.threads bridge, so the gateway never learned it was `processing`
// and closed the old message WITHOUT `session_status` — Slack marked the session `active` and
// Stop vanished until the next status write. This fake models exactly those Slack facts and
// records, after every call, whether the turn showed Stop: session processing AND a live
// (streaming) message of the turn on screen.
function stopVisibilityClient({ dm }) {
  const timeline = [];
  const streaming = new Set();
  let session = "idle";
  let seq = 0;
  const note = (call, extra = {}) => timeline.push({ call, session, live: streaming.size, ...extra });
  return {
    timeline,
    get session() { return session; },
    client: {
      apiCall: async (method, payload) => {
        if (method === "agents.sessions.setStatus") {
          if (dm) {
            note(`${method} (refused)`);
            throw Object.assign(new Error("not_authorized"), { data: { error: "not_authorized" } });
          }
          session = payload.status === "processing" ? "processing" : "active";
        } else if (method === "assistant.threads.setStatus") {
          if (!dm) {
            note(`${method} (refused)`);
            throw Object.assign(new Error("invalid_thread"), { data: { error: "invalid_thread" } });
          }
          session = payload.status ? "processing" : "active";
        }
        note(method);
        return { ok: true };
      },
      chatStream: () => {
        const id = `stream-${++seq}`;
        const ts = `1797106801.0${String(seq).padStart(5, "0")}`;
        let started = false;
        return {
          get ts() { return started ? ts : undefined; },
          append: async (payload) => {
            note(started ? "appendStream" : "startStream", { id });
            if (!started) { started = true; streaming.add(id); timeline.at(-1).live = streaming.size; }
            return { ok: true, ts };
          },
          stop: async (payload = {}) => {
            started = true;
            streaming.delete(id);
            if (payload.session_status !== "processing" && session === "processing") session = "active";
            note("stopStream", { id, sessionStatus: payload.session_status || "" });
            return { ok: true };
          },
        };
      },
      chat: {
        postMessage: async () => ({ ts: "1797106801.099999" }),
        update: async () => ({ ok: true }),
        delete: async (payload) => { note("delete", { ts: payload.ts }); return { ok: true }; },
      },
    },
  };
}

for (const surface of ["direct message", "channel"]) {
  for (const kind of ["progress card", "streamed answer"]) {
    test(`SLACK-NATIVE-STATUS-01: Stop stays visible across a ${kind} rollover in a ${surface}`, async (t) => {
      t.mock.timers.enable({ apis: ["setInterval", "Date"] });
      const dm = surface === "direct message";
      const fake = stopVisibilityClient({ dm });
      const channel = `${dm ? "D" : "C"}_STOP_ROLL_${++cardChannelSeq}`;
      const progress = startProgress("stream", fake.client, channel, "1797106801.072849", {
        isDM: dm, authorId: "U_MEMBER", teamId: "T1",
      });
      progress.onRuntimeResolved({ engine: "claude", model: "claude-opus-4-8", effort: "high" });
      if (kind === "progress card") progress.onEvent({ kind: "tool_use", id: "sleep", name: "Bash", target: "sleep 330" });
      else progress.onDelta("A".repeat(300));
      await cardReady();
      await cardReady();
      // The liveness tick first sees the 4.5-minute boundary at 4m40s, as in the live turn.
      for (let i = 0; i < 14; i += 1) { t.mock.timers.tick(20_000); await cardReady(); }
      for (let i = 0; i < 6; i += 1) await cardReady();
      const calls = fake.timeline.map((entry) => entry.call);
      const stops = fake.timeline.filter((entry) => entry.call === "stopStream");
      assert.equal(stops.length, 1, `exactly one mid-turn rollover happened: ${calls.join(", ")}`);
      const retired = stops[0];
      const order = `${calls.join(", ")}`;
      assert.equal(retired.sessionStatus, "processing", `closing a message mid-turn keeps the session processing: ${order}`);
      // From the first moment Stop was shown until the answer is handed to finalize, there is no
      // recorded moment at which the reader could not stop the turn.
      const first = fake.timeline.findIndex((entry) => entry.session === "processing" && entry.live > 0);
      assert.ok(first !== -1, "the turn showed Stop at all");
      const gaps = fake.timeline.slice(first).filter((entry) => entry.session !== "processing" || entry.live === 0);
      assert.deepEqual(gaps, [], `Stop must stay visible through the rollover: ${order}`);
      const successorStart = fake.timeline.findIndex((entry) => entry.call === "startStream" && entry.id !== retired.id);
      const retiredStop = fake.timeline.indexOf(retired);
      const retiredDelete = fake.timeline.findIndex((entry) => entry.call === "delete");
      assert.ok(successorStart !== -1 && successorStart < retiredStop, `the successor is live before its predecessor is closed: ${order}`);
      assert.ok(retiredDelete > retiredStop, "the retired copy is removed only after it is closed");
      const before = fake.timeline.length;
      if (kind === "progress card") progress.onDelta("Done.");
      await progress.finalize({ content: kind === "progress card" ? "Done." : "A".repeat(300), usage: {} });
      assert.equal(fake.session, "active", "delivery clears Stop");
      assert.ok(fake.timeline.length > before);
    });
  }
}

test("a mid-turn close Slack refuses for its session_status is sent once more without it, then never again", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const fake = stopVisibilityClient({ dm: true });
  const stops = [];
  const realStream = fake.client.chatStream;
  fake.client.chatStream = (args) => {
    const stream = realStream(args);
    const stop = stream.stop;
    stream.stop = async (payload = {}) => {
      stops.push(payload.session_status || "");
      if (payload.session_status) throw Object.assign(new Error("invalid_arguments"), { data: { error: "invalid_arguments" } });
      return stop(payload);
    };
    return stream;
  };
  const progress = startProgress("stream", fake.client, `D_STOP_REFUSED_${++cardChannelSeq}`, "1797106801.072850", {
    isDM: true, authorId: "U_MEMBER", teamId: "T1",
  });
  progress.onEvent({ kind: "tool_use", id: "sleep", name: "Bash", target: "sleep 600" });
  await cardReady();
  for (let i = 0; i < 28; i += 1) { t.mock.timers.tick(20_000); await cardReady(); await cardReady(); }
  assert.deepEqual(stops, ["processing", "", ""],
    "the first close is retried bare and every later close on that thread goes bare");
  assert.equal(fake.timeline.filter((entry) => entry.call === "delete").length, 2, "both retired copies are removed");
  progress.onDelta("Done.");
  await progress.finalize({ content: "Done.", usage: {} });
});
