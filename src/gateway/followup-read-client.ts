import slack from "@slack/bolt";
import { FOLLOWUP_CHECK_BUDGET_MS, FOLLOWUP_CHECK_CONCURRENCY } from "./followup-verification.ts";

const { WebClient } = slack.webApi;
const clients = new WeakMap<InstanceType<typeof WebClient>, InstanceType<typeof WebClient>>();

// Slack's normal client retries for minutes and pauses its whole queue on a 429. Follow-up
// reads use the same bot and endpoint, but fail promptly and honor Retry-After across reports.
// Keep delivery on the caller's original client. Injected non-SDK clients remain injectable.
export function followupReadClient<T>(source: T): T | InstanceType<typeof WebClient> {
  if (!(source instanceof WebClient)) return source;
  const cached = clients.get(source);
  if (cached) return cached;
  let retryAt = 0;
  const fetch = globalThis.fetch;
  const bounded = new WebClient(source.token, {
    slackApiUrl: source.slackApiUrl,
    rejectRateLimitedCalls: true,
    retryConfig: { retries: 0 },
    timeout: FOLLOWUP_CHECK_BUDGET_MS,
    maxRequestConcurrency: FOLLOWUP_CHECK_CONCURRENCY,
    fetch: async (url, options) => {
      if (Date.now() < retryAt) throw new Error("Follow-up reads are waiting for Slack Retry-After");
      const response = await fetch(url, options);
      if (response.status === 429) {
        const seconds = Number(response.headers.get("retry-after"));
        retryAt = Date.now() + (Number.isFinite(seconds) && seconds > 0 ? seconds : 60) * 1000;
      }
      return response;
    },
  });
  clients.set(source, bounded);
  return bounded;
}
