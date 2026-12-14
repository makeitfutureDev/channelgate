// A second gateway's skill catalog for test/skills-export-not-cut.test.ts: run in a child process
// with a scratch runtime root of its own (so its catalog is a separate database), it fills the
// library from skills-export-library.ts, mints a `sync` token, serves POST /mcp/skills on a
// loopback port and prints `PEER {"url","token"}`. It stays up until its parent kills it.
import express from "express";
import { ensureTestEnv } from "../helpers.js";
import { librarySkills, bigPackage } from "./skills-export-library.ts";

ensureTestEnv();

const prefix = process.argv[2] || "peer";
const count = Number(process.argv[3] || 150);
const catalog: any = await import("../../src/gateway/skills/catalog.js");
const tokens: any = await import("../../src/gateway/skills/tokens.js");
const { mountSkillsPublicRoutes } = await import("../../src/web/skills-mcp.js");

for (const files of [...librarySkills(prefix, count), bigPackage(prefix)]) catalog.putSkillRevision({ files, ownerKind: "local" });
const token = tokens.createAccessToken({ name: "peer sync", scopes: ["read", "sync"] }).token;

const app = express();
mountSkillsPublicRoutes(app, { triggerSync: () => {} });
const server = app.listen(0, "127.0.0.1", () => {
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  process.stdout.write(`PEER ${JSON.stringify({ url: `http://127.0.0.1:${port}`, token })}\n`);
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
