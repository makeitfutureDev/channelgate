// On-demand Google Drive sync (gateway/drivesync.js): the per-channel "Sync now" (admin UI + the
// sync_channel_drive agent tool through daemon IPC) and Settings → "Sync all now". Drives the real
// orchestration against a fake rclone so the gating, the per-channel in-flight guard, the recorded
// outcome and the first-run --resync behave exactly as the scheduled sweep does.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();

const { syncChannelNow, syncAllNow, driveSyncStatus, driveSyncStatusAll, handleDriveSyncIpc, resolveSyncConfig, __setDriveSyncLauncher, __setDriveSyncContainerProbe, HOST_LAUNCHER, NEEDS_RESYNC_SUMMARY } = await import("../src/gateway/drivesync.js");
// The fake rclone runs on the host; production launches the pass in a confined container
// (drivesync.test.js covers that argv).
__setDriveSyncLauncher(HOST_LAUNCHER);
// No container runtime is consulted: a test lists the "running" pass containers it wants seen.
const probe = { running: [], removed: [], list: async () => probe.running.slice(), remove: async (names) => { probe.removed.push(...names); probe.running = []; } };
__setDriveSyncContainerProbe(probe);
// Admin notices go through the one admin-alert helper (src/gateway/admin-alerts.ts); its
// direct messages are recorded here, never sent.
const notices = [];
const { __setAdminAlertTransport } = await import("../src/gateway/admin-alerts.ts");
__setAdminAlertTransport({ connectorFor: (platform) => ({ platform }), directMessage: async (connector, message) => { notices.push({ ...message, platform: connector.platform }); return { messageId: String(notices.length) }; } });
const { saveSettings } = await import("../src/config/settings.js");
const { upsertChannelEntry, saveChannelMeta, defaultChannelMeta, setUser } = await import("../src/config/store.js");
await setUser("UDSADMIN1", { name: "Drive Admin", isAdmin: true, approved: true });
await setUser("UDSMEMBER", { name: "Drive Member", approved: true });

const SA_JSON = JSON.stringify({
  type: "service_account",
  project_id: "p",
  private_key: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n",
  client_email: "bot@p.iam.gserviceaccount.com",
});

// A fake rclone: `version` succeeds; a pass waits while `block` exists, records its argv in
// `calls`, and fails with a diagnostic while `fail` exists. A successful pass leaves a one-file
// listing in its --workdir, as a real bisync over a non-empty folder does (an EMPTY listing forces
// the next pass to --resync, drivesync.test.js). Paths are baked in because the child env is the
// gateway's curated one, not this test's.
const fake = tempDir("cg-fake-rclone-");
const bin = path.join(fake, "rclone");
const calls = path.join(fake, "calls");
const block = path.join(fake, "block");
const fail = path.join(fake, "fail");
const wedged = path.join(fake, "wedged"); // while it exists, every non-resync pass aborts like a wedged bisync
const remote = path.join(fake, "remote"); // while it exists, every pass prints its text and aborts (exit 7), as a real one does
writeFileSync(bin, `#!/bin/sh
[ "$1" = version ] && exit 0
while [ -f "${block}" ]; do sleep 0.05; done
echo "$*" >> "${calls}"
if [ -f "${remote}" ]; then cat "${remote}" >&2; exit 7; fi
if [ -f "${wedged}" ] && ! echo "$*" | grep -q -- "--resync"; then echo "ERROR : Bisync critical error: cannot find prior Path1 or Path2 listings, likely due to critical error on prior run" >&2; echo "ERROR : Bisync aborted. Must run --resync to recover." >&2; exit 7; fi
if [ -f "${fail}" ]; then echo "ERROR : Failed to bisync: googleapi: Error 403: insufficient permissions" >&2; exit 2; fi
wd=""; prev=""; for a in "$@"; do [ "$prev" = "--workdir" ] && wd="$a"; prev="$a"; done
if [ -n "$wd" ]; then for side in path1 path2; do printf '# bisync listing v1\\n-        2 - - 2026-09-25T00:00:00Z "f.txt"\\n' > "$wd/fake.$side.lst"; done; fi
exit 0
`);
chmodSync(bin, 0o755);

const readCalls = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) : []);
const until = async (predicate, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await predicate())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
};

async function addChannel(channelId, name, syncDriveFolder) {
  const entry = await upsertChannelEntry(channelId, { name, type: "C", isDM: false });
  await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId, name, type: "C", isDM: false }), syncDriveFolder });
  return entry.slug;
}

