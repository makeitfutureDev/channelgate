// Approval presentation only. Authority and one-shot decisions remain in the shared backend.
// The card itself is defined once (gateway/approval-card.ts) and drawn by the connection's own
// renderer (`renderUi` / `updateUi`), so this module builds no chat system's format.
import { platformOfConversation } from "./ids.js";
import { platformOr } from "./registry.js";
import { liveConnector } from "./live.js";
import { postPrivately } from "./notify.js";
import { uiNotice } from "./ui-intent.ts";
import { approvalRequestCard } from "../gateway/approval-card.ts";
import { getUser } from "../config/store.js";

// Whether an approval's decision links may be sent privately to its requester: only where the chat
// system declares `privateDecisionLinks`, and never beside a clickable card this connection posts,
// whose own buttons decide (a second, bearer-link path would only widen who holds a decision).
/** @param {Record<string, any>} capabilities the chat system's declared capabilities @param {boolean} clickableCard */
export function privateDecisionLinksFor(capabilities, clickableCard) {
  return capabilities?.privateDecisionLinks === true && !clickableCard;
}

export function approvalDeliveryFor(conversationId) {
  const adapter = platformOr(platformOfConversation(conversationId));
  if (adapter.capabilities.richCards === "block-kit") return null;
  const connector = liveConnector(adapter.id);
  if (!connector || connector.ready?.() === false) return null;
  // The connector carries its CONNECTION's capabilities: a Google Chat app on the Pub/Sub
  // connection renders cards but never receives their clicks, so it decides through private links.
  const capabilities = connector.capabilities || adapter.capabilities;
  const nativeCards = ['adaptive-cards', 'cards-v2'].includes(adapter.capabilities.richCards) && capabilities.buttons === true;
  const delivery = {
    requiresLinks: false,
    supportsPrivateLinks: privateDecisionLinksFor(adapter.capabilities, Boolean(nativeCards && connector.postCard)),
    capabilities,
    async post({ threadKey, id, title, target, scopes, authorId, approvalType, approveText = "", denyText = "", requiredTier = "", durable = false, modelRequested = false, decidedElsewhere = "" }) {
      const text = `Approval requested: ${title}`;
      if (nativeCards && connector.postCard) {
        try {
          // A dialog opened from a routed card click is not drawn as a dialog on these chat systems
          // yet (card-actions `open`), so a sign-off card's comment box rides the card.
          const card = approvalRequestCard({ id, toolName: title, target, authorId, approvalType, approveText, denyText, requiredTier, durable, modelRequested },
            { scopes, commentDialog: false });
          // The requester's display name, for a renderer that mentions a person by name (a Teams mention).
          const name = authorId ? String((await getUser(authorId).catch(() => null))?.name || "").trim() : "";
          const shown = await connector.renderUi?.(card, { personName: (userId) => (userId === authorId ? name : "") });
          if (shown?.card) return await connector.postCard({ conversationId, threadKey, card: shown.card, text });
        } catch { /* Teams stays in the source thread; other surfaces can use private links. */ }
        const reason = `Approval controls could not be displayed in this thread. No action was approved. Retry the original request here; if it keeps failing, ask an administrator to check ${adapter.label} card delivery.`;
        await connector.post({ conversationId, threadKey, text: reason });
        throw new Error(reason);
      }
      // A request its requester can never decide (an admin approving a person, a manager admitting
      // one) has no private-link form. It stays saved, and the conversation is told in full what
      // is asked and where it is decided, instead of being promised links nobody receives.
      if (decidedElsewhere) return connector.post({ conversationId, threadKey, text: [text, target, decidedElsewhere].filter(Boolean).join("\n\n") });
      delivery.requiresLinks = true;
      // Sensitive decision links are delivered privately, never embedded in this room notice.
      return connector.post({ conversationId, threadKey, text: `${text}. Check your private chat for decision links.` });
    },
    // The card's new state: `ui` (gateway/approval-card.ts approvalOutcomeNotice), or a title and a
    // line. `text` is the message's own line, and all of it where no card is shown.
    /** @param {{ messageId: any, title?: string, text: string, ui?: import("./ui-intent.ts").UiCard | null }} state */
    async update({ messageId, title = "", text, ui = null }) {
      if (nativeCards && typeof connector.updateUi === "function") {
        return connector.updateUi({ conversationId, messageId, ui: ui || uiNotice(title || "Approval", text), text });
      }
      return connector.edit({ conversationId, messageId, text });
    },
    privately({ threadKey, userId, text }) {
      if (!delivery.supportsPrivateLinks) return Promise.resolve(null);
      return postPrivately(connector, { conversationId, threadKey, userId, text });
    },
  };
  return delivery;
}
