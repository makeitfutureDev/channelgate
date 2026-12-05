// The runtime triple of a settings form moved into the settings layer
// (./settings/runtime.ts), with the same behaviour. This file re-exports the four names for the
// forms that still import them from here.
export { RUNTIME_DEFAULT_VALUE, RUNTIME_FIELDS, nextRuntimeTriple, runtimeSettingsPatch } from './settings/runtime.ts';
