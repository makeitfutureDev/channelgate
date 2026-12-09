// GET /activity/<session>/api/settings/attention (src/web/activity-attention.ts): what needs the
// person on Activity → Settings, drawn as red badges on the top navigation's Settings item and on
// the Settings menu (ui/views/settings-attention.ts, ui/activity/pages/settings.ts).
//
// - `you.connections`: the person's own application accounts whose sign-in lapsed and that
//   Settings → Connections offers Reconnect for; `you.skills` is 0 (the person's own skill requests
//   wait for someone else's decision).
// - `channels`: per conversation the person may set up, only those with something to count:
//   `connections`, its own accounts with a lapsed sign-in (only where the person may change the
//   shared connections), and `skills`, the skill requests waiting there that the person can decide.
// - `total`: the sum, the top navigation's count.

/** One conversation's counts. */
export interface ConversationAttention { channelId: string; connections: number; skills: number }

export interface SettingsAttention {
  you: { connections: number; skills: number };
  channels: ConversationAttention[];
  total: number;
}
