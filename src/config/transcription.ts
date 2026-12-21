export const GEMINI_TRANSCRIPTION_MODELS = ["gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-helium"] as const;

export function transcriptionOverride(name: unknown) {
  switch (String(name || "").toLowerCase()) {
    case "tlocal": return "local";
    case "tcloud": return "cloud";
    default: return "";
  }
}

/** Read one leading directive in the person's message. Never read a directive from media content. */
export function transcriptionDirective(text: string) {
  const match = /^\s*:\s*(tlocal|tcloud)(?=\s|$)\s*/i.exec(String(text || ""));
  return { text: match ? text.slice(match[0].length) : text, override: transcriptionOverride(match?.[1]) };
}