test("manual sync obeys the global switch, the key and rclone — same reasons as the schedule", async () => {
  await saveSettings({ driveSyncEnabled: false, driveSyncKeyJson: SA_JSON, driveSyncRclonePath: bin });
  const slug = await addChannel("C_DS_OFF", "ds-off", "https://drive.google.com/drive/folders/FID_OFF_123");
  const off = await syncChannelNow(slug);
  assert.equal(off.ok, false);
  assert.equal(off.started, false);
  assert.match(off.error, /turned off/);
  assert.match((await syncAllNow()).error, /turned off/);

  await saveSettings({ driveSyncEnabled: true, driveSyncKeyJson: "", driveSyncKeyFile: "", driveSyncRclonePath: bin });
  assert.match(resolveSyncConfig().error, /service-account key/);

  await saveSettings({ driveSyncKeyJson: SA_JSON, driveSyncRclonePath: path.join(fake, "missing-rclone") });
  assert.match(resolveSyncConfig().error, /rclone not found/);
  assert.deepEqual(readCalls(), [], "nothing ran while the feature was not armed");
});

test("Sync now runs one channel's pass, records the outcome, and resyncs only the first time", async () => {
  await saveSettings({ driveSyncEnabled: true, driveSyncKeyJson: SA_JSON, driveSyncRclonePath: bin });
  const unlinked = await addChannel("C_DS_NONE", "ds-none", "");
  assert.match((await syncChannelNow(unlinked)).error, /No Google Drive folder/);
  assert.match((await syncChannelNow("no-such-slug")).error, /Unknown channel/);

  const slug = await addChannel("C_DS_ONE", "ds-one", "https://drive.google.com/drive/folders/FID_ONE_123");
  rmSync(calls, { force: true });
  const first = await syncChannelNow(slug, { waitMs: 5000 });
  assert.equal(first.ok, true);
  assert.equal(first.started, true);
  assert.equal(first.done, true);
  assert.equal(first.status.running, false);
  assert.equal(first.status.last.ok, true);
  assert.equal(first.status.last.trigger, "manual");
  assert.equal(first.status.last.firstRun, true);
  const second = await syncChannelNow(slug, { waitMs: 5000, trigger: "admin-ui" });
  assert.equal(second.status.last.firstRun, false);
  assert.equal(second.status.last.trigger, "admin-ui");
  const argv = readCalls();
  assert.equal(argv.length, 2, "exactly this channel's two passes ran (the unlinked channel never did)");
  assert.match(argv[0], /^bisync .*--drive-root-folder-id FID_ONE_123/);
  assert.match(argv[0], /--resync/);
  assert.doesNotMatch(argv[1], /--resync/);
});

test("a running pass is never doubled, and a failure reports a concise reason", async () => {
  await saveSettings({ driveSyncEnabled: true, driveSyncKeyJson: SA_JSON, driveSyncRclonePath: bin });
  const slug = await addChannel("C_DS_BUSY", "ds-busy", "https://drive.google.com/drive/folders/FID_BUSY_123");
  rmSync(calls, { force: true });
  writeFileSync(block, "");
  writeFileSync(fail, "");
  try {
    const started = await syncChannelNow(slug);
    assert.equal(started.started, true);
    assert.equal(started.done, false);
    assert.equal(driveSyncStatus(slug).running, true);
    const again = await syncChannelNow(slug);
    assert.equal(again.ok, true);
    assert.equal(again.busy, true);
    assert.equal(again.started, false);
  } finally {
    rmSync(block, { force: true });
  }
  await until(() => !driveSyncStatus(slug).running);
  rmSync(fail, { force: true });
  const status = driveSyncStatus(slug);
  assert.equal(status.last.ok, false);
  // The concise reason: a Drive 403 is said as the folder's access, with the remedy.
  assert.match(status.last.summary, /cannot be opened by the sync account bot@p\.iam\.gserviceaccount\.com: Google Drive refused access/);
  assert.equal(status.last.tail, undefined, "the raw rclone tail never leaves the daemon");
  assert.equal(readCalls().length, 1, "the busy request did not start a second pass");
});

test("the agent tool's daemon IPC is bounded and needs the capability-bound channel", async () => {
  await saveSettings({ driveSyncEnabled: true, driveSyncKeyJson: SA_JSON, driveSyncRclonePath: bin });
  const slug = await addChannel("C_DS_IPC", "ds-ipc", "https://drive.google.com/drive/folders/FID_IPC_123");
  assert.deepEqual(await handleDriveSyncIpc({ action: "sync" }), { ok: false, error: "missing channel" });
  assert.match((await handleDriveSyncIpc({ action: "rm", slug })).error, /unknown drive sync action/);
  const synced = await handleDriveSyncIpc({ action: "sync", slug, waitMs: 5000 });
  assert.equal(synced.done, true);
  assert.equal(synced.status.last.trigger, "agent");
  const status = await handleDriveSyncIpc({ action: "status", slug });
  assert.equal(status.ok, true);
  assert.equal(status.status.last.ok, true);
});

