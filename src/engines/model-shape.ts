// The shape of a model name. A model value flows straight into the harness's --model / -m flag;
// a typo'd or arbitrary string breaks every later turn of the conversation. Accept only the
// harness aliases and the known model-id families (Claude: opus/sonnet/haiku aliases + claude-*;
// Codex: gpt-*, o<n>*, codex*; Antigravity: gemini-*, e.g. gemini-3.1-pro-low; Qwen: the
// QwenCloud catalog's own families — qwen*/glm-*/deepseek-*/kimi-*/minimax-*/auto, which a live
// `/models` fetch can extend at any time, so the shape is a family match, not a fixed list).
//
// This is a shape gate only: which license may run a model is the adapter's own answer
// (./registry.js modelBelongsToEngine), and a name an administrator listed on a license is
// admitted by that list (isLicenseListedModel).
const MODEL_RE = /^(?:best|fable|haiku|opusplan|opus|sonnet|(?:opus|sonnet)\[1m\]|claude-[a-z0-9][a-z0-9.[\]-]*|gpt-[a-z0-9][a-z0-9.-]*|o[0-9][a-z0-9.-]*|codex(?:-[a-z0-9.-]+)?|gemini-[a-z0-9][a-z0-9.-]*|auto|qwen[0-9][a-z0-9._-]*|qwen-[a-z0-9._-]+|glm-[a-z0-9._-]+|deepseek-[a-z0-9._-]+|kimi-[a-z0-9._-]+|minimax-[a-z0-9._-]+|[a-z0-9._-]+\/[a-z0-9._:/-]+)$/;

export function isValidModel(value: unknown): boolean {
  const v = String(value || "").trim().toLowerCase();
  // Bedrock model/inference-profile IDs are a different vocabulary, with version colons and
  // optional account ARNs. This is a shape gate; the selected adapter still validates ownership.
  if (v.length <= 2048 && /^(?:arn:aws(?:-us-gov)?:bedrock:[a-z0-9-]+:\d{12}:(?:application-)?inference-profile\/[a-z0-9._:-]+|(?:(?:us|eu|apac|global|us-gov)\.)?anthropic\.claude-[a-z0-9][a-z0-9.:_-]*(?:\[1m\])?)$/.test(v)) return true;
  if (!v || v.length > 64 || /\s/.test(v)) return false;
  return MODEL_RE.test(v);
}
