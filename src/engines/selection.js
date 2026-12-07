// Selection admission is separate from CLI health and run-time failure handling. Optional
// providers prove their own configuration; a missing key must not overwrite an existing pin or
// quietly select another provider. This never dials a provider or returns credential material.
import { isLicenseTemplate, licenseTemplateRefusal, requireAdapter } from './registry.js';
import { isEngineEnabled } from '../config/settings.js';

const refuse = message => { const error = new Error(message); error.code = 'engine_selection_unavailable'; throw error; };

export async function assertEngineSelectable(engine, { settingsPatch = {}, channelId = "", meta = null } = {}) {
  const adapter = requireAdapter(engine);
  // A license-only template never runs, whatever a settings patch says: name the remedy, not a switch.
  if (isLicenseTemplate(engine)) refuse(licenseTemplateRefusal(engine));
  const enabled = typeof settingsPatch.engineEnabled?.[engine] === 'boolean'
    ? settingsPatch.engineEnabled[engine] : isEngineEnabled(engine);
  if (!enabled) refuse(`${adapter.label} is disabled — enable it in Settings before selecting it.`);
  if (typeof adapter.selectionReadiness !== 'function') return;
  const state = await adapter.selectionReadiness({ settingsPatch, channelId: channelId || meta?.channelId || "", meta });
  if (state?.ready !== true) refuse(`${adapter.label} is not configured: ${state?.reason || 'configure its credential and endpoint in Settings'}.`);
}
