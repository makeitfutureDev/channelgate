// Runs the pre-attempt stages of a turn in the order the orchestrator lists them (gateway/run.js).
//
// A stage either adds facts to the context or ends the turn with a refusal: a normal-shaped result
// whose `content` is the notice, which every origin delivers on the path a real answer takes. A
// stage that throws ends the turn with that error, exactly as the same check did inline.
import { requireProductLicenseAdmission, settleProductLicenseAdmission } from "./product-license.ts";
import type { RunContext, TurnStart } from "./types.ts";

const REFUSAL: unique symbol = Symbol("run-stage-refusal");

/** The result a refused turn returns to its caller. */
export type RefusalResult = Record<string, unknown>;
export interface Refusal { readonly [REFUSAL]: true; readonly result: RefusalResult }

/** End the turn here with a deliverable result. */
export function refuse(result: RefusalResult): Refusal {
  return { [REFUSAL]: true, result };
}

export function isRefusal(value: unknown): value is Refusal {
  return Boolean(value) && typeof value === "object" && (value as Refusal)[REFUSAL] === true;
}

/** One stage: the context so far in, the facts it adds (or a refusal) out. */
export type Stage<In, Added> = (context: In) => Promise<Added | Refusal>;
type AnyStage = (context: any) => Promise<Record<string, unknown> | Refusal>;

export type PreAttemptOutcome = { refused: RefusalResult } | { context: RunContext };

export async function runPreAttemptStages(stages: readonly AnyStage[], start: TurnStart): Promise<PreAttemptOutcome> {
  let context: Record<string, unknown> = { ...start };
  // A stage after the product license that refuses or throws ends a turn whose engine never
  // started: its run is given back (product-license.ts). Before the admission this does nothing.
  try {
    for (const stage of stages) {
      const added = await stage(context);
      if (isRefusal(added)) {
        settleProductLicenseAdmission(context, { engineStarted: false });
        return { refused: added.result };
      }
      context = { ...context, ...added };
    }
    // The typed stage files cannot be reordered past the admission; this list is plain JavaScript in
    // run.js, so the same rule is enforced here once more: no context leaves without it.
    requireProductLicenseAdmission(context);
  } catch (error) {
    settleProductLicenseAdmission(context, { engineStarted: false });
    throw error;
  }
  return { context: context as unknown as RunContext };
}
