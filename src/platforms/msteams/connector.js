// The Microsoft Teams ChatConnector.
import { createTeamsConversationNameResolver } from "./conversation-name.js";
import { adaptiveCardAttachment } from "./cards.js";
import { replyMenuCard, withLaunchActions } from "./reply-menu.js";
import { renderUiCard } from "./ui-render.ts";
import { uiNotice } from "../ui-intent.ts";
import { validateConnector } from "../connector.js";
import { parseConversationId } from "../ids.js";
import { createTeamsApi, isConversationId } from "./api.js";
import { buildNameDirectory, normalizeName } from "../format/mentions.js";
import { rememberTeamsServiceUrl, teamsServiceUrl } from './service-routing.js';
import { createTeamsMemberRoster } from './member-roster.ts';

const DIRECTORY_TTL_MS = 15 * 60 * 1000;

export function toConversationId(conversationId) {
  const value = String(conversationId || "").trim();
  const { platform, id } = parseConversationId(value);
  return platform === "msteams" ? id : value;
}

// How a Teams turn shows it is working. A turn posts one working placeholder that the final answer
// replaces; liveness is the native typing indicator (`typing` below), so the placeholder is never
// edited with heartbeats (../conversation-progress.js). `typingIndicator` holds even for an
// injected API client without the typing call: the placeholder then simply stays as posted. The
// placeholder wording is the TURN's own (`turnWorkingText`, ../conversation-turn.ts): no
// `workingText` is declared, so a delegated request (../thread-conversation-surface.ts) and an
// agent-mail hop keep the shared "Working on it…" line here. Exported so a test's fake Teams
// connector carries the same facts as the real one.
export const TEAMS_TURN_FACTS = Object.freeze({
  progressStyle: "working",
  typingIndicator: true,
  turnWorkingText: "_⏳ Agent is working…_",
  turnWorkingVoiceText: "_⏳ Preparing voice transcription…_",
});

// The run-stats line and the reply menu share one small card under the answer text.
function footerAttachments(footer, menu) {
  return footer || menu?.conversationId ? [adaptiveCardAttachment(replyMenuCard({ footer, menu }))] : [];
}

/**
 * @param {{auth?: object, capabilities?: object, api?: ReturnType<typeof createTeamsApi>|null,
 * apiForServiceUrl?: Function|null, botId?: string, tenantId?: string, serviceUrl?: string, log?: Console}} options
 */
