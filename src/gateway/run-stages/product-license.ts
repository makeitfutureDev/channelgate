// Stage 11 of a turn: admission by the product license (src/ee/limits.js).
//
// This function is the ONLY place the run orchestrator calls `licenseAdmission()`. The call, its
// arguments and what a refusal returns are unchanged from when it sat inline in the orchestrator;
// what the limits are and which origins are exempt stays in src/ee/, which this file only calls.
//
// It cannot be skipped. The stage after it takes a context whose `productLicense` field is a
// `ProductLicenseAdmission`, a value only this module can make (the type is branded and the
// record is remembered here), so a stage file that runs before the admission, or an ordered list
// (./order.ts) that leaves it out or moves it, does not type-check; and `requireProductLicenseAdmission`
// refuses at run time as well. test/run-stages.test.ts fails when the orchestrator (gateway/run.ts)
// or another stage file calls `licenseAdmission`, when this stage leaves the ordered list, or when
// it moves relative to the origin gate, the channel budget and the run slot.
import { licenseAdmission } from "../../ee/limits.js";
import { settleLicenseAdmission } from "../../ee/limits.js";
import { logEvent } from "../../util/logger.js";
import { refuse } from "./pipeline.ts";
import type { Refusal } from "./pipeline.ts";
import type { AfterBudget, ProductLicenseFacts } from "./types.ts";

declare const admitted: unique symbol;
/** Proof that `licenseAdmission()` admitted this turn. Made only by `admitProductLicense`. */
export type ProductLicenseAdmission = { readonly [admitted]: true };

const issued = new WeakSet<object>();
// The ledger's id for each admission this module issued, until the turn settles it.
const admissionIds = new WeakMap<object, string>();

/** Throws unless the context carries an admission this module issued. */
export function requireProductLicenseAdmission(context: { productLicense?: unknown }): void {
  const admission = context?.productLicense;
  if (!admission || typeof admission !== "object" || !issued.has(admission)) {
    throw new Error("This turn was not admitted by the product license: the admission stage did not run before this point.");
  }
}

export async function admitProductLicense(ctx: AfterBudget): Promise<ProductLicenseFacts | Refusal> {
  const { channelId, authorId, threadKey, admissionThreadKey, origin, entry, engine } = ctx;
  // ── License admission (src/ee/limits.js) ────────────────────────────────────────────────────
  // The last gate before this turn has ANY side effect: the folder is not provisioned, no session
  // is minted or reset, no engine is spawned, and nothing is billed. It sits here rather than
  // beside the run-slot semaphore below on purpose — a refused turn should not queue for a slot it
  // will never use, and it must not have provisioned a folder it will never run in.
  //
  // A refusal is NOT an error and NOT silence. It returns a normal-shaped result whose content is
  // the notice, so every origin delivers it on the same path a real answer takes: the Slack
  // pipeline posts it, deliverResult posts it for schedules/diagnosis/recovery, the background
  // agent reports it, and the run API returns it. That is deliberately ONE message — routing a
  // refusal through postNotice as well would double-post it in every one of those paths.
  //
  // The 80% warning rides on an ADMITTED turn: it is prefixed to the answer the user is already
  // getting, the same way the cross-engine failover note is, so it costs no extra message and
  // cannot be missed.
  // src/ee is unchecked JavaScript: the signature inferred from its defaults omits `conversationId`.
  const admit = licenseAdmission as (turn: { conversationId: string; threadKey: string; origin: string }) => Record<string, any>;
  const admission = admit({ conversationId: channelId, threadKey: admissionThreadKey, origin });
  if (!admission.allowed) {
    await logEvent("license_run_refused", {
      channel: channelId,
      slug: entry.slug,
      author: authorId,
      threadKey,
      origin,
      reason: admission.reason,
      month: admission.month,
      runs: admission.runs,
      limits: admission.limits,
    });
    return refuse({
      slug: entry.slug,
      cwd: "",
      model: "",
      engine,
      content: admission.notice,
      licenseRefused: true,
      licenseReason: admission.reason,
      licenseMonth: admission.month,
      sessionId: null,
      isNew: false,
      usage: {},
      costUSD: 0,
      durationMs: 0,
    });
  }
  const licenseWarning = admission.warning ? `${admission.warning}\n\n` : "";
  const productLicense = Object.freeze({}) as ProductLicenseAdmission;
  issued.add(productLicense);
  if (admission.admissionId) admissionIds.set(productLicense, String(admission.admissionId));
  return { productLicense, licenseWarning };
}

/**
 * Settle the turn's admission once it is known whether its engine process started: a started run
 * counts for good; a turn that ended before that (a later stage refused or threw, the runtime,
 * folder, credential or environment could not be made ready) gets its run and a thread slot it
 * opened back (src/ee/limits.js `settleLicenseAdmission`). Idempotent: only the first call for an
 * admission does anything, and a context the admission stage never reached is left alone.
 */
export function settleProductLicenseAdmission(context: { productLicense?: unknown } | null | undefined, { engineStarted }: { engineStarted: boolean }): void {
  const admission = context?.productLicense;
  if (!admission || typeof admission !== "object") return;
  const id = admissionIds.get(admission);
  if (!id) return;
  admissionIds.delete(admission);
  try {
    (settleLicenseAdmission as (id: string, options: { engineStarted: boolean }) => unknown)(id, { engineStarted });
  } catch { /* the ledger keeps the run counted: the conservative side */ }
}
