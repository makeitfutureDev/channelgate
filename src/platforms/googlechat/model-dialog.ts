// The session model picker as a native Google Chat dialog (`/model` over the HTTP endpoint
// connection; dialogs.ts hosts it). One window walks three steps, like Slack's /model wizard:
//   1. model  — one button per model of the harness's license a turn would run on (a harness row
//               first when the conversation may run more than one harness)
//   2. effort — one button per effort that model supports (skipped when it has none)
//   3. scope  — "Just this thread" or "Whole conversation", which saves
// Back walks to the previous step and "Change again" restarts. Every step is a draft held in the
// window's server-side state; nothing is saved before the scope is picked. What each step offers
// is the settings layer's list for the person on the door the save goes through
// (settingOptions for runtime.harness, runtime.model and runtime.effort, under the picks so far;
// ../runtime-menu-choices.ts), read at this session's scope, else the conversation's. The save itself is
// the shared runtime policy (`settings.runtime.apply` of the General settings): the same
// authorization, approved harnesses, license selection, model and effort validation and audit as
// the settings card, refused when the runtime changed after the window showed it. The policy
// functions are handed in by the controls so this file reaches no other chat system.
import { engineLabel, harnessOf } from "../../engines/registry.js";
import { harnessLabel } from "../../engines/license-state.js";
import { describeSelectionText, harnessSelection } from "../../gateway/license-pool.js";
import { effectiveMeta } from "../../gateway/effective-meta.js";
import { RUNTIME_DEFAULT_VALUE } from "../../gateway/settings/runtime.ts";
import { settingOptions } from "../../gateway/settings/service.ts";
import type { DoorContext, SettingScope } from "../../gateway/settings/types.ts";
import { menuRuntimeChoices } from "../runtime-menu-choices.ts";
import type { Choice, MenuRuntimeChoices } from "../runtime-menu-choices.ts";
import { chatAction, chatButtons, chatCard, chatText, controlError } from "./cards.js";
import { createGoogleChatSettingsContext } from "./settings.js";
import type { DialogState, DialogView } from "./dialogs.ts";

type Json = Record<string, any>;
interface Scope { engine: string; pool: unknown; model: string; values: { engine: string; model: string; effort: string; licensePool: string } }
interface Scopes { channel: Scope; thread: Scope | null; locked: boolean }
interface Draft { step: "model" | "effort" | "scope" | "done"; harness: string; model: string; effort: string; notice: string }
export interface ModelDialogOptions {
  connector: Json;
  authorize: (grant: Json, options: Json) => Promise<Json>;
  // The shared General settings policy: what each scope runs on now, and its action handler.
  runtimeScopes: (ctx: Json) => Promise<Scopes>;
  handleGeneral: (action: string, data: Json, ctx: Json) => Promise<boolean>;
}

const TITLE = "Session model";
// license-pool.js is JavaScript whose defaulted parameter TypeScript reads as an empty shape.
const describeSelection = describeSelectionText as unknown as (input: { engine: string; pool: unknown; meta: Json }) => string;
const ROW = 3;
const rows = (buttons: Json[]) => {
  const out: Json[] = [];
  for (let i = 0; i < buttons.length; i += ROW) out.push(chatButtons(buttons.slice(i, i + ROW)));
  return out;
};
const draftOf = (state: DialogState): Draft => (state.modelDraft ||= { step: "model", harness: "", model: "", effort: "", notice: "" }) as Draft;
const words = (value: string, fallback: string) => value || fallback;
const conversationMeta = effectiveMeta as (meta: Json) => Json;

/**
 * The window's lists: the settings layer's for the person, on the door its save goes through (the
 * General settings' `menu` door with this window's source and surface, conversation-settings/door.ts),
 * at the session's scope when the window was opened from one, else the conversation's. They are
 * read right after `ctx.authorize()` admitted the person; a repaint only shows them, and the save
 * asks again.
 */
