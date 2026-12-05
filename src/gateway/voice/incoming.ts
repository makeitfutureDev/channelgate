// Durable owner-scoped device registration and single-use incoming-call invitations.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { getIosCallConfig, getVoiceCallConfig } from "../../config/settings.js";
import { getChannelMeta, getChannelEntry, getUser } from "../../config/store.js";
import { isAuthorized } from "../modes.js";
import { isSlackThreadParticipant } from "../slack-threads.js";
import { liveConnector } from "../../platforms/live.js";
import { platformOfConversation } from "../../platforms/ids.js";
import { postNotice } from "../../platforms/notify.js";
import { logEvent } from "../../util/logger.js";
import { pushConfigReady, sendVoipPush, type PushConfig, type PushDevice, type PushResult } from "./apns.ts";
import {
  releaseStaleNoticeClaims, missExpiredRingingCalls, failStuckAcceptingCalls, deleteSettledCallsBefore,
  dueScheduledCalls, ringScheduledCall, failRingingCall, abandonNoticesOfCallsRungBefore, callsWithNoticeDue,
  claimCallNotice, settleCallNotice, releaseCallNotice, listOwnerDevices, deviceByToken, saveDevice,
  deleteOwnerDevice, cancelScheduledCall, ownerDeviceForApp, countOwnerCallsSince, ownerPendingOrRecentCall,
  inIncomingCallAdmission, insertIncomingCall, ownerPushDevices, deleteRejectedDevice, ringingCallByToken,
  answerRingingCall, markCallAccepted, failIncomingCall, ownerCallSummaries,
} from "./incoming-store.ts";
import type { Invitation } from "./incoming-store.ts";

