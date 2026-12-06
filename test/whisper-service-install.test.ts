// A system-service install must provision local Whisper where the DAEMON reads it, and "Voice
// notes on" must never pass for "installed". Regression for a gateway whose setup ran as root
// (choice and assets in /root/.channelgate) while the service read /var/lib/channelgate: the
// setting was unset (= on), nothing was installed, and every voice note fell through.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { settingsPageSource, settingsReleased } from "./settings-release.js";

ensureTestEnv();
const { whisperStatus, findFfmpeg, whisperUnavailableReason } = await import("../src/gateway/whisper-status.ts");
const { resolveServiceWhisperChoice } = await import("../scripts/service-whisper-choice.ts");
// Both are checked JavaScript with inferred option types; the tests pass partial fixtures.
type Loose = (...args: any[]) => Promise<any>;
const runWhisperSetup = (await import("../scripts/configure-whisper.mjs")).runWhisperSetup as Loose;
const prepareVoiceAttachments = (await import("../src/platforms/voice.js")).prepareVoiceAttachments as Loose;

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

test("status: off is never ready; on names every missing piece; complete is ready", () => {
  assert.deepEqual(whisperStatus({ enabled: false, ffmpeg: () => "/usr/bin/ffmpeg", exists: () => true }), { enabled: false, ready: false, missing: [] });
  assert.deepEqual(whisperStatus({ enabled: true, ffmpeg: () => null, exists: () => false }), { enabled: true, ready: false, missing: ["ffmpeg", "whisper.cpp", "speech model"] });
  assert.deepEqual(whisperStatus({ enabled: true, ffmpeg: () => "/usr/bin/ffmpeg", cliPath: "/cli", modelPath: "/model", exists: (file) => file === "/cli" }), { enabled: true, ready: false, missing: ["speech model"] });
  assert.deepEqual(whisperStatus({ enabled: true, ffmpeg: () => "/usr/bin/ffmpeg", exists: () => true }), { enabled: true, ready: true, missing: [] });
  assert.match(whisperUnavailableReason({ enabled: true, ready: false, missing: ["ffmpeg"] }), /turned on but not installed on this server \(missing: ffmpeg\)/);
  assert.match(whisperUnavailableReason({ enabled: false, ready: false, missing: [] }), /turned off/);
});

test("ffmpeg is found through PATH or an absolute override, and only when executable", () => {
  const dir = tempDir("cg-test-ffmpeg-");
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const ffmpeg = path.join(bin, "ffmpeg");
  writeFileSync(ffmpeg, "#!/bin/sh\n");
  chmodSync(ffmpeg, 0o644);
  assert.equal(findFfmpeg({ PATH: bin }), null, "a non-executable file is not ffmpeg");
  chmodSync(ffmpeg, 0o755);
  assert.equal(findFfmpeg({ PATH: `/nonexistent${path.delimiter}${bin}` }), ffmpeg);
  assert.equal(findFfmpeg({ PATH: bin, WHISPER_FFMPEG_PATH: path.join(dir, "absent") }), null);
  assert.equal(findFfmpeg({ PATH: "", WHISPER_FFMPEG_PATH: ffmpeg }), ffmpeg);
});

test("service install choice: flag > CG_INSTALL_WHISPER > service setting > setup's choice > default on", () => {
  const dir = tempDir("cg-test-whisper-choice-");
  const file = (name: string, value: unknown) => {
    const target = path.join(dir, name);
    writeFileSync(target, JSON.stringify(value === undefined ? {} : { whisperEnabled: value }));
    return target;
  };
  const setupOff = file("setup-off.json", false);
  const serviceOn = file("service-on.json", true);
  const serviceUnset = file("service-unset.json", undefined);
  // The production case: setup recorded a choice under root; the service has none yet.
  assert.deepEqual(resolveServiceWhisperChoice({ serviceSettingsFile: serviceUnset, setupSettingsFile: setupOff }), { enabled: false, source: "setup" });
  assert.deepEqual(resolveServiceWhisperChoice({ serviceSettingsFile: serviceOn, setupSettingsFile: setupOff }), { enabled: true, source: "service" });
  assert.deepEqual(resolveServiceWhisperChoice({ env: { CG_INSTALL_WHISPER: "yes" }, serviceSettingsFile: serviceUnset, setupSettingsFile: setupOff }), { enabled: true, source: "environment" });
  assert.deepEqual(resolveServiceWhisperChoice({ args: ["--with-whisper"], env: { CG_INSTALL_WHISPER: "no" }, setupSettingsFile: setupOff }), { enabled: true, source: "flag" });
  assert.deepEqual(resolveServiceWhisperChoice({ serviceSettingsFile: path.join(dir, "missing.json"), setupSettingsFile: path.join(dir, "also-missing.json") }), { enabled: true, source: "default" });
  // Setup ran as the service account itself: its file IS the service's, never a second source.
  assert.deepEqual(resolveServiceWhisperChoice({ serviceSettingsFile: serviceUnset, setupSettingsFile: serviceUnset }), { enabled: true, source: "default" });
  assert.throws(() => resolveServiceWhisperChoice({ args: ["--with-whisper", "--without-whisper"] }), /both/);
  assert.throws(() => resolveServiceWhisperChoice({ env: { CG_INSTALL_WHISPER: "maybe" } }), /CG_INSTALL_WHISPER/);
});

