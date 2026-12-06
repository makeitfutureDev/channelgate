// Generated from ui/contracts/automations.ts by npm run build:ui.
// The Automations board's and ROI page's API (src/web/activity.js, src/web/routes/schedules.js,
// src/gateway/automations-view.js). API v3 added the person's saved day ranges: they live on their
// user record, never in the browser, and reach a page as boot `prefs` (ui/contracts/boot.ts) and,
// on the admin dashboard, as GET /api/automation-board/preferences.
/** The day ranges the board offers (src/gateway/automations-view.js BOARD_WINDOWS). */
export const AUTOMATION_BOARD_DAYS = [1, 7, 30];
/** The day ranges the ROI page offers (src/gateway/roi.js ROI_WINDOWS). */
export const AUTOMATION_ROI_DAYS = [7, 30, 90];
/** The ranges a person has until they choose (the server's defaults). */
export const AUTOMATION_DEFAULT_PREFERENCES = { automationDays: 7, roiDays: 30 };
/**
 * The synthetic conversation of API runs that started in no conversation (src/gateway/api-runs.js
 * API_CHANNEL_ID): it has no chat system, so nothing links to it.
 */
export const API_CONVERSATION_ID = "cg-api";
