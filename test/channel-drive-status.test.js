import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { saveSettings } = await import("../src/config/settings.js");
const { register } = await import("../src/mcp/tools/settings.ts");

// The Drive folder's status in the words get_channel_drive_folder used, read where that tool's
// words live on since 0.7.3: the read-only `list_settings` of an SSH session (a chat turn's
// `list_settings` shows the same facts as the `workspace.driveFolder` line).
async function readStatus(engine, link = "", daemon = { available: () => false }) {
  const handlers = new Map();
  register({ registerTool(name, _schema, handler) { handlers.set(name, handler); } }, {
    channelId: "C_DRIVE_STATUS", slug: "drive-status", activeEngine: engine, toolset: "ssh", origin: "ssh_session",
    text: value => value, loadMeta: async () => ({ syncDriveFolder: link }),
    requireAdmin: async () => false, requireChannelAccess: async () => true, verifyCapability: () => ({ ok: false }),
    daemon,
  });
  const listed = await handlers.get("list_settings")();
  // The Drive folder's part of the listing.
  return listed.split("\n\n").filter((part) => /Google Drive|syncs with/.test(part)).join("\n\n");
}

test("unlinked Drive status reports global readiness without promising this channel will sync", async () => {
  saveSettings({ driveSyncEnabled: true, driveSyncKeyFile: "/fixture/service-account.json", driveSyncKeyJson: "" });
  for (const engine of ["claude", "codex"]) {
    const result = await readStatus(engine);
    assert.match(result, /No Google Drive folder is linked/);
    assert.match(result, /Drive sync is enabled and a service-account key is configured/);
    assert.match(result, /Link a folder to this channel to enable its sync/);
    assert.doesNotMatch(result, /will sync|next sweep/);
  }
});

test("linked Drive status retains scheduling and missing global prerequisites", async () => {
  const link = "https://drive.google.com/drive/folders/fixturefolder123";
  for (const engine of ["claude", "codex"]) {
    saveSettings({ driveSyncEnabled: true, driveSyncKeyFile: "/fixture/service-account.json", driveSyncKeyJson: "" });
    assert.match(await readStatus(engine, link), /this folder will sync on the next sweep/);
    saveSettings({ driveSyncEnabled: false, driveSyncKeyFile: "", driveSyncKeyJson: "" });
    const dormant = await readStatus(engine, link);
    assert.match(dormant, /global switch is OFF/);
    assert.match(dormant, /no service-account key is configured/);
    assert.doesNotMatch(dormant, /will sync|next sweep/);
    assert.match(await readStatus(engine), /Not syncing yet/);
  }
});

test("a linked folder the last pass could not open is not promised a sync, and the pass says why", async () => {
  saveSettings({ driveSyncEnabled: true, driveSyncKeyFile: "/fixture/service-account.json", driveSyncKeyJson: "" });
  const link = "https://drive.google.com/drive/folders/fixturefolder404";
  const summary = "The Google Drive folder fixturefolder404 cannot be opened by the sync account bot@p.iam.gserviceaccount.com: Google Drive answers that it does not exist for that account.";
  const daemon = {
    available: () => true,
    call: async () => ({ ok: true, status: { running: false, last: { ok: false, at: Date.UTC(2026, 11, 14, 21, 17, 59), firstRun: true, needsResync: false, unreachable: "not_found", summary } } }),
  };
  for (const engine of ["claude", "codex"]) {
    const result = await readStatus(engine, link, daemon);
    assert.doesNotMatch(result, /will sync on the next sweep/);
    assert.match(result, /this folder will not sync until the problem the last pass reported \(below\) is fixed\. The link is stored\./);
    assert.ok(result.includes(summary), result);
    assert.doesNotMatch(result, /Resync|damaged/);
  }
});
