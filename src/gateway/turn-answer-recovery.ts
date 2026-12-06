import { getChannelEntry, getChannelMeta } from "../config/store.js";
import { conversationSurface, hasConversationSurface, type SurfaceConnection } from "../platforms/conversation-surface.ts";
import { DEFAULT_PLATFORM } from "../platforms/registry.js";
import { assertChannelMembership } from "./channel-membership.js";
import { canResumeDelegated } from "./delegated-turn.ts";
import { assertQuestionAccess } from "./question-access.js";
import { checkMessageAdmission } from "./message-flow.ts";
import { recoverTurnAnswers, type SavedAnswer } from "./turn-answer.ts";

type Manager = { snapshot(): { connected: boolean; teamId?: string | null; botUserId?: string | null }; getClient(): object | null };

// The live connection a saved answer goes out on: the default chat system's is the manager boot
// hands this loop; every other chat system's comes from its own conversation surface.
function connectionFor(platform: string, manager: Manager): SurfaceConnection | null {
  if (platform !== DEFAULT_PLATFORM) return conversationSurface(platform).connection();
  const state = manager.snapshot();
  const client = state.connected ? manager.getClient() : null;
  return client ? { client, workspaceId: String(state.teamId || ""), botUserId: String(state.botUserId || "") } : null;
}

export async function recoverConnectedTurnAnswers(slack: Manager, now = Date.now()) {
  async function route(saved: SavedAnswer, ambiguous: boolean) {
    if (!hasConversationSurface(saved.platform)) return false as const;
    const surface = conversationSurface(saved.platform);
    const connection = connectionFor(saved.platform, slack);
    if (!connection?.client) return false as const;
    const { client } = connection;
    if (!saved.identity || surface.deliveryIdentity(connection) !== saved.identity) return false as const;
    const entry = await getChannelEntry(saved.channelId);
    if (!entry || entry.slug !== saved.slug || entry.disabled || entry.archived || entry.deleted) return "cancel" as const;
    const meta = await getChannelMeta(entry.slug);
    if (!meta || meta.disabled || meta.archived || meta.deleted) return "cancel" as const;
    // A chat system that verifies the bot's membership after a reconnect (its
    // `botMembershipVerification` capability) holds the answer until that is done.
    assertChannelMembership({ ...meta, platform: saved.platform, channelId: saved.channelId });
    const { denial } = await checkMessageAdmission({ actorId: saved.authorId, isDM: saved.isDM,
      meta, slug: saved.slug, threadKey: saved.sessionKey });
    if (denial) return "cancel" as const;
    // An answer to a request sent on a person's behalf (a call, their DM) needs their access again.
    // Access is asked for the thread's session key; on some chat systems the reply address differs.
    if ((saved.access === "voice" || saved.access === "delegated") && !await canResumeDelegated(client, { ...saved, threadKey: saved.sessionKey || saved.threadKey })) return "cancel" as const;
    if (saved.access === "question") await assertQuestionAccess(saved, client);
    const text = ambiguous || saved.preview ? `Recovered reply (an earlier copy may already be visible)\n\n${saved.text}` : saved.text;
    return () => surface.deliverSaved(client, saved, text);
  }
  await recoverTurnAnswers(route, now);
}

export function startTurnAnswerRecovery(slack: Manager) {
  let running = false;
  let stopped = false;
  async function tick() {
    if (running || stopped) return;
    running = true;
    try { await recoverConnectedTurnAnswers(slack); }
    catch (error) { console.warn("[reply] saved answer recovery failed", (error as Error).name); }
    finally { running = false; }
  }
  const timer = setInterval(() => void tick(), 30_000);
  timer.unref();
  void tick();
  return () => { stopped = true; clearInterval(timer); };
}
