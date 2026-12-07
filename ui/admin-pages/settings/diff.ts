// The Settings page's Save sends a diff, ported from the admin shell's public/admin-state.js:
// diffSettingsPayload compares the form read right after a paint (the baseline) with the form at
// save time, and changedSettingKeys names what moved under a refused (409) save between the
// representation the page was painted from and the one the refusal carries.

// Whether two setting values are the same. Objects and arrays are built by the same reader on both
// sides, so their key order matches and a serialized compare is a structural compare.
export function settingValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (typeof a === "object" || typeof b === "object") {
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch {
      return false; // a cycle can only come from a bug: treat it as changed and let the server decide
    }
  }
  return false;
}

// The fields of `next` that differ from `baseline`, plus every field the baseline did not have (a
// typed token, a clear flag: re-sending one is exactly what the admin asked for).
export function diffSettingsPayload(baseline: Readonly<Record<string, unknown>> = {}, next: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(next || {})) {
    if (value === undefined) continue; // JSON.stringify would drop it anyway
    if (Object.hasOwn(baseline || {}, key) && settingValuesEqual(baseline[key], value)) continue;
    patch[key] = value;
  }
  return patch;
}

// The keys whose value moved between two /api/settings representations, minus `ignore` (the live,
// non-setting parts of that payload: a connection snapshot changes on its own).
export function changedSettingKeys(before: Readonly<Record<string, unknown>> = {}, after: Readonly<Record<string, unknown>> = {}, ignore: readonly string[] = []): string[] {
  const skip = new Set(ignore);
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  return [...keys].filter(key => !skip.has(key) && !settingValuesEqual(before?.[key], after?.[key])).sort();
}
