// Generated from ui/contracts/skills.ts by npm run build:ui.
// Activity → Skills (type-only): the skills a conversation's runs load, or the person's own ("Only
// me"). The routes are in src/web/activity.js over src/gateway/skills-view.js:
//
//   GET  /activity/<id>/api/skills               SkillConversations
//   GET  /activity/<id>/api/skills/<channelId>   SkillsView ("me" is the person's own)
//   POST /activity/<id>/api/skills/<channelId>   {selected: string[]} → SkillsSaved (with X-CG-CSRF)
//
// A refusal of a save the person can act on is `{ error }` (400, 404, 409). Every field a page reads
// is checked again in ui/activity/skill-picker.ts (drawn by Channels for a conversation and by
// Settings for the person's own), so an older or partial answer renders rather than breaks.
export {};
