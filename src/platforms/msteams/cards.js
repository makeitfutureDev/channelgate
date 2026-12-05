// Native Teams cards. Text and lists are bounded at rendering, with an explicit preview notice.
export const ADAPTIVE_CARD_TYPE = "application/vnd.microsoft.card.adaptive";
const SCOPES = new Set(["thread", "conversation", "channel", "user", "gateway", "once", "always", "forever"]);
const MAX_CARD_BYTES = 24_000;
export function boundedText(value, max = 2400) {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, Math.max(0, max - 35))}\n[Preview truncated — open details]` : text;
}
const block = (text, extra = {}) => ({ type: "TextBlock", text: boundedText(text), wrap: true, ...extra });
const card = (title, body = [], actions = []) => ({ $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.4", body: [block(title, { weight: "Bolder", size: "Medium" }), ...body], ...(actions.length ? { actions } : {}) });
function action(title, verb, data = {}, associatedInputs = "auto") {
  const payload = { ...data, cgAction: verb };
  return { type: "Action.Execute", title: boundedText(title, 80), verb, data: payload, associatedInputs,
    fallback: { type: "Action.Submit", title: boundedText(title, 80), data: payload, associatedInputs } };
}
export function adaptiveCardAttachment(value) {
  if (value?.type !== "AdaptiveCard" || !Array.isArray(value.body)) throw new Error("A valid AdaptiveCard is required");
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_CARD_BYTES) throw new Error("Adaptive card exceeds the supported preview size");
  return { contentType: ADAPTIVE_CARD_TYPE, content: value };
}
export function messageCard({ title = "ChannelGate", text = "" } = {}) { return card(title, [block(text)]); }
export function approvalCard({ id, title = "Approval requested", details = "", target = "", approvalType = "", scopes = ["once"], actionData = {}, approveText = "Approve", denyText = "Deny" } = {}) {
  const allowed = scopes.map(item => typeof item === "string" ? item : item.value).filter(scope => SCOPES.has(scope));
  if (!id || !allowed.length) throw new Error("Approval requires an id and supported scopes");
  const body = [block(details || target || approvalType || "Review this request before approving.")];
  if (allowed.length > 1) body.push({ type: "Input.ChoiceSet", id: "scope", label: "Approval scope", choices: allowed.map(value => ({ title: value, value })), value: allowed[0], isRequired: true });
  body.push({ type: "Input.Text", id: "comment", label: "Optional changes requested (a comment refuses the current action)", isMultiline: true, maxLength: 4000 });
  const data = { ...actionData, id: String(id), ...(allowed.length === 1 ? { scope: allowed[0] } : {}) };
  return card(title, body, [action(approveText || "Approve", "approval.respond", { ...data, decision: "approve" }),
    action(denyText || "Deny", "approval.respond", { ...data, decision: "deny" }, "none"),
    action("Request changes", "approval.respond", { ...data, decision: "deny" })]);
}
