// The channel file rules and the mention directory are reached from the gateway core, the web
// doors, the control tools and every chat system through a core home, never through Slack's
// folder: src/gateway/channel-files.ts and src/platforms/mention-directory.ts. Slack's explorer
// keeps the Block Kit views and re-exports the core, so both spellings are one implementation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const core: Record<string, unknown> = await import("../src/gateway/channel-files.ts");
const slackExplorer: Record<string, unknown> = await import("../src/slack/file-explorer.js");
const upload = await import("../src/slack/upload.js");
const slackDirectory = await import("../src/slack/directory.js");
const port = await import("../src/platforms/mention-directory.ts");

test("Slack's explorer re-exports the core file rules instead of carrying its own copy", () => {
  const names = Object.keys(core);
  for (const name of ["resolveVisiblePath", "listVisibleDirectory", "readEditableFile", "writeEditableFile", "saveBrowserUploadedFile",
    "canEditChannelFiles", "isProtectedExportPath", "isProtectedWritePath", "normalizeRelativePath", "explorerRoot", "explorerMounts"]) {
    assert.ok(names.includes(name), `${name} lives in the core`);
  }
  for (const name of names) assert.equal(slackExplorer[name], core[name], `${name} is the core's own export`);
  // The views are Slack's and stay out of the core.
  for (const name of ["buildFilesView", "buildFilePreviewView", "buildFileEditView", "parseExplorerMetadata", "FILES_ACTION_ID"]) {
    assert.ok(name in slackExplorer, `${name} stays in Slack's explorer`);
    assert.equal(name in core, false, `${name} is not core`);
  }
});

test("one size limit serves the explorer, browser uploads and Slack's uploader", () => {
  assert.equal(core.MAX_FILE_UPLOAD_BYTES, 25 * 1024 * 1024);
  assert.equal(upload.MAX_FILE_UPLOAD_BYTES, core.MAX_FILE_UPLOAD_BYTES);
  assert.equal(core.MAX_SHARED_FILE_BYTES, core.MAX_FILE_UPLOAD_BYTES);
  assert.equal(core.MAX_BROWSER_UPLOAD_BYTES, core.MAX_FILE_UPLOAD_BYTES);
});

test("the mention directory port answers with Slack's cached workspace directory", async () => {
  slackDirectory._resetDirectory();
  let calls = 0;
  const client = { users: { list: async () => { calls++; return { members: [{ id: "U1", name: "alex", real_name: "Alex Doe", profile: { display_name: "Alex Doe" } }] }; } } };
  const first = await port.getDirectory(client);
  assert.equal(first.map.get("alex doe"), "U1");
  assert.equal(first, await slackDirectory.getDirectory(client), "the port and Slack serve one snapshot");
  assert.equal(calls, 1, "a fresh snapshot is served from the cache");
  slackDirectory._resetDirectory();
  // No client: the current (empty) snapshot, never a throw.
  assert.equal((await port.getDirectory(null)).map.size, 0);
});
