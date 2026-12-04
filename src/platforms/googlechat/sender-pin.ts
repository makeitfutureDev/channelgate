// Which token form this deployment's Google Chat app has PROVED it uses on the HTTP endpoint.
//
// A Chat app has one endpoint configuration, so it signs every request the same way:
//   • "addon"   — a Workspace add-on: a Google ID token from the app's OWN per-project service
//                 account, audience = the endpoint URL;
//   • "project" — a standalone app whose Authentication Audience is the project number: a JWT
//                 issued by Google's Chat account, audience = THIS deployment's project number;
//   • "shared"  — a standalone app whose Authentication Audience is the endpoint URL: a Google ID
//                 token from the SHARED `chat@system.gserviceaccount.com`, audience = the URL.
// The first two name this deployment's app. The third names only the URL: Google mints exactly
// that token for ANY standalone Chat app, in anyone's Cloud project, whose endpoint is set to our
// address. Its events are genuine Google events about that other app's own spaces and people —
// they are still not this app's, and the endpoint has no business queueing them.
//
// So the shared form is accepted only until the app has been seen signing as itself. From then on
// it is refused, and the proof is kept across restarts — tied to the identity that gave it, so
// clearing or changing the project number (or the add-on account) in Settings lifts it. A
// deployment that really uses the URL audience never produces the proof and keeps working.

export type GoogleChatTokenForm = "addon" | "project" | "shared";

export interface GoogleChatSenderPin {
  /** Record a request whose signature verified. Only the two app-specific forms pin. */
  note(form: GoogleChatTokenForm): void;
  /** May a token from Google's shared Chat account for the endpoint URL still be accepted? */
  sharedAllowed(): boolean;
  /** "" while nothing is pinned, else `project:<number>` or `addon:<service account>`. */
  readonly identity: string;
}

const text = (value: unknown): string => String(value ?? "").trim();

export function createGoogleChatSenderPin({
  key = "",
  projectNumber = "",
  appServiceAccount = "",
  load = (_key: string): string | null | undefined => null,
  save = (_key: string, _value: string): void => {},
  log = console as { warn?: (message: string) => void; log?: (message: string) => void },
}: {
  key?: string;
  projectNumber?: string;
  appServiceAccount?: string;
  load?: (key: string) => string | null | undefined;
  save?: (key: string, value: string) => void;
  log?: { warn?: (message: string) => void; log?: (message: string) => void };
} = {}): GoogleChatSenderPin {
  const identities: Record<Exclude<GoogleChatTokenForm, "shared">, string> = {
    project: text(projectNumber) ? `project:${text(projectNumber)}` : "",
    addon: text(appServiceAccount) ? `addon:${text(appServiceAccount).toLowerCase()}` : "",
  };
  let identity = "";
  if (key) {
    try {
      const stored = text(JSON.parse(String(load(key) || "null"))?.identity);
      // A proof given under settings that have since changed proves nothing about today's app.
      if (stored && (stored === identities.project || stored === identities.addon)) identity = stored;
    } catch (error) {
      log.warn?.(`[googlechat] remembered endpoint sender unreadable, starting unpinned: ${(error as Error)?.message || error}`);
    }
  }
  return {
    note(form) {
      if (form === "shared" || identity) return;
      const proved = identities[form];
      if (!proved) return;
      identity = proved;
      log.log?.(`[googlechat] endpoint sender pinned to ${identity}: requests signed only by Google's shared Chat account are refused from now on`);
      if (!key) return;
      try { save(key, JSON.stringify({ v: 1, identity })); }
      catch (error) { log.warn?.(`[googlechat] endpoint sender pin not saved: ${(error as Error)?.message || error}`); }
    },
    sharedAllowed: () => !identity,
    get identity() { return identity; },
  };
}

// The operator-facing sentence for a connection that can never pin: nothing but the shared form
// is configured, so any standalone Chat app pointed at the URL passes the check. "" otherwise.
export function googleChatSharedSenderNote({ connection = "", endpointUrl = "", projectNumber = "", appServiceAccount = "" }: {
  connection?: string; endpointUrl?: string; projectNumber?: string; appServiceAccount?: string;
} = {}): string {
  if (connection !== "http" || !text(endpointUrl) || text(projectNumber) || text(appServiceAccount)) return "";
  return "endpoint requests are verified by URL audience only, which any standalone Chat app pointed at this URL satisfies — set the app's Authentication Audience to the project number and save the project number";
}
