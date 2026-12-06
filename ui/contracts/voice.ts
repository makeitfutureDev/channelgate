// What a voice call's routes and stream answer (type-only; the server's side is the call routes of
// src/web/activity.js, /activity/<id>/call/*, and the call manager src/gateway/voice/calls.js).
import type { ActivityBoot } from "./boot.ts";

// The voice facts of the boot block (present only when voice calls are on): where the release's
// AudioWorklet is (a release path) and the call's sample rates.
export type VoiceFacts = NonNullable<ActivityBoot["voice"]>;

// A conversation to call into: a conversation id of any chat system and, optionally, a thread of
// it. The names are only shown until the gateway says what the call is bound to.
export interface CallTarget {
  channelId: string;
  threadTs?: string;
  channelName?: string;
  title?: string;
}

// The conversation a call is in.
export interface CallBound {
  channelId: string;
  channelName?: string;
  threadTs?: string;
  title?: string;
  topLevel?: boolean;
}

export interface CallTranscriptEntry { who: "caller" | "agent"; text: string; ms?: number }

// A task the voice sent to the agent.
export interface CallTask {
  id: string | number;
  status: string;
  request: string;
  summary?: string;
  activity?: string;
  channelName?: string;
  threadTs?: string;
}

// POST /call/start.
export interface CallStartAnswer {
  id: string;
  provider?: string;
  bound?: CallBound | null;
  minutes?: { text?: string } | null;
}

// POST /call/<id>/switch.
export interface CallSwitchAnswer { bound?: CallBound | null }

// POST /call/<id>/offer (a ChatGPT call): OpenAI's answer to the browser's WebRTC offer.
export interface CallOfferAnswer { sdp?: string }

// One event of GET /call/<id>/events.
export type CallEvent =
  | { type: "state"; status?: string; bound?: CallBound | null; muted?: boolean; listening?: boolean; transcript?: CallTranscriptEntry[]; tasks?: CallTask[] }
  | { type: "ready" }
  | { type: "mute"; muted?: boolean; listening?: boolean; by?: string }
  | ({ type: "bound" } & CallBound)
  | { type: "audio"; data: string }
  | { type: "interrupted" }
  | ({ type: "transcript" } & CallTranscriptEntry)
  | ({ type: "task" } & CallTask)
  | { type: "error"; message?: string }
  | { type: "suspended" }
  | { type: "resumed" }
  | { type: "ended"; reason?: string };

// What the page tells the capture worklet (ui/activity/call-worklet.ts): its processorOptions when
// it is created, and the one message it sends while it runs.
export interface CaptureOptions { targetRate?: number }
export interface CaptureMessage { muted: boolean }
