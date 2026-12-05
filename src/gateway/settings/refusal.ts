// How a definition or a writer says "no" inside the settings layer: it throws a SettingProblem
// and the service (./service.ts) turns it into the SettingRefusal the door receives. Anything
// else that is thrown while a change is planned or stored is a refusal worded by its own message,
// the way the doors answered such an error before the layer.
import type { RefusalDetail, SettingRefusal } from "./types.ts";

type Problem = { code?: SettingRefusal["code"]; key?: string; text: string; detail?: RefusalDetail; options?: SettingRefusal["options"]; needs?: SettingRefusal["needs"] };

export class SettingProblem extends Error {
  readonly problem: Problem;
  constructor(problem: Problem) {
    super(problem.text);
    this.name = "SettingProblem";
    this.problem = problem;
  }
}

/** A value the setting cannot take, described for a door that words refusals by a table. */
export const invalid = (text: string, detail?: RefusalDetail): SettingProblem => new SettingProblem({ code: "invalid", text, ...(detail ? { detail } : {}) });

/**
 * A read the door's own admission refused. A list of views or options has no place for a
 * refusal, so describeSettings and settingOptions throw it: the same refusal a change would get.
 */
export class SettingsReadRefused extends Error {
  readonly refusal: SettingRefusal;
  constructor(refusal: SettingRefusal) {
    super(refusal.text);
    this.name = "SettingsReadRefused";
    this.refusal = refusal;
  }
}

/** The refusal for whatever was thrown about `key` (a problem that names its own setting keeps it). */
export function refusalOf(error: unknown, key: string): SettingRefusal {
  if (error instanceof SettingProblem) {
    const { code = "invalid", text, detail, options, needs } = error.problem;
    return { code, key: error.problem.key || key, text, ...(needs ? { needs } : {}), ...(options ? { options } : {}), ...(detail ? { detail } : {}) };
  }
  const text = error instanceof Error ? error.message : String(error);
  return { code: "invalid", key, text, detail: { kind: "worded", text } };
}