export interface InviteTarget { ownerId: string; channelId: string; threadTs: string }
export interface DeviceInput { platform?: unknown; kind?: unknown; token?: unknown; bundleId?: unknown; environment?: unknown; name?: unknown }
export interface RegisteredDevice { id: string; name: string; bundleId: string; environment: "sandbox" | "production"; lastSeen: number }
export interface IncomingCallSummary { id: string; title: string; status: string; createdAt: number; scheduledAt: number }
export interface IncomingCallService {
  registerDevice(ownerId: string, input: DeviceInput): { ok: boolean; id: string };
  listDevices(ownerId: string): RegisteredDevice[];
  removeDevice(ownerId: string, id: string): { ok: boolean };
  cancel(ownerId: string, id: string): { ok: boolean };
  preflight(target: InviteTarget, title: string, inMinutes?: number): Promise<void>;
  request(target: InviteTarget, title: string, inMinutes?: number): Promise<{ ok: boolean; id: string; delivered: number; scheduledAt: number; expiresAt: number }>;
  accept<T extends { id: string }>(ownerId: string, token: string, start: (target: InviteTarget, reason: string) => Promise<T>): Promise<T>;
  decline(ownerId: string, token: string): Promise<{ ok: boolean }>;
  expire(): void;
  flushNotices(): Promise<void>;
  start(): void;
  stop(): void;
}
interface Dependencies {
  config?: () => PushConfig;
  now?: () => number;
  voiceEnabled?: () => boolean;
  authorize?: (target: InviteTarget) => Promise<boolean>;
  send?: (config: PushConfig, device: PushDevice, payload: Record<string, unknown>, id: string) => Promise<PushResult>;
  notify?: (invitation: Invitation, outcome: string) => Promise<void>;
}
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const error = (message: string, status = 400) => Object.assign(new Error(message), { status });
// An outcome notice that cannot be posted is retried with a doubling wait (30 seconds up to 30
// minutes, measured from the ring) and abandoned six hours after the ring.
const NOTICE_RETRY_MIN_MS = 30_000, NOTICE_RETRY_MAX_MS = 30 * 60_000, NOTICE_GIVE_UP_MS = 6 * 3600_000;
async function currentAccess(target: InviteTarget): Promise<boolean> {
  const user = await getUser(target.ownerId);
  const entry = await getChannelEntry(target.channelId);
  if (!user || (!user.approved && !user.isAdmin) || !entry) return false;
  const meta = await getChannelMeta(entry.slug);
  return Boolean(meta && isAuthorized(meta, target.ownerId, entry.isDM, { isAdminUser: user.isAdmin === true, isApprovedUser: user.approved === true })
    && isSlackThreadParticipant(target.channelId, target.threadTs, target.ownerId));
}
export function createIncomingCalls(deps: Dependencies = {}): IncomingCallService {
  const config = deps.config || getIosCallConfig;
  const now = deps.now || Date.now;
  const authorize = deps.authorize || currentAccess;
  const send = deps.send || sendVoipPush;
  const voiceEnabled = deps.voiceEnabled || (() => { const c = getVoiceCallConfig(); return c.enabled && Boolean(c.apiKey); });
  const notify = deps.notify || (async (invitation, outcome) => {
    const connector = liveConnector(platformOfConversation(invitation.channel_id));
    if (!connector) throw new Error("Conversation connector unavailable.");
    const notice = { conversationId: invitation.channel_id, threadKey: invitation.thread_ts, text: `📞 Incoming agent call: ${outcome}.` };
    await postNotice(connector, notice);
  });
  const targetOf = (row: Invitation): InviteTarget => ({ ownerId: row.owner_id, channelId: row.channel_id, threadTs: row.thread_ts });
  function expire() {
    releaseStaleNoticeClaims(now() - 60_000);
    missExpiredRingingCalls(now());
    failStuckAcceptingCalls(now() - 60_000);
    deleteSettledCallsBefore(now() - 7 * 86400_000);
  }
  async function flushNotices() {
    expire();
    const due = dueScheduledCalls(now());
    for (const row of due) {
      // Claim before asynchronous checks, so two processes cannot deliver the same schedule.
      const token = randomBytes(32).toString("base64url");
      if (!ringScheduledCall(row.id, digest(token), now() + 45_000)) continue;
      try {
        if (now() - row.ring_ms > 60_000 || !(await authorize(targetOf(row)))) throw error("Scheduled call expired or access ended.");
        await deliver(row.id, targetOf(row), row.title, token);
      } catch { failRingingCall(row.id); }
    }
    // Give up on a notice that has been tried and is still failing long after its call: the row
    // becomes ordinary history (and is swept with it) instead of being retried for ever.
    const abandoned = abandonNoticesOfCallsRungBefore(now() - NOTICE_GIVE_UP_MS);
    for (const row of abandoned) void logEvent("incoming_call_notice_abandoned", { channel: row.channel_id, author: row.owner_id, invitation: row.id, outcome: row.status });
    // notice_claim_ms is the last attempt. Untried notices go first, so stuck ones cannot starve them.
    const rows = callsWithNoticeDue(now(), NOTICE_RETRY_MAX_MS, NOTICE_RETRY_MIN_MS);
    for (const row of rows) {
      if (!claimCallNotice(row.id, now())) continue;
      try { await notify(row, row.status); settleCallNotice(row.id); }
      catch { releaseCallNotice(row.id); }
    }
  }
  function listDevices(ownerId: string): RegisteredDevice[] {
    // Tokens and token hashes never appear in a listing response.
    return listOwnerDevices(ownerId);
  }
  function registerDevice(ownerId: string, input: DeviceInput) {
    const c = config();
    const token = typeof input.token === "string" ? input.token.toLowerCase() : "";
    if (!ownerId || input.platform !== "ios" || input.kind !== "voip" || input.bundleId !== c.bundleId
        || !/^[a-f0-9]{32,512}$/.test(token) || token.length % 2 || typeof input.environment !== "string" || !["sandbox", "production"].includes(input.environment)) throw error("Invalid iPhone registration.");
    const old = deviceByToken(token, c.bundleId, String(input.environment));
    const id = old?.id || randomUUID();
    if ((!old || old.owner_id !== ownerId) && listDevices(ownerId).length >= 10) throw error("Remove an old device before registering another.", 429);
    const name = typeof input.name === "string" ? input.name.trim().slice(0, 80) : "iPhone";
    saveDevice({ id, ownerId, token, bundleId: c.bundleId, environment: String(input.environment), name, createdMs: now(), lastSeenMs: now() });
    return { ok: true, id };
  }
  function removeDevice(ownerId: string, id: string) {
    deleteOwnerDevice(ownerId, id);
    return { ok: true };
  }
  function cancel(ownerId: string, id: string) {
    cancelScheduledCall(ownerId, id);
    return { ok: true };
  }
  // Every refusal that needs no write. The approval gate asks it BEFORE posting a card; request()
  // asks it again when the approved call is applied, because state can change in between.
  async function admissible(target: InviteTarget, title: string, inMinutes: number): Promise<void> {
    const c = config();
    if (!pushConfigReady(c) || !voiceEnabled()) throw error("Incoming calls are not configured. Ask an administrator to configure iPhone calls.", 503);
    if (!/^[A-Z0-9_]{1,32}$/.test(target.channelId) || !/^\d{1,13}\.\d{1,6}$/.test(target.threadTs)
        || !(await authorize(target))) throw error("Current conversation access is required.", 403);
    if (typeof title !== "string" || !title.trim() || title.length > 160) throw error("Give a call reason of 1–160 characters.");
    if (!Number.isInteger(inMinutes) || inMinutes < 0 || inMinutes > 10080) throw error("Delay must be 0–10080 whole minutes.");
    expire();
    if (!ownerDeviceForApp(target.ownerId, c.bundleId)) throw error("No iPhone registered. Sign in to the iPhone app and enable incoming calls.", 409);
  }
  function admitRate(ownerId: string): void {
    const recent = countOwnerCallsSince(ownerId, now() - 3600_000);
    const active = ownerPendingOrRecentCall(ownerId, now() - 60_000);
    if (active || recent.n >= 10) throw error("An incoming call is pending or the call limit was reached. Try later.", 429);
  }
  async function preflight(target: InviteTarget, title: string, inMinutes = 0) {
    await admissible(target, title, inMinutes);
    admitRate(target.ownerId);
  }
  async function request(target: InviteTarget, title: string, inMinutes = 0) {
    await admissible(target, title, inMinutes);
    // Serialize admission with an immediate transaction: concurrent runs cannot ring twice.
    const id = randomUUID(), token = randomBytes(32).toString("base64url");
    inIncomingCallAdmission(() => {
      admitRate(target.ownerId);
      insertIncomingCall({ id, ownerId: target.ownerId, channelId: target.channelId, threadTs: target.threadTs, tokenHash: inMinutes ? "" : digest(token),
        title: title.trim(), status: inMinutes ? "scheduled" : "ringing", createdMs: now(), expiresMs: inMinutes ? 0 : now() + 45_000, ringMs: now() + inMinutes * 60_000 });
    });
    if (inMinutes) return { ok: true, id, delivered: 0, scheduledAt: now() + inMinutes * 60_000, expiresAt: 0 };
    const delivered = await deliver(id, target, title.trim(), token);
    return { ok: true, id, delivered, scheduledAt: 0, expiresAt: now() + 45_000 };
  }
  async function deliver(id: string, target: InviteTarget, title: string, token: string) {
    const c = config();
    if (!pushConfigReady(c) || !voiceEnabled()) throw error("Incoming calls are disabled.", 503);
    const devices = ownerPushDevices(target.ownerId, c.bundleId);
    let delivered = 0;
    await Promise.all(devices.map(async device => {
      try {
        const result = await send(c, device, { aps: { "content-available": 1 }, uuid: id, channelId: target.channelId,
          threadTs: target.threadTs, title: title.trim(), agent: "ChannelGate", token }, id);
        if (result.status === 200) delivered++;
        else if (result.status === 410 || result.reason === "BadDeviceToken" || result.reason === "DeviceTokenNotForTopic") {
          // Delete only this registration, and only if ownership still matches.
          deleteRejectedDevice(device.id, target.ownerId);
        }
      } catch { /* Never expose APNs credentials, tokens or raw transport errors. */ }
    }));
    if (!delivered) {
      failRingingCall(id);
      throw error("Apple did not accept the incoming call. Check APNs configuration and device registration.", 502);
    }
    return delivered;
  }
  async function claim(ownerId: string, token: string, status: "accepting" | "declined") {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw error("Call invitation is unavailable.", 404);
    expire();
    const row = ringingCallByToken(ownerId, digest(token), now());
    if (!row || !(await authorize(targetOf(row)))) throw error("Call invitation is unavailable.", 404);
    if (!answerRingingCall(row.id, status, now())) throw error("Call invitation was already handled.", 409);
    return row;
  }
  async function accept<T extends { id: string }>(ownerId: string, token: string, start: (target: InviteTarget, reason: string) => Promise<T>): Promise<T> {
    if (!pushConfigReady(config()) || !voiceEnabled()) throw error("Call invitation is unavailable.", 404);
    const row = await claim(ownerId, token, "accepting");
    try {
      const call = await start(targetOf(row), row.title);
      markCallAccepted(row.id, call.id);
      return call;
    } catch (e) {
      failIncomingCall(row.id);
      throw e;
    }
  }
  async function decline(ownerId: string, token: string) { await claim(ownerId, token, "declined"); await flushNotices(); return { ok: true }; }
  let timer: ReturnType<typeof setInterval> | undefined;
  function start() {
    if (timer) return;
    timer = setInterval(() => { void flushNotices().catch(() => {}); }, 5000);
    timer.unref();
    void flushNotices().catch(() => {});
  }
  function stop() { if (timer) clearInterval(timer); timer = undefined; }
  return { registerDevice, listDevices, removeDevice, cancel, preflight, request, accept, decline, expire, flushNotices, start, stop };
}
let singleton: ReturnType<typeof createIncomingCalls> | undefined;
export function incomingCalls(): IncomingCallService { return singleton ||= createIncomingCalls(); }
/** Test seam: replace (or, with no argument, reset) the process-wide service. */
export function __setIncomingCallsForTests(service?: IncomingCallService): void { singleton = service; }

export function getIncomingCallList(ownerId: string): IncomingCallSummary[] {
  return ownerCallSummaries(ownerId);
}
