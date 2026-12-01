// The ONE Microsoft Graph request path of the Teams transport: subscriptions, history, file
// metadata and the admin doctor all go through it.
//
// What it adds over a bare fetch, and why each rule is the narrow one:
//
//   • Retry only 429 and 503. Graph throttles with 429 + Retry-After and sheds load with 503; both
//     mean "not processed". A 429 is retried for every method. A 503 is retried only for a method
//     that cannot duplicate an effect (GET, HEAD, PUT, PATCH, DELETE) or a POST its caller declares
//     safe — a retried subscription POST could otherwise create a second subscription. Every other
//     status, and a network error or timeout (whose outcome is unknown), is returned or thrown as is.
//   • Honour Retry-After (seconds or an HTTP date), capped. A wait beyond the cap is not slept in a
//     request path: the error carries `retryAfterMs` so durable callers can come back later.
//   • A 401 resets the cached token and is retried exactly once with a fresh one. A second 401 is
//     the answer (wrong secret, revoked consent), not a race with expiry.
//   • Graph only: an absolute https://graph.microsoft.com/ URL, redirects refused. The bearer token
//     never travels anywhere else, and no error message carries it.
import { setTimeout as delay } from "node:timers/promises";

export const GRAPH_ORIGIN = "https://graph.microsoft.com";
const IDEMPOTENT = new Set(["GET", "HEAD", "PUT", "PATCH", "DELETE"]);

export interface TokenProvider { token(): Promise<string>; reset?(): void }
type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
type Sleep = (ms: number, value?: undefined, options?: { signal?: AbortSignal }) => Promise<unknown>;

export interface GraphRequestInit {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  // A POST whose repetition cannot create a second effect (a lookup expressed as POST).
  retrySafe?: boolean;
}

export interface GraphRetryNote { status: number; attempt: number; delayMs: number; method: string }

export interface GraphClientOptions {
  auth: TokenProvider;
  fetchImpl?: FetchLike;
  sleep?: Sleep;
  now?: () => number;
  attempts?: number;
  baseDelayMs?: number;
  maxRetryAfterMs?: number;
  timeoutMs?: number;
  onRetry?: (note: GraphRetryNote) => void;
}

export class GraphRequestError extends Error {
  status: number;
  retryAfterMs: number | null;
  code: string;
  constructor(message: string, status: number, retryAfterMs: number | null = null, code = "") {
    super(message);
    this.name = "GraphRequestError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.code = code;
  }
}

// Retry-After is either delta-seconds or an HTTP date. Anything else is ignored (null).
export function parseRetryAfter(value: unknown, now: number = Date.now()): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d{1,9}(?:\.\d+)?$/.test(text)) return Math.round(Number(text) * 1000);
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

// Whether one failed status may be sent again without risking a duplicated effect.
export function retryableStatus(status: number, method: string, retrySafe = false): boolean {
  if (status === 429) return true;
  if (status === 503) return IDEMPOTENT.has(method.toUpperCase()) || retrySafe;
  return false;
}

// The wait before attempt `attempt + 1`: the server's Retry-After when it sent one, else
// exponential backoff with jitter. `null` when the server asked for longer than the cap.
export function retryDelayMs(attempt: number, retryAfterMs: number | null, { baseDelayMs = 1000, maxRetryAfterMs = 30_000, random = Math.random } = {}): number | null {
  if (retryAfterMs !== null) return retryAfterMs > maxRetryAfterMs ? null : retryAfterMs;
  const backoff = baseDelayMs * 2 ** Math.max(0, attempt - 1);
  return Math.min(maxRetryAfterMs, Math.round(backoff / 2 + random() * backoff / 2));
}

export function isGraphUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.origin === GRAPH_ORIGIN && !url.username && !url.password && !url.hash;
  } catch { return false; }
}

const headerOf = (res: Response, name: string): string | null => {
  try { return res.headers?.get?.(name) ?? null; } catch { return null; }
};
const discard = async (res: Response): Promise<void> => { try { await res.body?.cancel(); } catch { /* already consumed */ } };

export interface GraphClient {
  fetch(url: string, init?: GraphRequestInit): Promise<Response>;
  json<T = unknown>(url: string, init?: GraphRequestInit): Promise<T | null>;
}

export function createGraphClient({
  auth, fetchImpl = fetch as FetchLike, sleep = delay as Sleep, now = Date.now,
  attempts = 3, baseDelayMs = 1000, maxRetryAfterMs = 30_000, timeoutMs = 15_000, onRetry = () => {},
}: GraphClientOptions): GraphClient {
  if (typeof auth?.token !== "function") throw new TypeError("Microsoft Graph requests need a token provider");

  // The final response after the retry policy: ok, or the last non-retryable / exhausted one.
  async function send(url: string, init: GraphRequestInit = {}): Promise<Response> {
    if (!isGraphUrl(url)) throw new GraphRequestError("Microsoft Graph request URL is outside graph.microsoft.com", 0, null, "url");
    const method = String(init.method || "GET").toUpperCase();
    const body = init.body === undefined || init.body === null ? undefined
      : typeof init.body === "string" ? init.body : JSON.stringify(init.body);
    let refreshed = false;
    for (let attempt = 1; ; attempt++) {
      init.signal?.throwIfAborted();
      const token = await auth.token();
      const signals = [AbortSignal.timeout(init.timeoutMs ?? timeoutMs), ...(init.signal ? [init.signal] : [])];
      const res = await fetchImpl(url, {
        method, redirect: "error", signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
        headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(init.headers || {}) },
        ...(body !== undefined ? { body } : {}),
      });
      if (res.ok) return res;
      if (res.status === 401 && !refreshed) {
        refreshed = true;
        auth.reset?.();
        await discard(res);
        attempt--;
        continue;
      }
      if (!retryableStatus(res.status, method, init.retrySafe === true) || attempt >= attempts) return res;
      const wait = retryDelayMs(attempt, parseRetryAfter(headerOf(res, "retry-after"), now()), { baseDelayMs, maxRetryAfterMs });
      if (wait === null) return res;
      await discard(res);
      try { onRetry({ status: res.status, attempt, delayMs: wait, method }); } catch { /* observability is best-effort */ }
      await sleep(wait, undefined, init.signal ? { signal: init.signal } : undefined);
    }
  }

  return {
    fetch: send,
    async json<T = unknown>(url: string, init: GraphRequestInit = {}): Promise<T | null> {
      const res = await send(url, init);
      if (!res.ok) {
        let code = "";
        try { code = String((JSON.parse(await res.text()) as { error?: { code?: unknown } })?.error?.code || "").slice(0, 80); } catch { /* no JSON body */ }
        throw new GraphRequestError(`Microsoft Graph request failed (${res.status})`, res.status, parseRetryAfter(headerOf(res, "retry-after"), now()), code);
      }
      return res.status === 204 ? null : await res.json() as T;
    },
  };
}
