import path from "node:path";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startLiveDaemonStub, ensureTestEnv, tempDir } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const scratch = ensureTestEnv();
// Beside the scratch gateway root, not under it: a work folder inside the gateway runtime root is
// refused by the work-folder boundary (src/gateway/workdir-boundary.js), as in production.
const workspaceRoot = tempDir("cg-workspace-read-");
const workdir = path.join(workspaceRoot, "project");
const outside = path.join(scratch, "outside-secret.txt");
const slug = "workspace-read";
const channelId = "C_WORKSPACE_READ";
const secret = "workspace-read-secret";
const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { mintGatewayCapability } = await import("../src/gateway/mcp-capability.js");
const daemonStub = await startLiveDaemonStub();
after(() => daemonStub.close());

const resultText = (result) => result.content?.map((item) => item.text || "").join("\n") || "";

async function withGateway(engine, fn, { toolset = "full" } = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["src/mcp/gateway-server.js"],
    cwd: projectRoot,
    stderr: "pipe",
    env: {
      PATH: process.env.PATH || "",
      NODE_ENV: "test",
      CG_TEST_SCRATCH: scratch,
      CHANNELGATE_DIR: scratch,
      CHANNELGATE_DB: path.join(scratch, "gateway.db"),
      CHANNELGATE_SSH_DIR: process.env.CHANNELGATE_SSH_DIR, // never the host's own SSH access directory
      // The daemon signs the toolset into the grant and sets the same value in the environment
      // (src/gateway/mcp.js); the signed claim is the one that decides.
      CG_GATEWAY_CAPABILITY: mintGatewayCapability({ secret, channelId, slug, authorId: "U_WORKSPACE_READ", threadKey: `${engine}.1`, origin: "slack_foreground", engine, toolset: toolset === "full" ? "" : toolset }),
      CG_APPROVAL_SECRET: secret,
      CG_PORT: String(daemonStub.port),
      CG_FS_ROOT: workspaceRoot,
      CG_WORKSPACE_DIR: workspaceRoot,
      CG_TOOLSET: toolset,
      HOME: path.join(scratch, "isolated-home"),
    },
  });
  const client = new Client({ name: `workspace-read-${engine}`, version: "1.0.0" }, { capabilities: {} });
  try {
    await client.connect(transport);
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}

test.before(async () => {
  await mkdir(path.join(workdir, "docs"), { recursive: true });
  await mkdir(path.join(scratch, "isolated-home"), { recursive: true });
  await writeFile(path.join(workdir, "README.md"), "alpha\nneedle here\n");
  await writeFile(path.join(workdir, "docs", "guide.txt"), "another needle\n");
  await writeFile(path.join(workdir, "binary.dat"), Buffer.from([0, 1, 2]));
  await writeFile(path.join(workdir, "oversize.txt"), "x".repeat(64 * 1024 + 1));
  await writeFile(outside, "must not leak\n");
  await symlink(outside, path.join(workdir, "escape.txt"));
  await setUser("U_WORKSPACE_READ", { name: "Workspace Reader", approved: true, isAdmin: false });
  await upsertChannelEntry(channelId, { name: slug, type: "channel", isDM: false });
  // An additional folder beside the work folder (src/gateway/extra-folders.js): reachable as
  // `@mounts/shared` through the same tools, with the same confinement.
  await mkdir(path.join(workspaceRoot, "shared", "sub"), { recursive: true });
  await writeFile(path.join(workspaceRoot, "shared", "sub", "note.txt"), "mounted needle\n");
  await symlink(outside, path.join(workspaceRoot, "shared", "escape.txt"));
  await saveChannelMeta(slug, { channelId, platform: "slack", workDir: workdir, allowBash: false, autoMode: false, adminMode: false, extraFolders: [{ path: path.join(workspaceRoot, "shared"), mode: "ro" }] });
});

