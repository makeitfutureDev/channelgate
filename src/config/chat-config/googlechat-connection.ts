// Which connection a Google Chat app uses, and what that connection can carry.
//
// A Chat app has ONE connection setting (Google Chat API → Configuration → Connection settings):
//   • "pubsub" — Google publishes interaction events to a Cloud Pub/Sub topic and the daemon pulls
//     them through a subscription. Google delivers no card clicks on that path and documents no
//     dialogs for it, so buttons and dialogs are unavailable and every control degrades to typed
//     commands and private browser links.
//   • "http"   — Google POSTs every interaction event, clicks included, to the gateway's endpoint
//     (`<publicUrl>/api/googlechat/events`) and waits for a synchronous answer: buttons work and
//     dialogs open. A Pub/Sub subscription stays OPTIONAL there, for the reaction and edit triggers
//     that Google Workspace Events publish to a topic.
// The gateway cannot see the Chat app's setting, so the operator states it. A deployment saved
// before the setting existed had a subscription and is a Pub/Sub one; a configuration without a
// subscription can only be an endpoint one.
//
// Pure module (configuration shape): config/settings.js resolves the configured connection with it
// and the Google Chat transport and boot read it. It imports only the platform contract.
import { narrowCapabilities } from "../../platforms/contract.js";

export type GoogleChatConnection = "pubsub" | "http";
export const GOOGLE_CHAT_CONNECTIONS: readonly GoogleChatConnection[] = Object.freeze(["pubsub", "http"]);
// The capabilities that depend on the connection (src/platforms/googlechat.js liveCapabilityKeys).
export const GOOGLE_CHAT_CONNECTION_KEYS: readonly string[] = Object.freeze(["buttons", "modals", "cardLinks", "questionForms", "scheduledQuestionForms"]);

export interface GoogleChatConnectionConfig {
  connection?: unknown;
  serviceAccountJson?: unknown;
  subscription?: unknown;
  endpointUrl?: unknown;
  projectNumber?: unknown;
}

const text = (value: unknown): string => String(value ?? "").trim();

export function isGoogleChatConnection(value: unknown): value is GoogleChatConnection {
  return GOOGLE_CHAT_CONNECTIONS.includes(value as GoogleChatConnection);
}

export function googleChatConnection(config: GoogleChatConnectionConfig = {}): GoogleChatConnection {
  if (isGoogleChatConnection(config.connection)) return config.connection;
  return text(config.subscription) ? "pubsub" : "http";
}

// The endpoint can authenticate a request only with an audience to pin it to: the endpoint URL
// (from the Public URL) or a standalone app's project number.
export function googleChatEndpointReady(config: GoogleChatConnectionConfig = {}): boolean {
  return Boolean(text(config.endpointUrl) || text(config.projectNumber));
}

// What is still missing before the transport can start, or "" when nothing is.
export function googleChatConfigProblem(config: GoogleChatConnectionConfig = {}): string {
  if (!config.serviceAccountJson) return "Google Chat is not configured: save the service-account key (JSON).";
  if (googleChatConnection(config) === "pubsub") {
    return text(config.subscription) ? "" : "Google Chat uses the Pub/Sub connection but has no subscription: save it, or switch the connection to the HTTP endpoint.";
  }
  return googleChatEndpointReady(config) ? "" : "Google Chat uses the HTTP endpoint connection but the endpoint has no address: set the gateway Public URL (or a standalone app's project number).";
}

export function googleChatConfigured(config: GoogleChatConnectionConfig = {}): boolean {
  return !googleChatConfigProblem(config);
}

// Buttons and dialogs: only the HTTP endpoint connection, and only once it can verify a request.
export function googleChatInteractive(config: GoogleChatConnectionConfig = {}): boolean {
  return googleChatConnection(config) === "http" && googleChatEndpointReady(config);
}

// The connection's own capability set: the descriptor's ceilings with buttons/dialogs confirmed
// only for an interactive connection, and the card link rung (src/platforms/ui-plan.ts) for the
// other one. Its connector carries it; the adapter's liveCapabilities() reads it back, so a
// disconnected surface has none of them.
export function googleChatConnectionCapabilities(capabilities: Record<string, unknown>, config: GoogleChatConnectionConfig = {}): Readonly<Record<string, unknown>> {
  const interactive = googleChatInteractive(config);
  // A question form is submitted by a click, or through a private browser link where no click arrives.
  return narrowCapabilities(capabilities, { buttons: interactive, modals: interactive, cardLinks: !interactive, questionForms: true, scheduledQuestionForms: true },
    [...GOOGLE_CHAT_CONNECTION_KEYS]);
}

// One line for logs, the Settings banner and health: which connection, and what it carries.
export function googleChatConnectionSummary(config: GoogleChatConnectionConfig = {}): string {
  const subscription = text(config.subscription);
  if (googleChatConnection(config) === "pubsub") return `Pub/Sub connection (pulling ${subscription || "no subscription"}; buttons and dialogs unavailable — typed commands and browser links)`;
  const endpoint = text(config.endpointUrl) || (text(config.projectNumber) ? `project ${text(config.projectNumber)}` : "no address — set the Public URL");
  return `HTTP endpoint connection (${endpoint}; buttons and dialogs)${subscription ? `; Pub/Sub ${subscription} for reaction and edit events` : ""}`;
}
