// Select the access requested by the message a verified person sent. Read the selector before
// adding quoted history, attachments, question drafts or model text. The run resolves live rank.
export function foregroundAudience(text: string, { isDM, sudo, maySelect = true }: { isDM: boolean; sudo: boolean; maySelect?: boolean }): { text: string; privateAccess?: boolean } {
  if (isDM || sudo) return { text };
  const directive = maySelect && /^\s*\/private(?:\s+|$)/i.exec(text);
  return directive ? { text: text.slice(directive[0].length), privateAccess: true } : { text, privateAccess: false };
}

// Synthetic event IDs and missing provider timestamps do not establish a chat history boundary.
export function slackMessageTime(ts: unknown): number | undefined {
  if (typeof ts !== 'string' || !/^\d{10}(?:\.\d{1,6})?$/.test(ts)) return undefined;
  const [seconds, fraction = ""] = ts.split(".");
  return Number(seconds) * 1000 + Number(fraction.padEnd(3, "0").slice(0, 3));
}

// A form can contain the requester's saved drafts and attachments from a private turn. A reply
// continuing that form must never append them to the shared project transcript.
export function foregroundRunFacts(privateAccess: boolean | undefined, messageTimeMs?: number, personalForm = false) {
  return {
    ...(privateAccess === undefined ? {} : { privateAccess: personalForm || privateAccess }),
    ...(typeof messageTimeMs === 'number' && Number.isSafeInteger(messageTimeMs) && messageTimeMs > 0 ? { messageTimeMs } : {}),
  };
}
