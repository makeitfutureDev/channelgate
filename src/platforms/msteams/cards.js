// Native Teams cards. Text and lists are bounded at rendering, with an explicit preview notice.
export const ADAPTIVE_CARD_TYPE = "application/vnd.microsoft.card.adaptive";
const MAX_CARD_BYTES = 24_000;
export function boundedText(value, max = 2400) {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, Math.max(0, max - 35))}\n[Preview truncated — open details]` : text;
}
const block = (text, extra = {}) => ({ type: "TextBlock", text: boundedText(text), wrap: true, ...extra });
const card = (title, body = []) => ({ $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.4", body: [block(title, { weight: "Bolder", size: "Medium" }), ...body] });
export function adaptiveCardAttachment(value) {
  if (value?.type !== "AdaptiveCard" || !Array.isArray(value.body)) throw new Error("A valid AdaptiveCard is required");
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_CARD_BYTES) throw new Error("Adaptive card exceeds the supported preview size");
  return { contentType: ADAPTIVE_CARD_TYPE, content: value };
}
export function messageCard({ title = "ChannelGate", text = "" } = {}) { return card(title, [block(text)]); }
