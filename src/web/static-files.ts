// The only files still served straight from the checkout's public/ folder: fonts and images.
// Scripts, styles and pages are never read from disk (they come from the served anchor commit,
// ./dashboard-release.ts). The working tree is writable by the containers of a channel whose work
// folder is this checkout, so a file is served only when every path component below public/ is a
// real directory, the file itself is a regular file opened without following a link, and the
// opened file's real path is exactly the requested one.
import { closeSync, constants, createReadStream, fstatSync, openSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";

const types: Record<string, string> = {
  ".woff2": "font/woff2", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};
const segment = "[A-Za-z0-9_-][A-Za-z0-9._-]*";
export const STATIC_PATH = new RegExp(`^/(?:fonts/${segment}\\.woff2|(?:${segment}/)*${segment}\\.(?:png|svg|ico|webmanifest))$`);

export function createStaticFiles(dir: string) {
  let root: string | undefined;
  return (req: Request, res: Response, next: NextFunction) => {
    if ((req.method !== "GET" && req.method !== "HEAD") || !STATIC_PATH.test(req.path)) return next();
    root ??= realpathSync(dir);
    const file = path.join(root, req.path);
    let fd: number;
    try {
      // Non-blocking, so a FIFO planted under a served name cannot hold the request open.
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      return next();
    }
    let info;
    try {
      info = fstatSync(fd);
      if (!info.isFile() || readlinkSync(`/proc/self/fd/${fd}`) !== file) throw new Error("not a plain file");
    } catch {
      closeSync(fd);
      return next();
    }
    const tag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
    res.setHeader("Content-Type", types[path.extname(file)]);
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("ETag", tag);
    // An SVG opened on its own is a document: it may not run script or load anything.
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    if (req.headers["if-none-match"] === tag) {
      closeSync(fd);
      return res.status(304).end();
    }
    res.setHeader("Content-Length", String(info.size));
    if (req.method === "HEAD") {
      closeSync(fd);
      return res.end();
    }
    const stream = createReadStream("", { fd, autoClose: true });
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  };
}
