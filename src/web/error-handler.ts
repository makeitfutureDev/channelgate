// The admin web app's one error handler (mounted last in src/web/app.js). Without it Express's
// default answers an unexpected throw with the stack trace (absolute paths, the OS account) unless
// NODE_ENV says production — on public routes like /approve and /api/runs. Client errors keep their
// status and the message the thrower marked as exposable (a malformed JSON body stays a 400 that
// says so). A server-side status keeps its message only when the code that threw marked it
// exposable on purpose — the admin sign-in's 503 remedies ("Reconnect the user's chat platform")
// were masked as "internal error" (2026-11-25 QA, ADM-PASSKEY-BOOTSTRAP-01); http-errors never
// marks a 5xx exposable. An exposed error that carries a machine-readable `code` (for example
// `enterprise_required`) answers with it too, so a client can tell a licence refusal from a
// malformed request (2026-11-25 QA, OPS-11). Anything else is logged and answered with a bare
// "internal error".
import { isApiPath } from "./auth.js";

interface WebError {
  status?: unknown;
  statusCode?: unknown;
  expose?: unknown;
  message?: unknown;
  code?: unknown;
  stack?: unknown;
}

interface ErrorRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
}

interface ErrorResponse {
  headersSent: boolean;
  end(): unknown;
  status(code: number): unknown;
  json(body: unknown): unknown;
  type(kind: string): { send(body: string): unknown };
}

const EXPOSED_CODE = /^[a-z][a-z0-9_]{0,63}$/;

export function errorStatus(err: WebError | null | undefined): number {
  const status = Number(err?.status || err?.statusCode);
  return status >= 400 && status < 600 ? status : 500;
}

export function errorBody(err: WebError | null | undefined): { error: string; code?: string } {
  const status = errorStatus(err);
  const fallback = status < 500 ? "bad request" : "internal error";
  if (err?.expose !== true) return { error: fallback };
  const body: { error: string; code?: string } = { error: String(err.message || fallback) };
  if (typeof err.code === "string" && EXPOSED_CODE.test(err.code)) body.code = err.code;
  return body;
}

// Express recognizes an error handler by its four parameters, so `_next` must stay declared.
export function webErrorHandler(err: WebError | null | undefined, req: ErrorRequest, res: ErrorResponse, _next: unknown): unknown {
  const status = errorStatus(err);
  if (status >= 500) console.error(`[web] ${req.method} ${req.path} failed:`, err?.stack || err);
  if (res.headersSent) return res.end();
  const body = errorBody(err);
  res.status(status);
  if (isApiPath(req.path) || /\bjson\b/.test(String(req.headers.accept || ""))) return res.json(body);
  return res.type("text").send(body.error);
}
