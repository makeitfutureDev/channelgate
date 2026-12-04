// ─────────────────────────────────────────────────────────────────────────────────────────────
// PROPRIETARY — MAKEITFUTURE S.R.L. All rights reserved.
// This file is part of src/ee/ and is NOT covered by the Sustainable Use License in LICENSE.md.
// It is source-visible so operators can audit the license check; use requires a valid license
// key issued by the Licensor. See src/ee/LICENSE-EE.md and LICENSE.md §3.2 / §4.5.
// ─────────────────────────────────────────────────────────────────────────────────────────────
//
// The WORDS for a license answer that could not be trusted. Nothing here decides a state or a
// limit — license.js does that, and a rejected answer still grants nothing. This module only makes
// sure the reason an operator reads names the problem that actually happened: an offline payload
// that fails its signature check is not an unreachable platform, and a platform answer that fails
// its signature check is not a network outage (2026-11-25 QA, OPS-11: both read "the ChannelGate
// platform is unreachable", sending an air-gapped operator after a network problem they did not
// have).

export type OfflinePayloadProblem = "unreadable" | "malformed" | "signature" | "binding";
export type PublicKeySource = "configured" | "embedded";

export interface OfflinePayloadRejection {
  problem: OfflinePayloadProblem;
  publicKeySource: PublicKeySource;
  reason: string;
}

export interface LicenseBanner {
  level: "error" | "warn";
  text: string;
}

const PAYLOAD = "the offline license payload (CHANNELGATE_LICENSE_PAYLOAD)";

// One reason per failure. The signature case says WHICH public key it was checked against, because
// "a payload signed for a different key" and "no matching public key configured" are the same
// cryptographic failure and only the configuration tells the operator which one to fix.
export function describeOfflinePayloadRejection(problem: OfflinePayloadProblem, publicKeySource: PublicKeySource): OfflinePayloadRejection {
  let reason: string;
  if (problem === "unreadable") {
    reason = `${PAYLOAD} is set but is not readable JSON, raw or base64url`;
  } else if (problem === "malformed") {
    reason = `${PAYLOAD} is not a well-formed license (an unknown tier or a missing key id)`;
  } else if (problem === "binding") {
    reason = `${PAYLOAD} was issued for a different installation or license key — it is genuinely signed, but it names an installation id or a key that is not this deployment's`;
  } else if (publicKeySource === "configured") {
    reason = `${PAYLOAD} failed signature verification against the configured CHANNELGATE_LICENSE_PUBLIC_KEY — it was changed after it was signed, or it was signed for a different public key`;
  } else {
    reason = `${PAYLOAD} failed signature verification against the embedded production public key because CHANNELGATE_LICENSE_PUBLIC_KEY is not set — the public key this payload was issued for is missing from this deployment, or the payload was changed after it was signed`;
  }
  return { problem, publicKeySource, reason };
}

// The admin card banner for the `payload_rejected` state. Always an error: the payload is a
// positive statement from the operator's own configuration, and it grants nothing until replaced.
export function offlinePayloadBanner(rejection: OfflinePayloadRejection): LicenseBanner {
  const remedy = rejection.problem === "binding"
    ? "Ask the Licensor for a payload issued for this installation (its Installation id is shown on this card) and for the license key configured here, then restart the gateway."
    : rejection.problem === "signature" && rejection.publicKeySource === "embedded"
      ? "Set CHANNELGATE_LICENSE_PUBLIC_KEY to the public key the payload was issued for, or replace the payload with the unmodified one the Licensor issued, then restart the gateway."
      : "Replace it with the unmodified payload the Licensor issued, then restart the gateway.";
  return {
    level: "error",
    text: `The offline license payload was rejected: ${rejection.reason}. The ChannelGate platform was not involved. The no-key limits apply. ${remedy}`,
  };
}

// The platform answered, but not with something the daemon can trust. verifyLicense() records
// these as the `detail` of an unreachable check (so a hostile network can neither raise nor lower
// a tier); the banner must still say the platform ANSWERED.
const PLATFORM_ANSWER_PROBLEM: Record<string, string> = {
  "signature verification failed": "the ChannelGate platform's answer failed signature verification against the license public key",
  "malformed response": "the ChannelGate platform's answer was not a well-formed license",
  "issued for another installation": "the ChannelGate platform's answer was issued for a different installation or license key",
};

// What usually causes each rejection, for the banner's last sentence.
const KEY_ROLLOUT_OR_INTERCEPTION = "A license public key rollout that has not reached this deployment, or an intercepted connection, causes this.";
const PLATFORM_ANSWER_CAUSE: Record<string, string> = {
  "issued for another installation": "An answer captured from another deployment and replayed here, or a platform address that points at the wrong service, causes this.",
};

export function platformAnswerProblem(detail: unknown): string {
  return PLATFORM_ANSWER_PROBLEM[String(detail || "")] || "";
}

// The `grace` banner when the last check reached the platform but its answer was rejected. Returns
// null for a genuinely unreachable platform, which keeps its existing wording.
export function rejectedAnswerGraceBanner(detail: unknown, hasVerifiedTier: boolean): LicenseBanner | null {
  const problem = platformAnswerProblem(detail);
  if (!problem) return null;
  const sentence = problem.charAt(0).toUpperCase() + problem.slice(1);
  const cause = PLATFORM_ANSWER_CAUSE[String(detail || "")] || KEY_ROLLOUT_OR_INTERCEPTION;
  return {
    level: "warn",
    text: hasVerifiedTier
      ? `${sentence}, so it was ignored — running on the last verified tier. This lasts 14 days from the last successful check. ${cause}`
      : `This key has not been verified yet — ${problem}, so it was ignored. The no-key limits apply until a check succeeds. ${cause}`,
  };
}
