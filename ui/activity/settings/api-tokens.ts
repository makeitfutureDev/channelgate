// Channels → API tokens: a token lets an automation start runs in one conversation over the HTTP
// run API, acting as the person. Its own routes, per conversation; the server decides access on
// every request. The page that draws it names the conversation (`tokens.channelId`); with
// `picker` the section lists the person's conversations and lets them choose one.
//
// A minted token is shown once, in a dialog: its value lives only in that dialog's local
// variables and nodes, never in the page's state, and closing the dialog removes it for good.
// The list shows a token's prefix and last four characters only.
import type { ApiTokenConversations, ApiTokenList, MintedApiToken } from "../../contracts/settings.ts";
import { ApiError } from "../../kit/api.ts";
import { h } from "../../kit/dom.ts";
import { button, card, copy, empty, field, form, isRecord, list, row, type Section, type SettingsPage, text, type TokenState, value, when } from "./parts.ts";

const path = (channelId: string, ...rest: string[]) => ["/api/api-tokens", channelId, ...rest].filter(Boolean).map((part, index) => (index ? encodeURIComponent(part) : part)).join("/");

// Why a token request failed, in words for the person.
function refusal(error: unknown): string {
  if (error instanceof ApiError) {
    const said = isRecord(error.body) && typeof error.body.error === "string" ? error.body.error : "";
    if (error.status === 403) return "You no longer have access to that conversation.";
    if (said && error.status !== 503 && error.status !== 401) return said;
  }
  return "That couldn’t be done. Please try again.";
}

const tokens = (page: SettingsPage, fields: Partial<TokenState>) => page.set(state => ({ tokens: { ...state.tokens, ...fields } }));

function readList(value: unknown): ApiTokenList {
  if (!isRecord(value)) throw new TypeError("The token list is not an object");
  return { manager: value.manager === true, tokens: list(value.tokens), example: text(value.example) };
}

async function loadList(page: SettingsPage): Promise<void> {
  const channelId = page.state().tokens.channelId;
  tokens(page, { list: null, message: "" });
  if (!channelId) return;
  try {
    const answer = readList(await page.api.get(path(channelId)));
    if (page.state().tokens.channelId === channelId) tokens(page, { list: answer });
  } catch (error) {
    if (page.state().tokens.channelId === channelId) tokens(page, { message: refusal(error) });
  }
}

async function loadChannels(page: SettingsPage): Promise<void> {
  tokens(page, { loading: true, message: "" });
  try {
    const answer = await page.api.get<ApiTokenConversations>("/api/api-tokens");
    const channels = list<ApiTokenConversations["channels"][number]>(isRecord(answer) ? answer.channels : null);
    const picked = page.state().tokens.channelId;
    tokens(page, { channels, channelId: channels.some(channel => channel.channelId === picked) ? picked : channels[0]?.channelId ?? "" });
  } catch (error) {
    tokens(page, { channels: page.state().tokens.channels ?? [], message: refusal(error) });
  }
  tokens(page, { loading: false });
  await loadList(page);
}

// The one place a minted token is shown. Its value is held by this function's variables and the
// dialog's nodes only; closing the dialog (the button, Escape) removes both.
function showToken(minted: MintedApiToken): void {
  const name = text(minted.record?.name) || "Your token";
  const tokenField = h("input", { class: "settings-input", attrs: { type: "text", readonly: true, autocomplete: "off", spellcheck: "false" }, aria: { label: name } });
  tokenField.value = minted.token;
  const example = h("pre", { class: "settings-code" }, minted.example);
  const copyButton = h("button", { class: "settings-button primary", attrs: { type: "button" } }, "Copy");
  const done = h("button", { class: "settings-button ghost", attrs: { type: "button" } }, "I’ve copied it");
  const dialog = h("dialog", { class: "settings-token-dialog", aria: { label: "Copy your new token now" } },
    h("h2", null, "Copy your new token now"),
    copy("It is shown only this once; the gateway keeps no copy. Closing this hides it for good."),
    h("label", { class: "settings-field" }, h("span", { class: "settings-label" }, name), tokenField),
    example,
    h("div", { class: "settings-form-actions" }, copyButton, done));
  tokenField.addEventListener("focus", () => tokenField.select());
  copyButton.addEventListener("click", () => {
    void globalThis.navigator?.clipboard?.writeText(tokenField.value).then(() => { copyButton.textContent = "Copied"; }, () => { tokenField.select(); });
  });
  done.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    tokenField.value = "";
    example.textContent = "";
    dialog.remove();
  }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

const INTRO = "A token lets an automation (Make.com, a script, a CI job) start runs in this conversation over the HTTP run API. Runs act as you, with your current access here, and stop working when you revoke the token or lose access.";

