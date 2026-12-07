// Generated from ui/contracts/thread-settings.ts by npm run build:ui.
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
export {};