function windowChoices(ctx: Json): MenuRuntimeChoices {
  const door: DoorContext = { door: "menu", source: String(ctx.source || ""), surface: ctx.publicCredentials || ctx.isShared ? "shared" : "private",
    actor: { accountId: String(ctx.ownerId), principal: "person", trusted: true }, admission: async () => {} };
  const scope: SettingScope = ctx.sessionKey ? "thread" : "channel";
  const conversation = { channelId: String(ctx.channelId), slug: String(ctx.entry.slug) };
  const target = scope === "thread" ? { ...conversation, sessionKey: String(ctx.sessionKey), meta: conversationMeta(ctx.meta) } : { ...conversation, meta: ctx.meta };
  return menuRuntimeChoices((key, draft) => settingOptions(key, scope, target, door, draft));
}

export function createGoogleChatModelDialog({ connector, authorize, runtimeScopes, handleGeneral }: ModelDialogOptions): DialogView {
  // The settings context re-authorizes the opener (approved, the conversation's access policy) on
  // every click, exactly as the settings window does.
  async function current(state: DialogState) {
    const ctx = createGoogleChatSettingsContext(state, { connector, authorize }) as Json;
    await ctx.authorize();
    const scopes = await runtimeScopes(ctx);
    const now = scopes.thread || scopes.channel;
    const lists = windowChoices(ctx);
    return { ctx, scopes, now, meta: ctx.meta as Json, lists, harnesses: await lists.harnesses() };
  }
  // The license whose models the window lists for `harness`: the session's own when it is on that
  // harness, else the one the conversation runs that harness on.
  const engineFor = (harness: string, now: Scope, meta: Json) => harnessOf(now.engine) === harness
    ? now.engine : harnessSelection(harness, effectiveMeta(meta)).engine as string;
  const summary = (now: Scope, meta: Json) => `Now: ${describeSelection({ engine: now.engine, pool: now.pool, meta }) || engineLabel(now.engine)}; model ${words(now.model, "engine default")}; effort ${words(now.values.effort, "inherited default")}.`;

  async function render(state: DialogState, id: string): Promise<Json> {
    const draft = draftOf(state);
    const { scopes, now, meta, lists, harnesses } = await current(state);
    const notice = draft.notice ? [chatText(draft.notice)] : [];
    draft.notice = "";
    if (draft.step === "model") {
      // Each pass starts from what is saved now: the save refuses anything changed after this.
      state.runtimeBaseline = { channel: { ...scopes.channel.values, locked: scopes.locked },
        ...(scopes.thread ? { thread: { ...scopes.thread.values, locked: scopes.locked } } : {}) };
      const offered = (value: string) => harnesses.some(item => item.value === value);
      draft.harness = [draft.harness, harnessOf(now.engine)].find(value => value && offered(value)) || harnesses[0]?.value || "";
      if (!draft.harness) return chatCard(TITLE, [chatText(summary(now, meta)), chatText("No harness has a license this conversation can use.")]);
      const engine = engineFor(draft.harness, now, meta);
      const widgets: Json[] = [chatText(summary(now, meta)), ...notice];
      if (harnesses.length > 1) {
        widgets.push(chatText("Harness"), ...rows(harnesses.map(item => chatAction(`${item.value === draft.harness ? "✓ " : ""}${item.label || harnessLabel(item.value)}`,
          "model.harness", id, { harness: item.value }))));
      }
      const models = (await lists.models(engine)).map((item: Choice) => chatAction(`${item.value === now.model && engine === now.engine ? "✓ " : ""}${item.label || item.value}`, "model.pick", id, { model: item.value }));
      widgets.push(chatText(`Step 1 of 3 — choose a ${harnessLabel(draft.harness)} model.`),
        ...rows([chatAction("Default model", "model.pick", id, { model: "" }), ...models]),
        chatText("To choose which license runs it, use /license. Conversation-wide options are under /settings."));
      if (scopes.thread?.values.engine) widgets.push(chatButtons([chatAction("Clear this thread's choice", "model.reset", id)]));
      return chatCard(TITLE, widgets);
    }
    const engine = engineFor(draft.harness, now, meta);
    const picked = `${harnessLabel(draft.harness)}; model ${words(draft.model, "default")}`;
    if (draft.step === "effort") {
      const efforts = await lists.efforts(engine, draft.model);
      return chatCard(TITLE, [chatText(`${picked}.`), ...notice, chatText("Step 2 of 3 — choose the effort."),
        ...rows([chatAction("Inherited default", "model.effort", id, { effort: "" }), ...efforts.map(value => chatAction(value, "model.effort", id, { effort: value }))]),
        chatButtons([chatAction("← Back", "model.back", id, { step: "model" })])]);
    }
    if (draft.step === "scope") {
      const choices = [...(state.sessionKey && scopes.thread ? [chatAction("Just this thread", "model.apply", id, { scope: "thread" })] : []),
        chatAction("Whole conversation", "model.apply", id, { scope: "channel" })];
      const back = (await lists.efforts(engine, draft.model)).length ? "effort" : "model";
      return chatCard(TITLE, [chatText(`${picked}; effort ${words(draft.effort, "inherited default")}.`), ...notice,
        chatText("Step 3 of 3 — where does it apply? This thread: only this session's next turns. Whole conversation: its default, which sessions without their own choice follow."),
        chatButtons(choices), chatButtons([chatAction("← Back", "model.back", id, { step: back })])]);
    }
    return chatCard(TITLE, [...notice, chatText(summary(now, meta)), chatButtons([chatAction("Change again", "model.back", id, { step: "model" })])]);
  }

  async function handle(action: string, data: Json, state: DialogState, id: string): Promise<Json> {
    const draft = draftOf(state);
    if (action === "model.back") {
      if (!["model", "effort"].includes(data.step)) throw controlError("Unknown step.");
      draft.step = data.step;
      return render(state, id);
    }
    const { ctx, now, meta, lists, harnesses } = await current(state);
    if (action === "model.harness") {
      if (!harnesses.some(item => item.value === data.harness)) throw controlError("That harness is not available in this conversation.");
      Object.assign(draft, { step: "model", harness: data.harness, model: "", effort: "" });
      return render(state, id);
    }
    if (!draft.harness) throw controlError("Choose a model first.");
    const engine = engineFor(draft.harness, now, meta);
    if (action === "model.pick") {
      const model = typeof data.model === "string" ? data.model : "";
      if (model && !(await lists.models(engine)).some(item => item.value === model)) throw controlError("Choose a model from the list.");
      Object.assign(draft, { model, effort: "", step: (await lists.efforts(engine, model)).length ? "effort" : "scope" });
      return render(state, id);
    }
    if (action === "model.effort") {
      const effort = typeof data.effort === "string" ? data.effort : "";
      if (effort && !(await lists.efforts(engine, draft.model)).includes(effort)) throw controlError("Choose an effort from the list.");
      Object.assign(draft, { effort, step: "scope" });
      return render(state, id);
    }
    if (action === "model.apply") {
      const scope = data.scope;
      if (scope !== "thread" && scope !== "channel") throw controlError("Choose where the model applies.");
      if (draft.step !== "scope") throw controlError("Choose a model and its effort first.");
      await handleGeneral("settings.runtime.apply", { scope, [`${scope}_engine`]: draft.harness,
        [`${scope}_model`]: draft.model || RUNTIME_DEFAULT_VALUE, [`${scope}_effort`]: draft.effort || RUNTIME_DEFAULT_VALUE }, ctx);
      Object.assign(draft, { step: "done", notice: String(state.notice || "Saved. Applies to the next turn.") });
      delete state.notice;
      return render(state, id);
    }
    if (action === "model.reset") {
      await handleGeneral("settings.thread.reset", {}, ctx);
      Object.assign(draft, { step: "model", harness: "", model: "", effort: "", notice: String(state.notice || "This thread follows the conversation again.") });
      delete state.notice;
      return render(state, id);
    }
    throw new Error("Unsupported model action.");
  }

  return {
    prefix: "model.",
    kinds: { model: () => ({ tab: "general" }) },
    open: (state, id) => render(state, id),
    handle,
    back: (_state, id) => chatAction("Back to models", "model.back", id, { step: "model" }),
  };
}