export const apiTokensSection = ({ picker }: { picker: boolean }): Section => {
  const reload = picker ? loadChannels : loadList;
  return {
  enter: page => reload(page),
  view({ state, locked }) {
    const tok = state.tokens;
    const busy = locked || tok.loading;
    if (!picker) {
      const listed = card("API tokens", INTRO,
        tok.message ? h("p", { class: "settings-error" }, tok.message) : null,
        !tok.list ? (tok.message ? null : empty("Loading tokens…"))
          : tok.list.tokens.length
            ? tok.list.tokens.map(t => row(t.name,
              `${t.prefix}…${t.last4} · ${t.mine ? "yours" : `created by ${t.createdByName || t.createdBy}`} · created ${when(t.createdAt)} · ${t.lastUsedAt ? `last used ${when(t.lastUsedAt)}` : "never used"}`,
              [button("Revoke", "token-revoke", { kind: "danger", data: { id: t.id, name: t.name }, disabled: busy })], `token:${t.id}`))
            : empty(tok.list.manager ? "No tokens in this conversation." : "You have no tokens in this conversation."));
      const add = card("Create a token", "Give it a name that says where it is used. It is shown once, right after you create it.",
        form("token-create", tok.channelId, [field("Name", h("input", { class: "settings-input", attrs: { type: "text", name: "name", maxlength: 80, placeholder: "Make.com invoice flow", autocomplete: "off", spellcheck: "false", disabled: busy } }))],
          "Create token", "token-create", { locked: busy, state }));
      return [listed, add];
    }
    const intro = card("API tokens", "A token lets an automation (Make.com, a script, a CI job) start runs in one conversation over the HTTP run API. Runs act as you, with your current access there, and stop working when you revoke the token or lose access. Channel managers and admins also see everyone’s tokens in their conversations.");
    if (!tok.channels) { intro.append(empty("Loading your conversations…")); return [intro]; }
    if (!tok.channels.length) { intro.append(empty(tok.message || "There is no conversation you can create a token in yet.")); return [intro]; }
    intro.append(field("Conversation", h("select", { class: "settings-input", attrs: { name: "conversation", disabled: busy }, dataset: { action: "token-conversation" } },
      tok.channels.map(channel => h("option", { attrs: { value: channel.channelId, selected: channel.channelId === tok.channelId } }, `${channel.name}${channel.count ? ` (${channel.count})` : ""}`)))));
    const listed = card(tok.list?.manager ? "Tokens in this conversation" : "Your tokens here", "",
      tok.message ? h("p", { class: "settings-error" }, tok.message) : null,
      !tok.list ? (tok.message ? null : empty("Loading tokens…"))
        : tok.list.tokens.length
          ? tok.list.tokens.map(t => row(t.name,
            `${t.prefix}…${t.last4} · ${t.mine ? "yours" : `created by ${t.createdByName || t.createdBy}`} · created ${when(t.createdAt)} · ${t.lastUsedAt ? `last used ${when(t.lastUsedAt)}` : "never used"}`,
            [button("Revoke", "token-revoke", { kind: "danger", data: { id: t.id, name: t.name }, disabled: busy })], `token:${t.id}`))
          : empty(tok.list.manager ? "No tokens in this conversation." : "You have no tokens in this conversation."));
    const add = card("Create a token", "Give it a name that says where it is used.",
      form("token-create", tok.channelId, [field("Name", h("input", { class: "settings-input", attrs: { type: "text", name: "name", maxlength: 80, placeholder: "Make.com invoice flow", autocomplete: "off", spellcheck: "false", disabled: busy } }))],
        "Create token", "token-create", { locked: busy, state }));
    return [intro, listed, add];
  },
  actions: {
    "token-conversation": (page, action) => {
      tokens(page, { channelId: action.value });
      return loadList(page);
    },
    "token-revoke": async (page, action) => {
      const name = action.data.name ?? "";
      if (!page.confirm(`Revoke “${name}”? Automations using it get 401 from the next request.`)) return;
      const channelId = page.state().tokens.channelId;
      tokens(page, { loading: true, message: "" });
      try {
        await page.api.post(path(channelId, action.data.id ?? "", "revoke"), {});
        page.set({ notice: `Revoked “${name}”.`, noticeKind: "ok" });
        tokens(page, { loading: false });
        await reload(page);
      } catch (error) {
        tokens(page, { loading: false, message: refusal(error) });
      }
    },
    "token-create": async (page, action) => {
      const channelId = page.state().tokens.channelId;
      const created = action.element as HTMLFormElement;
      tokens(page, { loading: true });
      page.set({ formError: null });
      let minted: MintedApiToken | null = null;
      try {
        const answer = await page.api.post<MintedApiToken>(path(channelId), { name: value(action, "name") });
        if (!isRecord(answer) || typeof answer.token !== "string" || !isRecord(answer.record)) throw new Error("unavailable");
        minted = answer;
      } catch (error) {
        tokens(page, { loading: false });
        page.set({ formError: { form: "token-create", message: refusal(error) } });
        return;
      }
      created.reset();
      tokens(page, { loading: false });
      page.set({ notice: `Token “${text(minted.record.name)}” created.`, noticeKind: "ok" });
      showToken(minted);
      minted = null;
      await reload(page);
    },
  },
  };
};

