// Admin REST API over the on-disk config store. Edits persist immediately and take effect on
// the next message (the runner re-provisions the folder from meta every time). Tokens are
// returned to the (auth-gated, localhost) admin UI so it can reveal them behind the eye toggle;
// a token is only overwritten on save when a non-empty value is sent (else the stored one stays).
//
// This file is the aggregator: the routes live in one resource module each — settings.js
// (settings/secrets/update/daemon/slack/fs/skills/mcp), observability.js (audit/dashboard/
// active-runs), approvals.js (pending approvals + resolving one without a Slack client),
// schedules.js, channels.js (dms + channels + memory + instructions), users.js —
// with shared shape-cleaners in helpers.js. The resource routers are mounted here in the same
// order the routes were originally registered, so every URL, method, and match order is
// unchanged.
import { Router } from "express";
import { startUpdate } from "../../gateway/updater.js";
import { listMakeToolboxTools } from "../../gateway/make-toolbox.js";
import { createSettingsRouter } from "./settings.js";
import { createObservabilityRouter } from "./observability.js";
import { createApprovalsRouter } from "./approvals.js";
import { createSchedulesRouter } from "./schedules.js";
import { createChannelsRouter } from "./channels.js";
import { createUsersRouter } from "./users.js";
import { createSkillsRouter } from "./skills.js";
import { createSystemHealthRouter } from "./system-health.js";
import { createApiTokensRouter } from "./api-tokens.js";
import { createSubscriptionsRouter } from "./subscriptions.js";
import { createLicensesRouter } from "./licenses.js";
import { createGatewayGuideRouter } from "./gateway-guide.ts";
import { createDepartmentsRouter } from "./departments.ts";
import { PLATFORM_IDS, platformFor } from "../../platforms/registry.js";

export function createAdminRouter({
  slack,
  transports = null,
  instanceId = "",
  startGatewayUpdate = startUpdate,
  restartCoordinator,
  testMakeToolbox = listMakeToolboxTools,
  // The versioned dashboard release store, for the live feed's `release` events.
  ui = null,
} = {}) {
  const router = Router();

  router.use(createSettingsRouter({ slack, transports, instanceId, startGatewayUpdate, restartCoordinator }));
  router.use(createObservabilityRouter({ ui }));
  router.use(createSubscriptionsRouter());
  router.use(createSystemHealthRouter());
  router.use(createApprovalsRouter({ slack }));
  router.use(createSchedulesRouter({ slack }));
  router.use(createChannelsRouter({ slack, testMakeToolbox }));
  router.use(createUsersRouter({ slack }));
  // Departments: named groups of people with managers (src/gateway/departments.ts).
  router.use(createDepartmentsRouter());
  router.use(createSkillsRouter());
  router.use(createApiTokensRouter());
  router.use(createLicensesRouter());
  // Settings → Chat operating manual: the admin-saved pages, compare, keep and reset.
  router.use(createGatewayGuideRouter());
  // A chat system's own admin routes (the Teams doctor): the adapter's optional `adminRouter`
  // service (src/platforms/contract.js ADAPTER_SERVICES), behind this router's admin auth stack.
  for (const id of PLATFORM_IDS) {
    const adapter = platformFor(id);
    if (typeof adapter?.adminRouter === "function") router.use(adapter.adminRouter({ transports }));
  }

  return router;
}