test("setup before a service install records the choice without downloading into the wrong home", async () => {
  const saved: unknown[] = [];
  let provisions = 0;
  const enabled = await runWhisperSetup({
    args: ["--with-whisper", "--record-only"],
    save: (patch: unknown) => saved.push(patch),
    provision: async () => { provisions += 1; },
    write: () => {},
  });
  assert.equal(enabled, true);
  assert.deepEqual(saved, [{ whisperEnabled: true }]);
  assert.equal(provisions, 0);
});

test("installers: setup defers to the service installer, which provisions as the service account", () => {
  const install = read("scripts/install.sh");
  assert.match(install, /if \[ "\$NO_SERVICE" -eq 0 \]; then[\s\S]*configure-whisper\.mjs "\$\{WHISPER_ARGS\[@\]\}" --record-only[\s\S]*else[\s\S]*configure-whisper\.mjs "\$\{WHISPER_ARGS\[@\]\}"/);
  const systemd = read("scripts/install-systemd.sh");
  assert.match(systemd, /--with-whisper\|--without-whisper\) WHISPER_ARGS\+=/);
  assert.match(systemd, /service-whisper-choice\.ts"[\s\S]*--service-settings "\$SERVICE_HOME\/config\/settings\.json" --setup-settings "\$SETUP_ROOT\/config\/settings\.json"/);
  // ffmpeg is a host package: root installs it. The runtime and models land in the service root.
  assert.match(systemd, /"\$NODE_BIN" "\$APP_DIR\/scripts\/install-whisper\.mjs" --deps-only/);
  assert.match(systemd, /run_as_service "\$NODE_BIN" "\$APP_DIR\/scripts\/configure-whisper\.mjs" "\$WHISPER_FLAG"/);
  assert.doesNotMatch(systemd, /^[^#]*(?<!run_as_service )"\$NODE_BIN" "\$APP_DIR\/scripts\/configure-whisper\.mjs"/m, "configure-whisper never runs as root");
  // The Whisper step comes after the service account and its podman setup exist.
  assert.ok(systemd.indexOf("configure-whisper.mjs") > systemd.indexOf("build-image.mjs"));
  assert.match(read("scripts/install-whisper.mjs"), /args\.includes\("--deps-only"\)/);
});

test("Teams and Google Chat name the missing pieces instead of failing generically", async () => {
  const message = { text: "", attachments: [{ name: "clip.wav", contentType: "audio/wav" }] };
  const result = await prepareVoiceAttachments(message, ["/fixture/1-clip.wav"], {
    status: { enabled: true, ready: false, missing: ["ffmpeg", "speech model"] },
    transcribe: async () => assert.fail("an uninstalled Whisper must not be invoked"),
  });
  assert.equal(result.transcripts.length, 0);
  assert.match(result.failureNotice, /not installed on this server \(missing: ffmpeg, speech model\)/);
  assert.match(result.failureNotice, /npm run whisper:install/);
});

test("admin UI shows the missing pieces under the Voice notes switch", () => {
  assert.match(read("src/web/routes/settings.js"), /whisperStatus: whisperStatus\(\)/);
  if (settingsReleased()) {
    // The Settings page of the dashboard release (ui/admin-pages/settings/general.ts).
    const page = settingsPageSource();
    assert.match(page, /id: "set-whisper-status", hidden: true/);
    assert.match(page, /whisperStatusText\(s\.whisperStatus/);
    assert.match(page, /Turned on, but not installed on this server — missing \$\{missing\.join\(", "\)\}/);
    return;
  }
  assert.match(read("public/index.html"), /id="set-whisper-status" hidden/);
  const app = read("public/app.js");
  assert.match(app, /paintWhisperStatus\(s\.whisperStatus\)/);
  assert.match(app, /Turned on, but not installed on this server — missing \$\{missing\.join\(", "\)\}/);
});
