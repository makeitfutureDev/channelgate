// The mention directory the gateway core hands a live progress card: the name → id snapshot that
// turns the "@Display Name" a model writes into a real mention (format/mentions.js). The core
// asks here instead of importing a chat system. Today the callers are the three that still hold
// a bare client of the default chat system (restart recovery, agent mail's native progress, the
// run API's progress card), so the answer is that chat system's workspace-wide cached directory,
// reached through its adapter. Every other chat system answers per conversation through its
// connector's own `directory(conversationId)`, which those callers do not use.
//
// Same contract as the provider behind it: never throws for a failed refresh (the last good
// snapshot, or an empty one, is served), and a missing client yields the current snapshot.
import { slackMentionDirectory } from "./slack.js";
import type { MentionDirectory } from "./inbound-mentions.ts";

export type { MentionDirectory };

export function getDirectory(client: unknown): Promise<MentionDirectory> {
  return slackMentionDirectory(client);
}
