#!/usr/bin/env node
// Operator helper: open a channel's container in VS Code. The gateway brings the container up and
// holds it — the lease, the editor lease the egress proxy admits it on, the relayed Claude and
// Codex logins and their refresh (src/gateway/terminal-attach.ts) — for as long as the VS Code
// window is open, then releases it. `npm run attach` is the same for a terminal.
//
//   npm run vscode -- <channel id, slug, or exact name> [--lane admin|project]
import { spawn } from "node:child_process";
import { openTerminalAttach, parseAttachArgs } from "../src/gateway/terminal-attach-client.ts";
import { vscodeAttachedContainerUri } from "../src/runtimes/container/vscode.js";
import { prepareRuntimeRoot } from "./agy-login.ts";

const parsed = parseAttachArgs(process.argv.slice(2));
if (!parsed.ok || parsed.args.command.length || parsed.args.clean || parsed.args.engine) {
  console.error("Usage: npm run vscode -- <channel id, slug, or exact name> [--lane admin|project]");
  process.exit(2);
}
prepareRuntimeRoot();

let connection;
try {
  connection = await openTerminalAttach(
    { channel: parsed.args.channel, lane: parsed.args.lane, clean: false, engine: "", purpose: "editor" },
    { onProgress: (line) => console.error(line) },
  );
} catch (error) {
  console.error(String(error?.message || error));
  process.exit(1);
}
const { attached } = connection;
for (const note of attached.notes || []) console.error(`note: ${note}`);
console.log(`Opening ${attached.slug} in ${attached.container}. Close the VS Code window to release the container.`);
console.log("VS Code requires the Dev Containers extension. For Podman, set dev.containers.dockerPath to podman.");
const code = await new Promise((resolve) => {
  const child = spawn("code", ["--wait", "--folder-uri", vscodeAttachedContainerUri(attached.container, attached.workDir)], { stdio: "inherit" });
  const stop = () => { try { child.kill("SIGTERM"); } catch { /* gone */ } };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, stop);
  child.once("error", (error) => { console.error(`could not start code: ${error?.message || error}`); resolve(1); });
  child.once("exit", (exit) => resolve(exit ?? 1));
});
await connection.close();
process.exit(code);
