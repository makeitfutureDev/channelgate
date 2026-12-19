// The CLI accepts this effort on Astra 6.3 even when model/list omits it.
export const supportsPersistentEffort = (harness: string, model: string) =>
  harness === "codex" && /^gpt-6\.3-astra(?:-\d{4}-\d{2}-\d{2})?$/.test(model);
