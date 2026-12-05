// Card payloads carry data, never authority. Identity comes only from the verified activity envelope.
import { messageCard, ADAPTIVE_CARD_TYPE } from "./cards.js";
import { splitConversationId } from "./activity.js";
import { isConversationId, validateServiceUrl } from "./api.js";
import { isQuestionAction } from "../question-forms.ts";
import { CUSTOM_ANSWER_CHARS } from "../../gateway/question-form.ts";
// The largest form `ask_questions` allows (gateway/questions.js): 20 written answers of
// CUSTOM_ANSWER_CHARS, at up to three bytes a character, plus the choices and the record's id.
const QUESTION_FORM_DATA_BYTES = 20 * CUSTOM_ANSWER_CHARS * 3 + 8_192;
const SCOPES = new Set(["thread", "conversation", "channel", "user", "gateway", "once", "always", "forever"]);
const RESERVED = new Set(["__proto__", "prototype", "constructor", "actorId", "userId", "senderId", "conversationId", "tenantId", "serviceUrl", "aadObjectId"]);
const plain = value => value && typeof value === "object" && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
// Action.Execute errors use an invoke response envelope, not a transport failure. Messages are
// fixed at the call sites: never return submitted values or internal exception text to a client.
export function teamsCardErrorResponse(activity, status, code, message) {
  // A message action opens and continues its window with composeExtension invokes. Their errors
  // are a window too: a renderable card, never a submitted value or a transport failure.
  if (activity?.type === "invoke" && ["task/fetch", "composeExtension/fetchTask", "composeExtension/submitAction"].includes(activity.name)) {
    // Fetch opens a window: return a renderable card even when the controls expired.
    // A bare error/message response can leave the client showing its generic reachability error.
    return { status: 200, body: { task: { type: "continue", value: {
      title: "Action unavailable", width: "medium", height: "small",
      card: { contentType: ADAPTIVE_CARD_TYPE, content: messageCard({ title: "Action unavailable", text: message }) },
    } } } };
  }
  if (activity?.type === "invoke" && activity.name === "task/submit") {
    return { status: 200, body: { task: { type: "message", value: message } } };
  }
  if (activity?.type === "invoke" && activity.name === "adaptiveCard/action") {
    return { status: 200, body: { statusCode: status, type: "application/vnd.microsoft.error", value: { code, message } } };
  }
  return { status, body: { error: message } };
}
export function isTeamsCardInteraction(activity) {
  if (activity?.type === "invoke") return true;
  return activity?.type === "message" && plain(activity.value) && typeof activity.value.cgAction === "string";
}
export function normalizeTeamsInteraction(activity) {
  const value = activity?.value;
  if (!plain(value)) throw new Error("Card input must be an object");
  const execute = activity.type === "invoke" && activity.name === "adaptiveCard/action";
  if (activity.type === "invoke" && !execute && !["task/fetch", "task/submit", "composeExtension/submitAction"].includes(activity.name)) throw new Error("Unsupported Teams invoke action");
  const supplied = execute ? value.action?.data : value.data && plain(value.data) ? value.data : value;
  if (!plain(supplied)) throw new Error("Invalid card form data");
  const verb = execute ? value.action?.verb || supplied.cgAction : supplied.cgAction;
  if (typeof verb !== "string" || !/^[a-z][a-z0-9_.-]{0,79}$/.test(verb)) throw new Error("Invalid card action");
  // A question form is the one card whose inputs are long by design: its largest allowed form must
  // be submittable. Every other card keeps the small bound.
  if (Buffer.byteLength(JSON.stringify(supplied)) > (isQuestionAction(verb) ? QUESTION_FORM_DATA_BYTES : 16_384)) throw new Error("Invalid card form data");
  if (execute && value.action.type !== "Action.Execute" && value.action.type !== "Action.Submit") throw new Error("Unsupported card action type");
  const data = {};
  for (const [key, item] of Object.entries(supplied)) {
    if (RESERVED.has(key) || key === "cgAction" || key === "msteams") continue;
    if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean" && item !== null) throw new Error("Card inputs must be scalar values");
    if (typeof item === "string" && item.length > 8000) throw new Error("Card input is too long");
    data[key] = item;
  }
  if (Object.hasOwn(data, "scope") && !SCOPES.has(data.scope)) throw new Error("Unsupported card scope");
  const actorId = activity.from?.id;
  const split = splitConversationId(activity.conversation?.id);
  if (!actorId || !isConversationId(actorId) || !split.conversationId || !isConversationId(split.conversationId)) throw new Error("Card action requires a complete actor and conversation");
  const serviceUrl = validateServiceUrl(activity.serviceUrl);
  if (!serviceUrl) throw new Error("Invalid card service URL");
  return { action: verb, data, actorId, aadObjectId: activity.from?.aadObjectId || "", conversationId: `teams:${split.conversationId}`,
    nativeConversationId: split.conversationId, threadKey: split.threadKey, tenantId: activity.channelData?.tenant?.id || activity.conversation?.tenantId || "",
    serviceUrl, invokeName: activity.type === "invoke" ? activity.name : "", activityId: String(activity.id || ""), responseMessageId: String(activity.replyToId || "") };
}
export function createTeamsInteractionHandler({ dispatch, authorize = null } = {}) {
  if (typeof dispatch !== "function") throw new TypeError("Teams card interaction dispatch is required");
  return async (activity, options = {}) => {
    let interaction;
    try { interaction = normalizeTeamsInteraction(activity); }
    catch { return teamsCardErrorResponse(activity, 400, "BadRequest", "Invalid card action. Reopen the controls before trying again."); }
    // The business dispatcher must check approval ownership and current channel/user permissions.
    try {
      if (authorize && !await authorize(interaction)) return teamsCardErrorResponse(activity, 403, "Forbidden", "Not allowed to use these controls.");
      return await dispatch(interaction, options);
    } catch {
      if (["task/fetch", "task/submit"].includes(interaction.invokeName)) {
        return teamsCardErrorResponse(activity, 400, "BadRequest", "Action could not be completed. Reopen the controls in the original conversation to check your access and try again.");
      }
      return { status: 200, body: { statusCode: 200, type: ADAPTIVE_CARD_TYPE,
        value: messageCard({ title: "Action could not be completed", text: "Reopen the controls to check the current state before trying again." }) } };
    }
  };
}
