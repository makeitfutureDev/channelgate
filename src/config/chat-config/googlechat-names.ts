// The shapes of the Google Chat settings an admin types: the service-account key, the Pub/Sub
// subscription and the Workspace Events topic.
//
// Pure module (configuration shape, no I/O): the admin settings route validates a save with it,
// and the Google Chat transport (googlechat/auth.js, pubsub.js, workspace-events.js) checks the
// same values before it calls Google.

export interface GoogleServiceAccount {
  clientEmail: string;
  privateKey: string;
  projectId: string;
}

const SUBSCRIPTION_RE = /^projects\/[a-z0-9-]+\/subscriptions\/[A-Za-z0-9_.~+%-]+$/;
const TOPIC_RE = /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/topics\/[A-Za-z][A-Za-z0-9_.~+%-]{2,254}$/;

export const isSubscriptionName = (v: unknown): boolean => SUBSCRIPTION_RE.test(String(v || ""));
export const isTopicName = (value: unknown): boolean => TOPIC_RE.test(String(value || ""));

// Accepts the raw JSON of a service-account key file (string or already-parsed object) and returns
// only the three fields we use. Throws with a message an admin can act on — a key pasted from the
// wrong place (an OAuth client, an API key) is the single most common setup mistake, and "invalid
// grant" three steps later is a terrible way to learn it.
export function parseServiceAccount(raw: unknown): GoogleServiceAccount {
  let json = raw;
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!text) throw new Error("Google service-account key is empty");
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error("Google service-account key is not valid JSON");
    }
  }
  if (!json || typeof json !== "object") throw new Error("Google service-account key must be a JSON object");
  const key = json as Record<string, unknown>;
  if (key.type && key.type !== "service_account") {
    throw new Error(`Google credentials are of type "${key.type}" — a service_account key is required`);
  }
  const clientEmail = String(key.client_email || "").trim();
  const privateKey = String(key.private_key || "").replace(/\\n/g, "\n").trim();
  const projectId = String(key.project_id || "").trim();
  if (!clientEmail) throw new Error("Google service-account key has no client_email");
  if (!privateKey.includes("PRIVATE KEY")) throw new Error("Google service-account key has no usable private_key");
  return { clientEmail, privateKey, projectId };
}