// Every shipped harness reads files with tools of its own (engine fact `nativeFileRead`), so the
// gateway does not offer it the workspace_* tools: Claude Code's Read/Glob/Grep, Codex's read
// commands in its read-only sandbox, Qwen through Claude Code's CLI.
for (const engine of ["claude", "codex", "qwen"]) {
  test(`${engine} reads with its own file tools and is not offered the workspace read tools`, async () => {
    for (const toolset of ["full", "ssh", "agent-message"]) {
      await withGateway(engine, async (client) => {
        const names = (await client.listTools()).tools.map((tool) => tool.name);
        assert.ok(names.length > 0, `${engine} ${toolset}: the server lists tools`);
        assert.deepEqual(names.filter((name) => name.startsWith("workspace_")), [], `${engine} ${toolset}: no workspace_* tools`);
      }, { toolset });
    }
  });
}

// A harness the registry does not know is read as one without file tools: the run keeps the
// confined read tools (fail open toward read-only tools, never toward a shell). The same tools a
// harness declaring `nativeFileRead: false` gets, exercised end to end over the stdio entry.
const FILELESS = "fileless-harness";
{
  const engine = FILELESS;
  test("a harness without its own file tools receives the bounded workspace read tools", async () => {
    await withGateway(engine, async (client) => {
      const listedTools = await client.listTools();
      for (const name of ["workspace_list", "workspace_read", "workspace_search"]) {
        assert.ok(listedTools.tools.some((tool) => tool.name === name), `${name} must be available to ${engine}`);
      }

      const listed = resultText(await client.callTool({ name: "workspace_list", arguments: {} }));
      assert.match(listed, /file\tREADME\.md/);
      assert.match(listed, /dir\tdocs/);
      assert.match(listed, /unavailable\tescape\.txt/);

      const read = resultText(await client.callTool({ name: "workspace_read", arguments: { path: "README.md" } }));
      assert.equal(read, "alpha\nneedle here\n");

      const binary = resultText(await client.callTool({ name: "workspace_read", arguments: { path: "binary.dat" } }));
      assert.match(binary, /refused.*binary/i);

      const oversize = resultText(await client.callTool({ name: "workspace_read", arguments: { path: "oversize.txt" } }));
      assert.match(oversize, /refused.*exceeds/i);

      const search = resultText(await client.callTool({ name: "workspace_search", arguments: { query: "needle" } }));
      assert.match(search, /README\.md:2:needle here/);
      assert.match(search, /docs\/guide\.txt:1:another needle/);

      const traversal = resultText(await client.callTool({ name: "workspace_read", arguments: { path: "../outside-secret.txt" } }));
      assert.match(traversal, /refused.*(?:invalid file path|leaves this channel)/i);
      assert.doesNotMatch(traversal, /must not leak/);

      const escaped = resultText(await client.callTool({ name: "workspace_read", arguments: { path: "escape.txt" } }));
      assert.match(escaped, /refused.*points outside/i);
      assert.doesNotMatch(escaped, /must not leak/);

      // The additional folder: listed at the root, readable and searchable under its prefix,
      // confined exactly like the work folder.
      assert.match(listed, /dir\t@mounts\/shared/);
      const mounted = resultText(await client.callTool({ name: "workspace_list", arguments: { path: "@mounts/shared" } }));
      assert.match(mounted, /dir\t@mounts\/shared\/sub/);
      assert.match(mounted, /unavailable\t@mounts\/shared\/escape\.txt/);
      assert.equal(resultText(await client.callTool({ name: "workspace_read", arguments: { path: "@mounts/shared/sub/note.txt" } })), "mounted needle\n");
      assert.match(resultText(await client.callTool({ name: "workspace_search", arguments: { query: "mounted needle" } })), /@mounts\/shared\/sub\/note\.txt:1:mounted needle/);
      const mountEscape = resultText(await client.callTool({ name: "workspace_read", arguments: { path: "@mounts/shared/escape.txt" } }));
      assert.match(mountEscape, /refused.*points outside the mounted folder/i);
      assert.doesNotMatch(mountEscape, /must not leak/);
      assert.match(resultText(await client.callTool({ name: "workspace_read", arguments: { path: "@mounts/nope/x" } })), /No additional folder named/);
    });
  });
}

test("reduced memory-review toolset cannot read the workspace", async () => {
  await withGateway(FILELESS, async (client) => {
    const listed = await client.listTools();
    assert.ok(!listed.tools.some((tool) => tool.name.startsWith("workspace_")));
  }, { toolset: "memory-review" });
});
