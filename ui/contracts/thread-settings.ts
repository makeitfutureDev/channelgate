// One thread's Settings (type-only): what the thread runs on, or what the conversation it is in
// runs on by default (`scope=channel`), through the settings layer's JSON routes as the Activity
// router mounts them for a thread the person takes part in (src/web/activity-thread-settings.ts):
//
//   GET  /activity/<id>/api/conversations/<channel>/settings?thread=<t>&scope=<s>           ThreadSettingsList
//   GET  /activity/<id>/api/conversations/<channel>/settings/options?thread=<t>&scope=<s>&key=<k>&draft=<json>
//                                                                                          ThreadSettingOptions
//   GET  /activity/<id>/api/conversations/<channel>/settings/shown?thread=<t>&scope=<s>     ThreadSettingsShown
//   POST /activity/<id>/api/conversations/<channel>/settings?thread=<t>  ThreadSettingsChange → ThreadSettingsAnswer
//
// A refusal answers with its code's status (400, 403, 409 for `stale`, 501) and
// { ok: false, refusal }; the page's own admission refuses with 400, 401 or 403 and { error }.
// Nothing here is a secret value: a secret setting's view carries `configured` and at most its
// last four characters (src/gateway/settings/types.ts SettingView), and this dialog draws only the
// four runtime settings. Every field the dialog reads is checked again in
// ui/views/thread-settings.ts, so an older or partial answer renders rather than breaks.

export type ThreadSettingsScope = "thread" | "channel";

export interface ThreadSettingOption {
  value: string;
  label: string;
  note?: string;
  /** The stored value, listed so the form tells the truth, which this person cannot choose again. */
  locked?: true;
  /** Accepted only through an approval card. */
  card?: true;
}

/** One setting as the server shows it: its value, where an inherited value comes from, its choices, why it is locked. */
export interface ThreadSettingView {
  key: string;
  scope?: ThreadSettingsScope;
  label: string;
  kind?: string;
  /** What is stored at this scope ("" or [] when nothing is). A secret's is `{ configured }` only. */
  value: unknown;
  /** A stored secret's last four characters, never more. */
  last4?: string;
  /** What applies after inheritance. */
  effective: unknown;
  /** `session`: the engine session the thread already has keeps it (a harness or license only). */
  inheritedFrom: "channel" | "template" | "gateway" | "session" | null;
  options: ThreadSettingOption[] | null;
  /**
   * The values this person may choose here now, without a card (a choice's option values, a
   * toggle's true and false); null where the server judges no list (text, a list of licenses).
   * Absent in an answer from an older server.
   */
  accepts?: unknown[] | null;
  editable: boolean;
  /** Why it cannot be changed, in words; "" when it can. */
  reason: string;
}

export interface ThreadSettingsList { settings: ThreadSettingView[] }

export interface ThreadSettingOptions { options: ThreadSettingOption[] }

/** The stored rows (or the conversation's stored fields) the form was filled from, sent back as `expected`. */
export interface ThreadSettingsShown { expected: Record<string, unknown> }

export interface ThreadSettingsChange {
  scope: ThreadSettingsScope;
  changes: { key: string; value: unknown }[];
  expected: Record<string, unknown> | undefined;
}

export interface ThreadSettingRefusal { code: string; key?: string; text: string }

export interface ThreadSettingOutcome { key: string; label?: string; said: string }

export type ThreadSettingsAnswer =
  | { ok: true; changed: ThreadSettingOutcome[]; notes: string[]; working?: true }
  | { ok: false; refusal: ThreadSettingRefusal };
