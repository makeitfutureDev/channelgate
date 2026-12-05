// Does this conversation take a post that belongs to no thread? Asked by the core when it holds
// something to post and the message that caused it carried no thread: a Microsoft Teams 1:1 or
// group chat has no reply chains, and a Google Chat event can arrive without a thread name.
//
// Decided from the platform descriptor and the live connector, never from a platform id:
//   - a "root-only" surface has no threads at all, so every post is a top-level one;
//   - a connector that says this conversation has no threads (`supportsThreads`) is believed;
//   - otherwise only a surface declared `mixedThreading` (threads in SOME conversation kinds) has
//     thread-less conversations. Its connectors map an empty or foreign key to "post at the top
//     level" (`threadFor`). Google Chat's connector cannot tell a threaded space from a flat one
//     without a lookup and answers `supportsThreads` true for every space, which is why the
//     descriptor's flag decides there.
// Where every conversation is threaded (Slack), a missing thread key is a missing address and the
// answer is no: the caller keeps refusing, as it did before this question existed.
import { platformOfConversation } from "./ids.js";
import { platformOr } from "./registry.js";
import { liveConnector } from "./live.js";

interface ThreadingFacts { threading?: string; mixedThreading?: boolean }
interface ThreadAware { supportsThreads?: (conversationId: string) => boolean }

export function postsWithoutThread(conversationId: unknown): boolean {
  const id = String(conversationId || "");
  if (!id) return false;
  const adapter = platformOr(platformOfConversation(id)) as { id: string; capabilities: ThreadingFacts };
  const { threading, mixedThreading } = adapter.capabilities;
  if (threading !== "native") return true;
  const connector = liveConnector(adapter.id) as ThreadAware | null;
  let threaded: boolean | undefined;
  try { threaded = connector?.supportsThreads?.(id); } catch { threaded = undefined; }
  return threaded === false || mixedThreading === true;
}
