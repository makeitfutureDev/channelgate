// What an engine (license) id reads as on an admin page, from the engine manifests the admin
// settings answer carries (GET /api/settings → `engines`). A license an administrator added has an
// id nobody can read, so the name always comes from the manifest, never from the id. The same rule
// as the legacy admin pages (public/admin-licenses.js engineDisplayName). Pure, no DOM.

/** The fields of one engine manifest this module reads. */
export interface EngineManifest {
  id: string;
  label?: string;
  harness?: string;
  cli?: string;
  harnessLabel?: string;
  licenseLabel?: string;
  builtin?: boolean;
  customName?: string;
  /** A license-only template (Antigravity's own id): no credential, never counted as a license. */
  licenseOnly?: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value : undefined);

// Only the manifests of an admin settings answer: nothing else of that answer is kept.
export function readEngineManifests(value: unknown): EngineManifest[] {
  if (!isRecord(value)) throw new TypeError("The settings answer is not an object");
  const list = Array.isArray(value.engines) ? value.engines : [];
  return list.filter(isRecord).filter(item => typeof item.id === "string" && item.id).map(item => ({
    id: item.id as string,
    label: text(item.label), harness: text(item.harness), cli: text(item.cli), harnessLabel: text(item.harnessLabel),
    licenseLabel: text(item.licenseLabel), builtin: typeof item.builtin === "boolean" ? item.builtin : undefined, customName: text(item.customName),
    licenseOnly: item.licenseOnly === true ? true : undefined,
  }));
}

const harnessOf = (manifest: EngineManifest | undefined) => String(manifest?.harness || manifest?.cli || manifest?.id || "");
const licenseLabelOf = (manifest: EngineManifest) => String(manifest.licenseLabel || manifest.label || manifest.id || "");

function harnessLabelOf(manifests: readonly EngineManifest[], harness: string): string {
  const first = manifests.find(manifest => harnessOf(manifest) === harness);
  return String(first?.harnessLabel || harness || "");
}

// A harness with one license reads as the harness; with several, a license an administrator added
// or named reads as "<harness> · <license>", and the harness's own sign-in as its label.
export function engineDisplayName(manifests: readonly EngineManifest[] | null | undefined, id: unknown): string {
  const list = manifests ?? [];
  const manifest = list.find(item => item.id === id);
  if (!manifest) return String(id || "");
  const harness = harnessOf(manifest);
  // A template is not one of the harness's licenses: its single added license reads as the harness.
  if (list.filter(item => harnessOf(item) === harness && item.licenseOnly !== true).length < 2) return harnessLabelOf(list, harness);
  return manifest.builtin === false || manifest.customName ? `${harnessLabelOf(list, harness)} · ${licenseLabelOf(manifest)}` : String(manifest.label || id);
}