test("Sync all now sweeps every linked channel once and refuses to stack a second sweep", async () => {
  await saveSettings({ driveSyncEnabled: true, driveSyncKeyJson: SA_JSON, driveSyncRclonePath: bin });
  rmSync(calls, { force: true });
  writeFileSync(block, "");
  let first;
  try {
    first = await syncAllNow();
    assert.equal(first.ok, true);
    assert.equal(first.started, true);
    const again = await syncAllNow();
    assert.equal(again.busy, true);
    assert.equal(again.started, false);
    assert.equal((await driveSyncStatusAll()).sweeping, true);
  } finally {
    rmSync(block, { force: true });
  }
  await until(async () => !(await driveSyncStatusAll()).sweeping);
  const all = await driveSyncStatusAll();
  assert.equal(all.channels.length, first.channels);
  assert.ok(all.channels.every((c) => c.last && c.last.ok), "every linked channel recorded a successful pass");
  assert.equal(readCalls().length, first.channels, "one pass per linked channel, no duplicate sweep");
});

test("a wedged sync says so, DMs the admins once a day, and an admin Resync recovers it", async () => {
  await saveSettings({ driveSyncEnabled: true, driveSyncKeyJson: SA_JSON, driveSyncRclonePath: bin });
  const slug = await addChannel("C_DS_WEDGE", "ds-wedge", "https://drive.google.com/drive/folders/FID_WEDGE_123");
  await syncChannelNow(slug, { waitMs: 5000 }); // the baseline --resync
  rmSync(calls, { force: true });
  notices.length = 0;
  writeFileSync(wedged, "");
  try {
    const failed = await syncChannelNow(slug, { waitMs: 5000 });
    assert.equal(failed.status.last.ok, false);
    assert.equal(failed.status.last.needsResync, true);
    assert.equal(failed.status.last.summary, NEEDS_RESYNC_SUMMARY);
    assert.doesNotMatch(readCalls()[0], /--resync/, "the gateway never resyncs a wedged channel on its own");
    assert.equal(notices.length, 1, "one direct message, to the one admin");
    assert.equal(notices[0].userId, "UDSADMIN1");
    assert.match(notices[0].text, /ds-wedge/);
    assert.match(notices[0].text, /Resync/);

    await syncChannelNow(slug, { waitMs: 5000 }); // still wedged, same day
    assert.equal(notices.length, 1, "at most one notice a day per channel");

    const resynced = await syncChannelNow(slug, { waitMs: 5000, trigger: "admin-ui", resync: true });
    assert.equal(resynced.status.last.ok, true);
    assert.equal(resynced.status.last.needsResync, false);
    assert.equal(resynced.status.last.firstRun, true);
    assert.match(readCalls().at(-1), /--resync/);
  } finally {
    rmSync(wedged, { force: true });
  }
  // Recovered: a later wedge is news again.
  writeFileSync(wedged, "");
  try {
    await syncChannelNow(slug, { waitMs: 5000 });
    assert.equal(notices.length, 2, "a recovered channel's next wedge notifies again");
  } finally {
    rmSync(wedged, { force: true });
  }
});

// rclone v1.75's own output for a FIRST bisync (--resync) against a Drive folder id the service
// account cannot see, as a live pass logged it (drivesync_error tail, colour codes included): the
// 404 is followed by the generic "Must run --resync" advice rclone prints after any critical error.
const ESC = "\u001b";
const FIRST_PASS_404 = [
  `2026/12/14 21:17:58 INFO  : - ${ESC}[34mPath2${ESC}[0m    ${ESC}[35mResync is copying files to${ESC}[0m         - ${ESC}[36mPath1${ESC}[0m`,
  "2026/12/14 21:17:59 ERROR : Google drive root '': error reading source root directory: couldn't list directory: googleapi: Error 404: File not found: ., notFound",
  `2026/12/14 21:17:59 ERROR : ${ESC}[31mBisync critical error: couldn't list directory: googleapi: Error 404: File not found: ., notFound${ESC}[0m`,
  `2026/12/14 21:17:59 ERROR : ${ESC}[31mBisync aborted. Must run --resync to recover.${ESC}[0m`,
  "2026/12/14 21:17:59 NOTICE: Failed to bisync with 2 errors: last error was: bisync aborted",
  "",
].join("\n");
const STEADY_404 = [
  "2026/12/14 21:30:00 ERROR : Google drive root '': error reading destination root directory: couldn't list directory: googleapi: Error 404: File not found: ., notFound",
  `2026/12/14 21:30:00 ERROR : ${ESC}[31mBisync critical error: couldn't list directory: googleapi: Error 404: File not found: ., notFound${ESC}[0m`,
  `2026/12/14 21:30:00 ERROR : ${ESC}[31mBisync aborted. Must run --resync to recover.${ESC}[0m`,
  "",
].join("\n");
const eventsOf = async (slug, name) => (await import("../src/util/logger.js")).readEvents({ limit: 500 }).filter((row) => row.slug === slug && row.event === name);

