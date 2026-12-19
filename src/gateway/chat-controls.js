// The same controls on all three chat systems. Task-bearing commands stay in their normal queue.
import { sessionSelection } from "./chat-selection.js";
import { setThreadEffort } from "./thread-engine.js";
import { effortBelongsToModel, fallbackEffortFor } from "../engines/registry.js";
import { goalStatus } from "./chat-work.js";
import { rewind } from "./chat-checkpoints.js";
import { diagnostics } from "./chat-diagnostics.js";
import { askSideQuestion, SIDE_QUESTION_STARTED } from "./side-question.js";

export async function chatControl(ctx, text, reply) {
  const { channelId, slug, sessionKey, actor, meta, lane } = ctx;
  const [, name, raw = ""] = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim().toLowerCase());
  const arg = raw.trim();
  if (name === "goal") return reply(goalStatus(channelId, sessionKey, ["stop", "clear"].includes(arg), actor, ctx.isAdmin));
  if (name === "btw") {
    const started = await askSideQuestion({ channelId, slug, sessionKey, authorId: actor, question: text.trim().slice(4).trim(), post: reply });
    return reply(started.refused || SIDE_QUESTION_STARTED);
  }
  if (name === "rewind") return reply(await rewind(ctx, arg));
  if (name === "persistent") {
    const { engine, model, effort, inherited, rawEffort } = await sessionSelection(slug, sessionKey, meta);
    if (!effortBelongsToModel("persistent", engine, model)) return reply("Persistent effort requires GPT-6.3 Astra on Codex. Select it with /model first.");
    if (arg === "status" || (arg === "off" && effort !== "persistent" && rawEffort !== "persistent"))
      return reply("Persistent effort is " + (effort === "persistent" ? "on" : "off") + " for this thread.");
    if ((await lane.waiting()).count || lane.isClearing() || lane.work().active.length) return reply("Wait for this session to finish before changing its effort.");
    const reset = inherited === "persistent" ? fallbackEffortFor(engine, model) : "";
    await setThreadEffort(slug, sessionKey, arg === "off" ? reset : "persistent");
    return reply("Persistent effort is " + (arg === "off" ? "off" : "on") + " for this thread.");
  }
  return reply(await diagnostics(ctx, name === "doctor" && arg ? name + " " + arg : name));
}
