// The Teams reply menu — 📂 Files · 🔑 Variables · ⚙️ Settings, 📊 Dashboard and (while the
// gateway offers voice calls) 📞 Call, plus one 📄 button per workspace file the answer
// referenced — under the run-stats line, matching Slack's reply footer. A post an automation makes
// leads with ⏰ Automation (that automation's settings). Automation, Dashboard and Call carry no
// link: the click opens a window only the clicker sees, with a sign-in link minted for them
// (src/gateway/dashboard-launch.ts).
//
// The menu itself (its kinds, labels, order and the one seal its buttons carry) is the core's
// (src/gateway/reply-menu.ts); this module draws it as Teams' Adaptive Card and keeps the names its
// callers import. Buttons hold no server-side state, so they keep working on old replies and across
// restarts, and buttons sealed under the retired Teams menu key still verify. A click is honoured
// only in the conversation Teams itself reports for the invoke; Files, Variables, Settings and a
// file button only by the requester when the reply had one (an automation post is unbound, as in
// Slack), while Automation, Dashboard and Call answer whoever clicked with a link for their OWN account when
// that account may talk in the conversation (gateway/dashboard-launch.ts, replyButtonAccess). Every
// window re-applies the clicker's own live authorization.
// The seal stops a crafted invoke from naming another conversation, session or requester; a file
// path never widens access because it is confined to the workspace and the clicker can browse it.
import * as core from '../../gateway/reply-menu.ts';

const PLATFORM = 'msteams';
// Teams has no session model picker on a reply button.
export const MENU_KINDS = Object.freeze(core.MENU_KINDS.filter(kind => kind !== 'model'));
export const LAUNCH_KINDS = core.LAUNCH_KINDS;
export const MAX_MENU_FILE_BUTTONS = core.MAX_MENU_FILE_BUTTONS;

// Every reply-menu button opens Teams' task module (a window only the clicker sees).
const taskData = (action, data) => ({ msteams: { type: 'task/fetch' }, cgAction: action, ...data });

export function menuActionData({ kind, conversationId, sessionKey = '', authorId = '', relative = '', automationId = '' }) {
  if (!MENU_KINDS.includes(kind)) throw new Error('A menu button needs a kind and conversation.');
  return taskData(`menu.${kind}`, core.menuActionData({ platform: PLATFORM, kind, conversationId, sessionKey, authorId, relative, automationId }));
}

// Returns the verified fields, or null for anything not produced by menuActionData (or by the
// retired Teams menu key, for buttons on replies posted before the one card key).
export function verifyMenuAction(action, data = {}) {
  return core.verifyMenuAction(action, data, { platform: PLATFORM, kinds: MENU_KINDS });
}

const button = (title, data) => ({ type: 'Action.Submit', title: String(title).slice(0, 80), associatedInputs: 'none', data });

// The answer stays in activity text so its Markdown and mention entities keep their normal
// rendering; only the footer needs native small type, which Markdown cannot produce.
// The card body is the stats line (when present) and the Automation/Dashboard/Call row (when
// offered, Automation first), followed by the fixed menu and the file buttons.
export function replyMenuCard({ footer = '', menu = null } = {}) {
  const body = [{ type: 'Container', minHeight: '8px', items: [] }];
  if (footer) body.push({ type: 'TextBlock', text: String(footer), size: 'Small', isSubtle: true, wrap: true, spacing: 'None' });
  const actions = [];
  if (menu?.conversationId) {
    const { buttons } = core.replyMenu({ platform: PLATFORM, menu });
    // Automation, Dashboard and Call sit in their own row of the body: Teams renders no more than
    // six actions in one set, and the card's own set is already full with the three fixed buttons
    // and three files.
    const launch = buttons.filter(item => item.launch).map(item => button(item.label, taskData(item.action, item.data)));
    if (launch.length) body.push({ type: 'ActionSet', spacing: 'Small', actions: launch });
    for (const item of buttons.filter(entry => !entry.launch)) actions.push(button(item.label, taskData(item.action, item.data)));
  }
  return { $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4', body,
    ...(actions.length ? { actions } : {}) };
}

// Another feature's card that an automation posted (a reminder's Acknowledge card) with the menu's
// launch buttons — ⏰ Automation — first in its own action row. They open Teams' task module, a
// window only the clicker sees, so the card itself is never replaced by their click; the card's own
// actions keep their data and order. A card without a menu (or a menu with no launch button) is
// returned unchanged, the very same object.
export function withLaunchActions(card, menu = null) {
  if (!card || !menu?.conversationId) return card;
  const launch = core.replyMenu({ platform: PLATFORM, menu }).buttons.filter(item => item.launch).map(item => button(item.label, taskData(item.action, item.data)));
  return launch.length ? { ...card, actions: [...launch, ...(Array.isArray(card.actions) ? card.actions : [])] } : card;
}