test("a first pass that cannot open the Drive folder says so, alerts no admin and never asks for a Resync", async () => {
  await saveSettings({ driveSyncEnabled: true, driveSyncKeyJson: SA_JSON, driveSyncRclonePath: bin });
  const slug = await addChannel("C_DS_404", "ds-404", "https://drive.google.com/drive/folders/qa-no-such-folder-404");
  notices.length = 0;
  rmSync(calls, { force: true });
  writeFileSync(remote, FIRST_PASS_404);
  try {
    for (let pass = 0; pass < 2; pass++) {
      const failed = await syncChannelNow(slug, { waitMs: 5000 });
      const last = failed.status.last;
      assert.equal(last.ok, false);
      assert.equal(last.needsResync, false, "a folder that never synced is not a damaged sync state");
      assert.equal(last.unreachable, "not_found");
      assert.equal(last.firstRun, true);
      assert.match(last.summary, /^The Google Drive folder qa-no-such-folder-404 cannot be opened by the sync account bot@p\.iam\.gserviceaccount\.com/);
      assert.match(last.summary, /Share the folder \(Editor\) with bot@p\.iam\.gserviceaccount\.com or correct the folder id/);
      assert.doesNotMatch(last.summary, /Resync|damaged/i);
    }
    assert.equal(notices.length, 0, "nobody gateway-wide is told about a folder that never synced");
    assert.ok(readCalls().every((argv) => /--resync/.test(argv)), "the next pass is a first pass again");
    const errors = await eventsOf(slug, "drivesync_error");
    assert.equal(errors.length, 2);
    assert.ok(errors.every((row) => row.outcome === "unreachable" && row.reason === "not_found" && row.firstPass === true), JSON.stringify(errors));
    assert.deepEqual(await eventsOf(slug, "drivesync_needs_resync"), []);
    assert.deepEqual(await eventsOf(slug, "drivesync_folder_lost"), []);
  } finally {
    rmSync(remote, { force: true });
  }
  // Once the folder is shared the same channel syncs, as a first pass.
  const ok = await syncChannelNow(slug, { waitMs: 5000 });
  assert.equal(ok.status.last.ok, true);
  assert.equal(ok.status.last.unreachable, null);
});

test("a first pass that fails for another reason is retried from the start, with no Resync advice and no alert", async () => {
  await saveSettings({ driveSyncEnabled: true, driveSyncKeyJson: SA_JSON, driveSyncRclonePath: bin });
  const slug = await addChannel("C_DS_FIRSTFAIL", "ds-firstfail", "https://drive.google.com/drive/folders/FID_FIRSTFAIL_1");
  notices.length = 0;
  writeFileSync(remote, "ERROR : Local file system at /w: error reading source root directory: permission denied\nERROR : Bisync critical error: permission denied\nERROR : Bisync aborted. Must run --resync to recover.\n");
  try {
    const failed = await syncChannelNow(slug, { waitMs: 5000 });
    const last = failed.status.last;
    assert.equal(last.needsResync, false);
    assert.equal(last.unreachable, null);
    assert.match(last.summary, /^The first sync pass did not complete: .*permission denied/);
    assert.match(last.summary, /the next pass starts again from the beginning/);
    assert.doesNotMatch(last.summary, /Must run --resync|Resync/);
    assert.equal(notices.length, 0);
    assert.equal((await eventsOf(slug, "drivesync_error"))[0].outcome, "first_pass_failed");
  } finally {
    rmSync(remote, { force: true });
  }
});

