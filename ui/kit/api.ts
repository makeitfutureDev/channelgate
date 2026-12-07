// The one API client of a dashboard page. Every request is JSON, same-origin, never cached, and
// names the release this tab runs (`X-CG-UI-Client`), so the server can refuse a revoked one.
//
// - Activity: the session's base path (`/activity/<session>`) and its CSRF token (`X-CG-CSRF`).
// - Admin: no base and the `X-CG-Request: 1` marker the admin API requires of a write.
//
// A refusal is an ApiError carrying the status, the server's code and its body. Two codes are
// handled here for every page: `identity_link_required` reloads into the server's remedy, and
// `ui_reload_required` goes to ./release.ts. The release headers of an authorized answer are passed
// to ./release.ts too, so a page learns of a new release from any call it makes.
import { observeRelease, releaseFromHeaders, reloadRequired } from "./release.ts";

export type ApiSurface =
  | { kind: "activity"; base: string; csrf: string; ui: string }
  | { kind: "admin"; ui: string };

export class ApiError extends Error {
  status: number;
  code: string;
  body: unknown;
  constructor(status: number, code: string, body: unknown, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export interface RequestOptions { signal?: AbortSignal; headers?: Readonly<Record<string, string>> }

export interface Api {
  readonly kind: ApiSurface["kind"];
  // The URL of an API path (`/api/…`) for this surface.
  url(path: string): string;
  request<T = unknown>(method: string, path: string, body?: unknown, options?: RequestOptions): Promise<T>;
  get<T = unknown>(path: string, options?: RequestOptions): Promise<T>;
  post<T = unknown>(path: string, body?: unknown, options?: RequestOptions): Promise<T>;
  put<T = unknown>(path: string, body?: unknown, options?: RequestOptions): Promise<T>;
  patch<T = unknown>(path: string, body?: unknown, options?: RequestOptions): Promise<T>;
  del<T = unknown>(path: string, body?: unknown, options?: RequestOptions): Promise<T>;
}

// Headers a page may not set itself: the surface owns them.
const OWNED_HEADERS = new Set(["x-cg-ui-client", "x-cg-csrf", "x-cg-request", "content-type", "accept"]);

export function createApi(surface: ApiSurface): Api {
  const base = surface.kind === "activity" ? surface.base.replace(/\/+$/, "") : "";
  if (surface.kind === "activity" && !/^\/activity\/[A-Za-z0-9_-]+$/.test(base)) throw new TypeError("An Activity API needs its session's base path");
  const url = (path: string) => {
    // A path below the surface's own base: never another origin, never `//host`.
    if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || path.includes("\\")) throw new TypeError(`An API path starts with a single /: ${JSON.stringify(path)}`);
    return base + path;
  };

  async function request<T>(method: string, path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json" };
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      if (OWNED_HEADERS.has(name.toLowerCase())) throw new TypeError(`The ${name} header is set by the API client`);
      headers[name] = value;
    }
    if (surface.ui) headers["X-CG-UI-Client"] = surface.ui;
    if (surface.kind === "activity") headers["X-CG-CSRF"] = surface.csrf;
    else headers["X-CG-Request"] = "1";
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(url(path), {
      method, headers, credentials: "same-origin", cache: "no-store", redirect: "error",
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const facts = releaseFromHeaders(response.headers);
    if (facts) observeRelease(facts);
    const text = await response.text();
    let parsed: unknown = undefined;
    if (text) {
      try { parsed = JSON.parse(text); } catch { parsed = undefined; }
    }
    if (!response.ok) {
      const record = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
      const code = typeof record.code === "string" ? record.code : "";
      const message = typeof record.error === "string" && record.error ? record.error : `Request failed (${response.status})`;
      if (code === "ui_reload_required") reloadRequired();
      else if (code === "identity_link_required") location.reload();
      throw new ApiError(response.status, code, parsed, message);
    }
    if (text && parsed === undefined) throw new ApiError(response.status, "invalid_json", undefined, "The server answered with something other than JSON");
    return parsed as T;
  }

  return {
    kind: surface.kind,
    url,
    request,
    get: (path, options) => request("GET", path, undefined, options),
    post: (path, body, options) => request("POST", path, body ?? {}, options),
    put: (path, body, options) => request("PUT", path, body ?? {}, options),
    patch: (path, body, options) => request("PATCH", path, body ?? {}, options),
    del: (path, body, options) => request("DELETE", path, body, options),
  };
}
