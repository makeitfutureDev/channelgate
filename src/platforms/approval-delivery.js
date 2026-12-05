// Approval presentation only. Authority and one-shot decisions remain in the shared backend.
import { platformOfConversation } from "./ids.js";
import { platformOr } from "./registry.js";
import { liveConnector } from "./live.js";
import { postPrivately } from "./notify.js";
import { approvalCard, messageCard } from "./msteams/cards.js";
import { adaptiveSettingsToChat } from './googlechat/cards.js';

export function approvalDeliveryFor(conversationId) {
  const adapter = platformOr(platformOfConversation(conversationId));
  if (adapter.capabilities.richCards === "block-kit") return null;
  const connector = liveConnector(adapter.id);
  if (!connector || connector.ready?.() === false) return null;
  // The connector carries its CONNECTION's capabilities: a Google Chat app on the Pub/Sub
  // connection renders cards but never receives their clicks, so it decides through private links.
  const capabilities = connector.capabilities || adapter.capabilities;
  const nativeCards = ['adaptive-cards', 'cards-v2'].includes(adapter.capabilities.richCards) && capabilities.buttons === true;
  const render = card => adapter.capabilities.richCards === 'cards-v2' ? adaptiveSettingsToChat(card) : card;
  const delivery = {
    requiresLinks: false,
    supportsPrivateLinks: adapter.id !== "msteams" && !(nativeCards && connector.postCard),
    capabilities,
    async post({ threadKey, id, title, target, scopes, authorId, approvalType, approveText = "", denyText = "", decidedElsewhere = "" }) {
      const text = `Approval requested: ${title}`;
      // Cards v2 buttons carry the request's own labels ("Create 3 forks" / "Cancel"); the Teams
      // card keeps its established Approve / Deny wording.
      const labels = adapter.capabilities.richCards === 'cards-v2' ? { approveText: approveText || "Approve", denyText: denyText || "Deny" } : {};
      if (nativeCards && connector.postCard) {
        try {
          return await connector.postCard({ conversationId, threadKey,
            card: render(approvalCard({ id, title, details: target, scopes, authorId, approvalType, ...labels })), text });
        } catch { /* Teams stays in the source thread; other surfaces can use private links. */ }
      }
      if (nativeCards && connector.postCard) {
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
    async update({ messageId, title, text }) {
      if (nativeCards && connector.updateCard) {
        return connector.updateCard({ conversationId, messageId, card: render(messageCard({ title, text })), text });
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