export function createTeamsConnector({ auth, capabilities, api = null, apiForServiceUrl = null, botId = "", tenantId = "", serviceUrl, log = console } = {}) {
  const defaultApi = api || createTeamsApi({ auth, ...(serviceUrl ? { serviceUrl } : {}) });
  const regionalApis = new Map();
  const apiForConversation = conversationId => {
    const url = teamsServiceUrl(botId, toConversationId(conversationId));
    if (!url || url === defaultApi.serviceUrl) return defaultApi;
    if (!regionalApis.has(url)) regionalApis.set(url, apiForServiceUrl?.(url) || createTeamsApi({ auth, serviceUrl: url }));
    return regionalApis.get(url);
  };
  // Public roster/file controls use connector.api too; route them by the same persisted
  // conversation reference as foreground, scheduled and background messages.
  const teams = new Proxy(defaultApi, { get(target, property) {
    const value = target[property];
    if (typeof value !== 'function' || ['createConversation', 'teamInfo', 'listChannels'].includes(property)) return value;
    return (conversationId, ...args) => apiForConversation(conversationId)[property](toConversationId(conversationId), ...args);
  } });
  const directories = new Map();
  const threadFor = (key) => (/^[0-9]+$/.test(String(key || "")) ? String(key) : null);

  async function directoryFor(conversationId) {
    const id = toConversationId(conversationId);
    if (!isConversationId(id)) return { map: new Map(), maxWords: 1 };
    const hit = directories.get(id);
    if (hit && Date.now() - hit.at < DIRECTORY_TTL_MS) return hit.snapshot;
    try {
      const members = await teams.listMembers(id);
      const snapshot = buildNameDirectory(
        // The mention entity must carry the Bot Framework id, so that is what the directory maps to.
        members.map((m) => ({ id: m.id, names: [m.name, m.email].filter(Boolean) })),
        normalizeName,
      );
      directories.set(id, { snapshot, at: Date.now() });
      return snapshot;
    } catch (err) {
      // A channel roster needs RSC consent the tenant admin may not have granted. Without it
      // mentions simply stay literal text, which is the correct degradation.
      log.warn?.(`[msteams] roster read failed for ${id}: ${err?.message || err}`);
      return hit?.snapshot || { map: new Map(), maxWords: 1 };
    }
  }

  async function openDm(userId, { sourceConversationId = '' } = {}) {
    const id = String(userId || "");
    if (!isConversationId(id) || !botId) return "";
    const sourceApi = sourceConversationId ? apiForConversation(sourceConversationId) : defaultApi;
    const destination = await sourceApi.createConversation({ userId: id, botId, tenantId }).catch(() => '');
    if (destination && sourceApi.serviceUrl) rememberTeamsServiceUrl(botId, destination, sourceApi.serviceUrl);
    return destination;
  }

  return validateConnector({
    platform: "msteams",
    capabilities,
    // Final answers carry the Files/Variables/Settings menu (reply-menu.js) under their stats line.
    replyMenu: true,
    ...TEAMS_TURN_FACTS,
    ready: () => true,
    api: teams,
    conversationName: createTeamsConversationNameResolver({ auth, apiForServiceUrl }),
    botId,
    // The conversation's people for the dashboard's named-members picker (member-roster.ts).
    ...(typeof defaultApi.listMembers === "function" ? { memberRoster: createTeamsMemberRoster({ listMembers: id => teams.listMembers(id), botId, tenantId }) } : {}),

    // `mentions` is the entity array the Teams formatter produced alongside this chunk's text. Text
    // and entities MUST travel together: an `<at>` tag whose entity was dropped renders as literal
    // markup and pings nobody, which looks like the bot forgot how to address people.
    rememberServiceUrl: (conversationId, url) => rememberTeamsServiceUrl(botId, toConversationId(conversationId), url),
    async post({ conversationId, threadKey, text, mentions = [], footer = "", menu = null, ephemeralTo = "", buttons = null, signal, retry = true } = {}) {
      const id = toConversationId(conversationId);
      let body = String(text ?? "");
      const attachments = footerAttachments(footer, menu);
      if (buttons?.length) {
        const labels = buttons.map((b) => b?.text || b?.label).filter(Boolean);
        if (labels.length) body += `\n\n_Reply with one of: ${labels.join(" · ")}_`;
      }
      // Teams has no ephemeral message at all. Same rule as Google Chat: a notice addressed to one
      // person goes to their 1:1 chat, and only falls back to the room if that cannot be opened.
      if (ephemeralTo && !capabilities?.ephemeral) {
        const dm = await openDm(ephemeralTo, { sourceConversationId: id });
        if (dm) {
          const res = await teams.sendActivity(dm, { text: body, entities: mentions, attachments });
          return { messageId: res.messageId, conversationId: dm, threadKey: "", ephemeral: true };
        }
      }
      const thread = threadFor(threadKey) || "";
      const res = await teams.sendActivity(id, { text: body, entities: mentions, attachments, threadKey: thread, signal, ...(retry ? {} : { retry: false }) });
      return { messageId: res.messageId, conversationId: id, threadKey: thread };
    },

    // `menu`: an automation's reply menu (platforms/notify.js) whose ⏰ Automation leads the card's
    // own actions; a shared post only.
    async postCard({ conversationId, threadKey, card, text = "", ephemeralTo = "", menu = null } = {}) {
      const attachment = adaptiveCardAttachment(ephemeralTo ? card : withLaunchActions(card, menu));
      let id = toConversationId(conversationId);
      let thread = threadFor(threadKey) || "";
      if (ephemeralTo) {
        const dm = await openDm(ephemeralTo, { sourceConversationId: id });
        // Native private forms must not fall back to posting their contents into a room.
        if (!dm) throw new Error("Cannot open a private Teams chat for this card");
        id = dm; thread = "";
      }
      const res = await teams.sendActivity(id, { text: String(text), threadKey: thread, attachments: [attachment] });
      return { messageId: res.messageId, conversationId: id, threadKey: thread, ...(ephemeralTo ? { ephemeral: true } : {}) };
    },

    async updateCard({ conversationId, messageId, card, text = "" } = {}) {
      await teams.updateActivity(toConversationId(conversationId), messageId, { text: String(text), attachments: [adaptiveCardAttachment(card)] });
    },

    // A card of the neutral model (../ui-intent.ts) as this connection's Adaptive Card; `personName`
    // names the people its person blocks mention (their entities ride the card).
    renderUi: (ui, { personName } = {}) => ({ card: renderUiCard(ui, { personName }).card }),

    // Repaint a posted card with a new state: a card, or a settled notice ({ title, text }).
    async updateUi({ conversationId, messageId, ui, text = "" } = {}) {
      const state = Array.isArray(ui?.body) ? ui : uiNotice(ui.title, ui.text);
      await teams.updateActivity(toConversationId(conversationId), messageId, { text: String(text || state.text), attachments: [adaptiveCardAttachment(renderUiCard(state).card)] });
    },

    async edit({ conversationId, messageId, text, mentions = [], footer = "", menu = null, signal } = {}) {
      const attachments = footerAttachments(footer, menu);
      await teams.updateActivity(toConversationId(conversationId), messageId, { text: String(text ?? ""), entities: mentions, attachments, signal });
    },

    ...(typeof defaultApi.sendTypingActivity === "function" ? {
      async typing({ conversationId, threadKey, signal } = {}) {
        await teams.sendTypingActivity(toConversationId(conversationId), { threadKey: threadFor(threadKey) || "", signal });
      },
    } : {}),

    async remove({ conversationId, messageId } = {}) {
      await teams.deleteActivity(toConversationId(conversationId), messageId);
    },

    openDm,
    // A Teams thread handle is the root activity id, which is digits. Anything else is a synthetic
    // key from shared plumbing and must post into the conversation itself rather than be smuggled
    // into a ";messageid=" suffix.
    threadFor,
    // Only channels have reply chains; 1:1 and group chats are flat.
    supportsThreads: (conversationId) => /@thread\.(?:tacv2|skype)(?:;|$)/.test(String(toConversationId(conversationId))),
    directory: (conversationId) => directoryFor(conversationId),
  });
}
