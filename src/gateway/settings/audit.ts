// The audit rows of the settings layer.
//
// A conversation-scope change keeps the `channel_meta_changed` event the audited write has always
// produced (src/config/channel-settings-service.ts), and a person-scope change keeps the user
// events with `via` set to the door. What had no row at all was a change to ONE session: its
// harness, license, model or effort. That is the event below.
//
// A secret never reaches a row: `changed` is built by the service from outcomes, and an outcome
// of a secret holds only { configured }.
import { logEvent } from "../../util/logger.js";
import type { SettingDoor, SettingValue } from "./types.ts";

export interface ThreadSettingChange {
  channelId: string;
  slug: string;
  sessionKey: string;
  /** The acting account. */
  actor: string;
  door: SettingDoor;
  /** The door's own label for where the change came from ("chat-command", "teams_settings", …). */
  source: string;
  changed: { key: string; from: SettingValue; to: SettingValue }[];
}

/** One `thread_setting_changed` event for one change to a session. Nothing when nothing changed. */
export async function logThreadSettingChange(row: ThreadSettingChange): Promise<void> {
  if (!row.changed.length) return;
  await (logEvent as (event: string, fields: Record<string, unknown>) => Promise<void>)("thread_setting_changed", {
    channel: row.channelId, slug: row.slug, author: row.actor, thread: row.sessionKey, door: row.door, source: row.source,
    changed: row.changed.map(({ key, from, to }) => ({ key, from, to })),
  });
}
