// When does a module open the gateway database? Answered in a child process with a scratch
// runtime root of its own, where "the database file exists" means "something opened it": after
// the module is imported, and after an optional statement run with the module as `mod`.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "../helpers.js";

const repoRoot = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));

export function databaseOpenProbe(modulePath: string, afterImport = ""): { atImport: boolean; afterStatement: boolean | null } {
  const dir = tempDir("cg-db-open-");
  const script = `
    import { existsSync } from "node:fs";
    const mod = await import(${JSON.stringify(path.join(repoRoot, modulePath))});
    const atImport = existsSync(process.env.CHANNELGATE_DB);
    let afterStatement = null;
    ${afterImport ? `${afterImport}; afterStatement = existsSync(process.env.CHANNELGATE_DB);` : ""}
    console.log("PROBE " + JSON.stringify({ atImport, afterStatement }));
    process.exit(0);`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repoRoot, encoding: "utf8",
    env: { ...process.env, CG_TEST_SCRATCH: dir, CHANNELGATE_DIR: dir, CHANNELGATE_DB: path.join(dir, "gateway.db"), CG_WORKSPACE_DIR: path.join(dir, "workspace") },
  });
  const line = child.stdout.split("\n").find((text) => text.startsWith("PROBE "));
  if (!line) throw new Error(`the probe of ${modulePath} did not answer: ${child.stderr || child.stdout}`);
  return JSON.parse(line.slice(6));
}
