// Test doubles of a Teams and a Google Chat connector's card-model half (renderUi / updateUi), as
// the real connectors (src/platforms/msteams/connector.js, googlechat/connector.js) define it: the
// card drawn by that chat system's own renderer, a repaint sent through the double's `updateCard`
// so a test that records card updates keeps recording them.
import { renderUiCard as teamsCard } from "../../src/platforms/msteams/ui-render.ts";
import { renderUiCard as chatCard } from "../../src/platforms/googlechat/ui-render.ts";
import { uiNotice, type UiCard } from "../../src/platforms/ui-intent.ts";

type Connector = Record<string, any>;
type PersonName = (userId: string) => string | null | undefined;
const stateOf = (ui: any): UiCard => (Array.isArray(ui?.body) ? ui : uiNotice(ui.title, ui.text));

/** A Teams connector double with the real renderer's renderUi and updateUi. */
export function withTeamsUi<T extends Connector>(connector: T): T {
  return Object.assign(connector, {
    renderUi: (ui: UiCard, { personName }: { personName?: PersonName } = {}) => ({ card: teamsCard(ui, { personName }).card }),
    async updateUi({ conversationId, messageId, ui, text = "" }: Connector) {
      const state = stateOf(ui);
      return connector.updateCard?.({ conversationId, messageId, card: teamsCard(state).card, text: text || state.text });
    },
  });
}

/** A Google Chat connector double with the real renderer's renderUi and updateUi, for its own capabilities. */
export function withChatUi<T extends Connector>(connector: T, capabilities: Record<string, unknown> = connector.capabilities || { buttons: true, modals: true }): T {
  return Object.assign(connector, {
    renderUi: (ui: UiCard, { personName }: { personName?: PersonName } = {}) => {
      const card = chatCard(ui, { capabilities, personName });
      return card ? { card } : null;
    },
    async updateUi({ conversationId, messageId, ui, text = "" }: Connector) {
      const state = stateOf(ui);
      return connector.updateCard?.({ conversationId, messageId, card: chatCard(state, { capabilities }), text: text || state.text });
    },
  });
}
