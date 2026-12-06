// The model and effort choices of ONE conversation's editor, read from the gateway's settings
// layer through the admin door:
//
//   GET /api/channels/<id>/settings?scope=channel&group=runtime     which settings the door serves here
//   GET /api/channels/<id>/settings/options?scope=channel&key=…&draft=…   one setting's choices for a draft
//
// The editor paints its controls at once from what the page already holds (the engine manifest of
// the settings load), exactly as before; this module then asks the layer for the choices of the
// license the picker shows and hands them back to be painted, and asks again when the license or
// the model changes. Nothing here decides a rule: which models a license lists and which efforts
// a model takes are the layer's answers.
//
// What stays the page's own, and why:
//   - the harness and license controls and every stored value. The picker offers what the
//     approved-harness lock ON THE CARD admits, saved or not; a conversation's editor then asks
//     the layer for the harness and license choices under that lock (the `policy.approvedHarnesses`
//     draft) and withdraws what it did not list (the picker's `limit`). The model and effort
//     choices asked here read the stored lock; Save sends the same body as before;
//   - the efforts of "no model of its own". The layer answers for the model that would run (the
//     stored or default one); the editor has always shown the harness's whole list there;
//   - a conversation the layer does not answer for (an older gateway behind a newer page, a
//     template, the gateway Settings form): the page's lists stand.

export interface RuntimeOption { value: string; label: string }
/** `api(url)` of admin-api.js: the parsed JSON body, or a throw. */
export type RuntimeApi = (url: string) => Promise<unknown>;

export const RUNTIME_LICENSE = "runtime.license";
export const RUNTIME_MODEL = "runtime.model";
export const RUNTIME_EFFORT = "runtime.effort";

export interface ConversationRuntimeChoices {
  /** The models the license lists, or null where the layer does not answer (the page's list stands). */
  models(engine: string): Promise<RuntimeOption[] | null>;
  /** The efforts of a chosen model on that license, or null where the page's list stands. */
  efforts(engine: string, model: string): Promise<string[] | null>;
}

function optionsOf(body: unknown): RuntimeOption[] | null {
  const list = (body as { options?: unknown } | null)?.options;
  if (!Array.isArray(list)) return null;
  return list.filter((item): item is { value: string; label?: unknown } => Boolean(item) && typeof item.value === "string")
    .map((item) => ({ value: item.value, label: typeof item.label === "string" && item.label ? item.label : item.value }));
}

/** The layer's choices for one conversation, each asked once per license (and model). */
export function conversationRuntimeChoices({ api, channelId }: { api: RuntimeApi; channelId: string }): ConversationRuntimeChoices {
  const base = `/api/channels/${encodeURIComponent(channelId)}/settings`;
  const asked = new Map<string, Promise<RuntimeOption[] | null>>();
  // Which runtime settings this door serves for the conversation. An empty list of choices from
  // a setting it serves is an answer (a license that lists no model yet); from one it does not
  // serve it is nothing, and the page's own list stands.
  let served: Promise<Set<string>> | null = null;
  const servedKeys = (): Promise<Set<string>> => (served ??= api(`${base}?scope=channel&group=runtime`).then((body) => {
    const views = (body as { settings?: unknown } | null)?.settings;
    return new Set(Array.isArray(views) ? views.map((view) => String((view as { key?: unknown } | null)?.key ?? "")) : []);
  }).catch(() => new Set<string>()));

  const choices = (key: string, draft: Record<string, unknown>): Promise<RuntimeOption[] | null> => {
    const url = `${base}/options?scope=channel&key=${encodeURIComponent(key)}&draft=${encodeURIComponent(JSON.stringify(draft))}`;
    let answer = asked.get(url);
    if (!answer) {
      answer = servedKeys().then((keys) => (keys.has(key) ? api(url).then(optionsOf) : null)).catch(() => null);
      asked.set(url, answer);
      // A failed read is asked again next time; an answer is kept for the life of the editor.
      void answer.then((options) => { if (!options && asked.get(url) === answer) asked.delete(url); });
    }
    return answer;
  };

  return {
    models: (engine) => (engine ? choices(RUNTIME_MODEL, { [RUNTIME_LICENSE]: [engine] }) : Promise.resolve(null)),
    async efforts(engine, model) {
      if (!engine || !model) return null;
      const options = await choices(RUNTIME_EFFORT, { [RUNTIME_LICENSE]: [engine], [RUNTIME_MODEL]: model });
      return options ? options.map((option) => option.value) : null;
    },
  };
}

export interface ConversationRuntimeControls {
  api: RuntimeApi;
  channelId: string;
  /** The license the controls are for right now: the picker's, or the one a blank pick follows. */
  engine(): string;
  /** The model the model control holds right now ("" for none of its own). */
  model(): string;
  /** Repaint the model control from the layer's list, keeping its value where the list has it. */
  paintModels(listed: RuntimeOption[]): void;
  /** Repaint the effort control from the layer's list. */
  paintEfforts(listed: string[]): void;
}

/**
 * Keeps one editor's model and effort controls on the layer's choices. `reload()` after the
 * license changed (and once when the editor opens), `reloadEfforts()` after the model changed.
 * An answer that arrives after the controls moved on to another license or model is dropped.
 */
export function followConversationRuntime(controls: ConversationRuntimeControls): { reload(): Promise<void>; reloadEfforts(): Promise<void> } {
  const choices = conversationRuntimeChoices(controls);
  let modelsAsked = 0, effortsAsked = 0;
  async function reloadEfforts(): Promise<void> {
    const mine = ++effortsAsked, engine = controls.engine(), model = controls.model();
    const listed = await choices.efforts(engine, model);
    if (mine !== effortsAsked || !listed || engine !== controls.engine() || model !== controls.model()) return;
    controls.paintEfforts(listed);
  }
  return {
    async reload() {
      const mine = ++modelsAsked, engine = controls.engine();
      const listed = await choices.models(engine);
      if (mine !== modelsAsked || engine !== controls.engine()) return;
      if (listed) controls.paintModels(listed);
      await reloadEfforts();
    },
    reloadEfforts,
  };
}
