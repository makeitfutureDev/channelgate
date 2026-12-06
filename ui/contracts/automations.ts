// The Automations board's and ROI page's API (src/web/activity.js, src/web/routes/schedules.js,
// src/gateway/automations-view.js). API v3 added the person's saved day ranges: they live on their
// user record, never in the browser, and reach a page as boot `prefs` (ui/contracts/boot.ts) and,
// on the admin dashboard, as GET /api/automation-board/preferences.

/** The day ranges the board offers (src/gateway/automations-view.js BOARD_WINDOWS). */
export const AUTOMATION_BOARD_DAYS = [1, 7, 30] as const;
/** The day ranges the ROI page offers (src/gateway/roi.js ROI_WINDOWS). */
export const AUTOMATION_ROI_DAYS = [7, 30, 90] as const;
export type AutomationBoardDays = typeof AUTOMATION_BOARD_DAYS[number];
export type AutomationRoiDays = typeof AUTOMATION_ROI_DAYS[number];

/** A person's saved ranges; 7 and 30 days until they choose. */
export interface AutomationPreferences { automationDays: AutomationBoardDays; roiDays: AutomationRoiDays }

/**
 * The body of POST /activity/<id>/api/automations/preferences (with X-CG-CSRF) and of the admin
 * PUT /api/automation-board/preferences: one or both ranges, nothing else. The answer is the
 * saved AutomationPreferences; a value outside its set, an unknown key or an empty body is a 400.
 */
export interface AutomationPreferencesUpdate { days?: AutomationBoardDays; roiDays?: AutomationRoiDays }

/**
 * The admin answer (409) when the signed-in administrator account has no linked chat user to
 * store the ranges on. The page then keeps the choice in memory for the tab's life.
 */
export interface AutomationPreferencesUnlinked { code: "preference_unlinked"; error: string }