test("a conversation that synced before and loses its Drive folder alerts admins once a day, in words of its own", async () => {
  await saveSettings({ driveSyncEnabled: true, driveSyncKeyJson: SA_JSON, driveSyncRclonePath: bin });
  const slug = await addChannel("C_DS_LOST", "ds-lost", "https://drive.google.com/drive/folders/FID_LOST_1234");
  assert.equal((await syncChannelNow(slug, { waitMs: 5000 })).status.last.ok, true); // the baseline
  notices.length = 0;
  writeFileSync(remote, STEADY_404);
  try {
    const failed = await syncChannelNow(slug, { waitMs: 5000 });
    assert.equal(failed.status.last.needsResync, false);
    assert.equal(failed.status.last.unreachable, "not_found");
    assert.doesNotMatch(failed.status.last.summary, /Resync|damaged/i);
    assert.equal(notices.length, 1, "one direct message, to the one admin");
    assert.equal(notices[0].userId, "UDSADMIN1");
    assert.match(notices[0].text, /Google Drive sync for \*ds-lost\* has stopped: the sync account bot@p\.iam\.gserviceaccount\.com can no longer open folder FID_LOST_1234/);
    assert.match(notices[0].text, /share the folder \(Editor\) with bot@p\.iam\.gserviceaccount\.com again/);
    assert.doesNotMatch(notices[0].text, /Resync|its sync state is damaged/);
    await syncChannelNow(slug, { waitMs: 5000 });
    assert.equal(notices.length, 1, "at most one notice a day per channel");
    const lost = await eventsOf(slug, "drivesync_folder_lost");
    assert.equal(lost.length, 1);
    assert.equal(lost[0].reason, "not_found");
    assert.deepEqual(await eventsOf(slug, "drivesync_needs_resync"), []);
    // A quota refusal is passing weather: said in the status, told to nobody.
    writeFileSync(remote, "ERROR : couldn't list directory: googleapi: Error 403: User rate limit exceeded., userRateLimitExceeded\nERROR : Bisync aborted. Must run --resync to recover.\n");
    const quota = await syncChannelNow(slug, { waitMs: 5000 });
    assert.equal(quota.status.last.unreachable, "quota");
    assert.equal(quota.status.last.needsResync, false);
    assert.equal(notices.length, 1);
  } finally {
    rmSync(remote, { force: true });
  }
});

test("a pass never starts beside an earlier pass's container, and an orphan is removed after the grace", async () => {
  await saveSettings({ driveSyncEnabled: true, driveSyncKeyJson: SA_JSON, driveSyncRclonePath: bin });
  const slug = await addChannel("C_DS_ORPH", "ds-orph", "https://drive.google.com/drive/folders/FID_ORPH_123");
  await syncChannelNow(slug, { waitMs: 5000 });
  rmSync(calls, { force: true });
  const orphan = `cg-drivesync-${slug}-0a1b2c3d`;
  probe.running = [orphan];
  probe.removed = [];
  probe.graceMs = 60 * 60 * 1000;
  try {
    const skipped = await syncChannelNow(slug, { waitMs: 5000 });
    assert.equal(skipped.done, true);
    assert.deepEqual(readCalls(), [], "no second bisync beside a running one (it would race for the lock)");
    assert.deepEqual(probe.removed, [], "a possibly-live pass is left alone");

    probe.graceMs = 0; // the same container, now watched for longer than any pass may run
    const ran = await syncChannelNow(slug, { waitMs: 5000 });
    assert.equal(ran.status.last.ok, true);
    assert.deepEqual(probe.removed, [orphan], "the orphan is removed before the pass");
    assert.equal(readCalls().length, 1);
  } finally {
    probe.running = [];
    delete probe.graceMs;
  }
});

test("an rclone that can recover gets --resilient --recover --max-lock; an older one does not", async () => {
  const modern = path.join(fake, "rclone-modern");
  writeFileSync(modern, `#!/bin/sh
[ "$1" = version ] && { echo "rclone v1.75.1"; exit 0; }
exec "${bin}" "$@"
`);
  chmodSync(modern, 0o755);
  await saveSettings({ driveSyncEnabled: true, driveSyncKeyJson: SA_JSON, driveSyncRclonePath: modern });
  const slug = await addChannel("C_DS_RECOV", "ds-recov", "https://drive.google.com/drive/folders/FID_RECOV_123");
  rmSync(calls, { force: true });
  await syncChannelNow(slug, { waitMs: 5000 });
  assert.match(readCalls()[0], /--resilient --recover --max-lock 30m/);

  await saveSettings({ driveSyncRclonePath: bin }); // `version` prints no version: flags withheld
  rmSync(calls, { force: true });
  await syncChannelNow(slug, { waitMs: 5000 });
  assert.doesNotMatch(readCalls()[0], /--recover/);
});
