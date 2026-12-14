// Whether a secret's hidden-or-readable state is PINNED by someone (`change_credential` with `mode`,
// stored as the entry's `exposure`) or decided BY ITS KIND (catalog-rules.js secretExposure). The
// one place the words are chosen: `list_credentials` (src/mcp/tools/tokens.js) and the per-attempt
// credential note (src/gateway/channel-credentials.js) both call it, so the note can never call a
// secret pinned that the tool calls by kind (QA CREDENTIAL-PIN-LABEL-01: a model answered "how is
// each variable protected?" from the note, which said hidden or readable and nothing more).

export const EXPOSURE_LABELS = Object.freeze({
  pinnedHidden: "pinned hidden",
  hiddenByKind: "hidden by kind (not pinned)",
  pinnedReadable: "pinned readable",
  readableByKind: "readable by kind (not pinned)",
});

export interface ExposureFacts {
  /** A hidden secret with no known destination: its servers are the ones an admin approves. */
  approval?: boolean;
  /** The container holds a placeholder (true) or the raw value (false). */
  protected?: boolean;
  /** The entry's stored choice: "hidden", "readable", or "auto" / "" for none. */
  exposureChoice?: string;
}

/**
 * The label for one secret, or "" when the pin question does not arise: a secret with a known or
 * declared destination is hidden by that destination, which `list_credentials` describes by its
 * servers instead. A hidden choice the secret's kind overrides (a password stays readable) is
 * readable by kind: the stored choice is not what is in force.
 */
export function exposureLabel({ approval = false, protected: isProtected, exposureChoice = "" }: ExposureFacts = {}): string {
  if (approval === true) return exposureChoice === "hidden" ? EXPOSURE_LABELS.pinnedHidden : EXPOSURE_LABELS.hiddenByKind;
  if (isProtected === false) return exposureChoice === "readable" ? EXPOSURE_LABELS.pinnedReadable : EXPOSURE_LABELS.readableByKind;
  return "";
}
