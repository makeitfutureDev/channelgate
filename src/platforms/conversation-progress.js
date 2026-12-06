import { runtimeStatusLabel } from "../gateway/model-info.js";
import { INITIAL_TURN_STATUS, statusFor } from "../gateway/turn-status.ts";

// Show identifiers only: tool arguments, results and reasoning payloads never belong in status.
function identifier(value) {
  return String(value || "").replace(/[^a-zA-Z0-9 ._:()·[\]-]/g, "").trim().slice(0, 160);
}

function toolName(name) {
  const value = identifier(name) || "tool";
  if (!value.startsWith("mcp__")) return value;
  const [server, ...tool] = value.slice(5).split("__");
  return [server, tool.join("__")].filter(Boolean).join(" · ");
}

// This surface's wording for the shared status (gateway/turn-status.ts): a compact phase, never a
// tool's target or a reasoning summary. Null where it has no words (the answer being composed).
function phaseLabel(status) {
  switch (status.kind) {
    case "tool":
      return `${status.phase === "running" ? "Using" : status.phase === "failed" ? "Error in" : "Finished"} ${toolName(status.name)}`;
    case "thinking": return "Thinking";
    case "queued": return `Waiting for a gateway run slot (position ${Number(status.position) || 1})`;
    case "notice":
    case "quiet":
    case "engine_note": return "Working; waiting for the engine";
    case "subagents": return "Working";
    default: return null;
  }
}

// A working-style connector that shows liveness with a typing indicator: its declared
// `typingIndicator` (Teams) or a `typing` method. Its placeholder is never edited with heartbeats.
export function typingProgress(connector) {
  return connector?.progressStyle === "working" && (connector.typingIndicator === true || typeof connector.typing === "function");
}

// One write in flight and one coalesced latest status. Heartbeats continue every 30 seconds;
// phase changes arrive sooner, bounded by both a conservative floor and the surface edit budget.
// Stop discards queued status and drains the current write before the final answer can replace it.
export function createConversationProgress({ connector, message, placeholder, adapter, log = console, intervalMs = 30000, now = Date.now }) {
  // Teams keeps only its initial working placeholder, replaced by the final answer, and proves
  // liveness with its typing indicator. Detailed status must never become a separate reply block.
  // A working-style surface WITHOUT a typing indicator (Google Chat) keeps the same placeholder but
  // edits a compact heartbeat into it below: a static line would look exactly like a dead run.
  const working = connector.progressStyle === 'working';
  if (typingProgress(connector)) {
    let stopped = false;
    let pending = null;
    let timer = null;
    const controller = new AbortController();
    const typing = () => {
      if (stopped || pending || typeof connector.typing !== "function") return;
      pending = Promise.resolve().then(() => {
        if (!stopped) return connector.typing({ conversationId: message.rawConversationId,
          threadKey: message.threadKey, signal: controller.signal });
      }).catch(err => {
        if (!stopped) {
          // A client/tenant without typing support still has the visible working placeholder.
          log.warn?.(`[${adapter.id}] typing indicator unavailable: ${err?.message || err}`);
          stopped = true;
          if (timer) clearInterval(timer);
        }
      }).finally(() => { pending = null; });
    };
    if (typeof connector.typing === "function") {
      typing();
      // Typing is transient. Refresh without overlap and within the per-thread request budget.
      timer = setInterval(typing, 4000);
      timer.unref?.();
    }
    return { phase() {}, activity() {}, runtime() {}, event() {}, async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      controller.abort();
      await pending;
    } };
  }

  const started = now();
  const minGap = Math.max(3000, 1000 / (adapter.capabilities.editsPerSecond || 1));
  let lastActivity = started;
  let lastWrite = -Infinity;
  let state = "Working";
  let runtime = "";
  let runtimeFacts = null;
  let pending = Promise.resolve();
  let updating = false;
  let stopped = false;
  let dirty = false;
  let scheduled = null;
  let statusState = INITIAL_TURN_STATUS;

  const update = () => {
    if (stopped) return;
    // A working-style heartbeat only ever edits its own placeholder; it never posts a new block.
    if (working && !(placeholder?.messageId && adapter.capabilities.messageEdit)) return;
    dirty = true;
    if (updating || scheduled) return;
    const delay = minGap - (now() - lastWrite);
    if (delay > 0) {
      scheduled = setTimeout(() => { scheduled = null; update(); }, delay);
      scheduled.unref?.();
      return;
    }
    const elapsed = Math.floor((now() - started) / 1000), quiet = Math.floor((now() - lastActivity) / 1000);
    const agents = statusState.subagents;
    const text = working
      ? `⏳ Agent is working — ${state}${runtime ? ` · ${runtime}` : ""} · ${elapsed}s elapsed · last activity ${quiet}s ago${agents.size ? ` · ${agents.size} subagent(s) running` : ""}. Still connected.`
      : `${runtime ? `${runtime} · ` : ""}${state} — ${elapsed}s elapsed; last activity ${quiet}s ago; ${agents.size} subagent(s) running. Still connected.`;
    const chunk = adapter.formatOutbound(text).chunks[0] || { text };
    dirty = false;
    lastWrite = now();
    updating = true;
    pending = Promise.resolve().then(() => placeholder?.messageId && adapter.capabilities.messageEdit
      ? connector.edit({ conversationId: placeholder.conversationId || message.rawConversationId, messageId: placeholder.messageId, text: chunk.text, mentions: chunk.mentions || [] })
      : connector.post({ conversationId: message.rawConversationId, threadKey: placeholder?.threadKey || message.threadKey, text: chunk.text, mentions: chunk.mentions || [] }))
      .catch((err) => log.warn?.(`[${adapter.id}] progress update failed: ${err?.message || err}`))
      .finally(() => { updating = false; if (dirty) update(); });
  };
  const phase = (label) => {
    if (stopped) return;
    lastActivity = now();
    if (state === label) return;
    state = label;
    update();
  };
  const timer = setInterval(update, Math.max(30000, intervalMs));
  timer.unref?.();
  return {
    phase,
    activity() { phase("Working"); },
    runtime({ engine = "", model = "", effort = "" } = {}) {
      if (stopped || (!engine && !model)) return;
      runtimeFacts = { engine, model, effort };
      runtime = identifier(runtimeStatusLabel(runtimeFacts));
      update();
    },
    event(event) {
      if (stopped) return;
      const step = statusFor(event, statusState);
      statusState = step.state;
      // The CLI reported the model it actually runs; it fills in only what nothing configured.
      if (event?.kind === "runtime_model" && event.model && runtimeFacts && !runtimeFacts.model) {
        runtimeFacts = { ...runtimeFacts, model: event.model };
        runtime = identifier(runtimeStatusLabel(runtimeFacts));
      }
      const label = step.status ? phaseLabel(step.status) : null;
      if (!label) lastActivity = now();
      else {
        phase(label);
        // The subagent count is part of the heartbeat line even when the phase did not change.
        if (step.status.kind === "subagents") update();
      }
    },
    async stop() {
      stopped = true;
      dirty = false;
      clearInterval(timer);
      if (scheduled) clearTimeout(scheduled);
      scheduled = null;
      await pending;
    },
  };
}
