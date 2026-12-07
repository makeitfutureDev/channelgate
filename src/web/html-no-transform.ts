// Every HTML page this process serves carries `Cache-Control: no-transform`.
//
// A proxy or content network in front of the gateway may rewrite HTML it passes on: the common one
// hides e-mail addresses and adds its own decoding script to the page. The dashboards ship a
// Content-Security-Policy that names every script they load, so the added script is blocked and
// each page load reports a policy violation the gateway did not cause; a rewritten page is also
// no longer the bytes the release check verified. `no-transform` (RFC 9111, section 5.2.2.6) is
// the standard way to forbid that, and the networks that rewrite HTML document that they honour
// it. Only HTML is marked: scripts, styles, JSON and event streams are not rewritten by them, and
// the two event streams already say it themselves.
import type { NextFunction, Request, Response } from "express";

const HTML = /^\s*(?:text\/html|application\/xhtml\+xml)\b/i;
const NO_TRANSFORM = /(?:^|,)\s*no-transform\s*(?:,|$)/i;

/** The Cache-Control value an HTML response leaves with: what the handler set, plus `no-transform`. */
export function withNoTransform(cacheControl: unknown): string {
  const current = Array.isArray(cacheControl) ? cacheControl.join(", ") : String(cacheControl ?? "").trim();
  if (!current) return "no-transform";
  return NO_TRANSFORM.test(current) ? current : `${current}, no-transform`;
}

/**
 * Express middleware, mounted before every route: adds the directive when the headers are
 * written, so it sees the content type whichever handler, static file or error page answered.
 */
export function htmlNoTransform(_req: Request, res: Response, next: NextFunction): void {
  const writeHead = res.writeHead;
  res.writeHead = function patchedWriteHead(this: Response, ...args: unknown[]) {
    // `writeHead(status, [message,] headers)` may bring the content type in its own argument.
    const given = args.find((arg): arg is Record<string, unknown> => Boolean(arg) && typeof arg === "object" && !Array.isArray(arg));
    const named = (name: string): string | undefined => (given ? Object.keys(given).find((key) => key.toLowerCase() === name) : undefined);
    const typeKey = named("content-type");
    const type = typeKey ? given![typeKey] : this.getHeader("Content-Type");
    if (HTML.test(String(type ?? ""))) {
      const cacheKey = named("cache-control");
      if (cacheKey) given![cacheKey] = withNoTransform(given![cacheKey]);
      else this.setHeader("Cache-Control", withNoTransform(this.getHeader("Cache-Control")));
    }
    return (writeHead as (...a: unknown[]) => Response).apply(this, args);
  } as typeof res.writeHead;
  next();
}
