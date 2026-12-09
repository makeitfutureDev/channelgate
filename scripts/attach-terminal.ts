#!/usr/bin/env node
// A terminal in a channel's container, from the gateway machine — what `npm run vscode` is to an
// editor window. The terminal command `/resume` and Settings → Diagnostics offer "on the gateway
// machine" runs this.
//
//   npm run attach -- <channel id | slug | exact name> [--lane admin|project] [--clean] [--engine <license id>] [-- <command…>]
//
// Run it as the gateway's service user, in the gateway's checkout, while the gateway runs. The
// gateway brings the conversation's container up (the admin lane by default; `--lane project` is
// the project authors' container, `--clean` starts in the conversation's clean workspace), holds
// it and its relayed Claude and Codex logins for as long as the command runs, and releases them
// when it ends — also on Ctrl+C, a closed terminal or a kill. Without a command it opens a login
// shell in the conversation's folder. The exit code is the command's. Nothing here reads or
// prints a credential (src/gateway/terminal-attach-client.ts).
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseAttachArgs, runTerminalAttach } from "../src/gateway/terminal-attach-client.ts";
import { prepareRuntimeRoot } from "./agy-login.ts";

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const parsed = parseAttachArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(parsed.error);
    process.exit(2);
  }
  // The daemon's runtime root, as server.js and `npm run agy-login` resolve it: the socket is there.
  prepareRuntimeRoot();
  process.exit(await runTerminalAttach(parsed.args));
}
