import { PROJECT_TOOLSET } from "../../gateway/project-tools.ts";
import { questionInput } from "../../gateway/questions.js";
import { originForForeground } from "../../gateway/origins.ts";
import { platformOfConversation } from "../../platforms/ids.js";
import { platformOr, platformSupports } from "../../platforms/registry.js";
import { audience } from "../tool-audience.ts";

// Registered by CAPABILITY, never by chat system: wherever a question form can be shown and its
// Submit delivered (`questionForms` — on Google Chat only over the HTTP endpoint connection), in a
// turn a person started in a thread of that chat system. The chat system's adapter shows the form
// (`postQuestionForm`) and says which session keys are real threads of its own (`questionFormThread`).
export function register(server, ctx, { post = null } = {}) {
  const platform = platformOfConversation(ctx.channelId);
  if (!platformSupports(platform, "questionForms")) return;
  const adapter = platformOr(platform);
  const foreground = ctx.origin === originForForeground(platform);
  // Schedules keep their creator as the recipient. Their signed display address is separate
  // from the synthetic engine session; an empty address creates a new thread with the card.
  const scheduled = platformSupports(platform, "scheduledQuestionForms") &&
    (ctx.origin === "schedule" || (ctx.questionThreadKey !== undefined && (foreground || ctx.origin === "recovery")));
  const ownThread = (key) => typeof adapter.questionFormThread === "function" && adapter.questionFormThread(key, ctx.channelId) === true;
  const project = foreground && ctx.toolset === PROJECT_TOOLSET;
  if ((!scheduled && !foreground) || (!ctx.principalTrusted && !project) || !ctx.createdBy ||
    (!scheduled && !ownThread(ctx.threadKey)) ||
    (scheduled && ctx.questionThreadKey !== "" && !ownThread(ctx.questionThreadKey))) return;
  const show = post || ((context, input) => adapter.postQuestionForm(context, input));
  server.registerTool("ask_questions", audience("everyone", {
    description: "Not for approvals: a yes/no sign-off on your plan or an action (\"approve\", \"confirm before you …\") is request_approval, never a question with Approve/Reject options. " +
      "Asks the requesting user clarification questions (choices and free-text answers you need to continue) in this thread using an interactive card or form. " +
      "Supply custom option labels/values; single (up to 4 options), multi (up to 10), or text questions; custom text answers are enabled by default. " +
      "Returns a saved pending request, NOT user answers. Continue only independent work or end this turn; the gateway queues a continuation with answers after the user clicks Submit. " +
      "Do not poll or assume a selected/default answer.",
    inputSchema: questionInput,
  }), async (args) => {
    try {
      const record = await show({ channelId: ctx.channelId, threadKey: scheduled ? ctx.questionThreadKey : ctx.threadKey, authorId: ctx.createdBy, slug: ctx.slug,
        ...(project ? { privateAccess: false } : ctx.privateAccess === true ? { privateAccess: true } : {}),
        ...(scheduled ? { sessionThreadKey: ctx.threadKey, sourceSudo: ctx.sudoSchedule === true } : {}) }, args);
      return ctx.text(`Questions posted (request ${record.id}). Awaiting the requesting user's Submit. Drafts survive restarts; the gateway will continue this thread with the answers. Continue independent work or end this turn. Do not poll, invent answers, or perform work that depends on them.`);
    } catch (error) { return { ...ctx.text(`Could not post questions: ${error.message}`), isError: true }; }
  });
}
