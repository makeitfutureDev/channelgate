// Google Chat's reply menu. The menu itself (its kinds, labels, order, typed commands and the one
// seal its buttons carry) is the core's (src/gateway/reply-menu.ts); this module draws it as a
// Cards v2 card and keeps the names its callers import. Old reply buttons survive restarts, those
// sealed under the retired Google Chat menu key included. Google's source envelope and the seal
// both bind the space.
import * as core from '../../gateway/reply-menu.ts';
import { chatAction, chatButtons, chatCard, chatDialogAction, chatText } from './cards.js';

const PLATFORM = 'googlechat';
// `model` opens the session model picker (the /model launcher); it is never on the reply itself.
// `automation` (first on a post an automation makes), `dashboard` and `call` carry no link: the click
// is answered with a card only the clicker sees, holding a sign-in link minted for them
// (src/gateway/dashboard-launch.ts).
export const LAUNCH_KINDS = core.LAUNCH_KINDS;
export function menuActionData({ kind, conversationId, sessionKey = '', authorId = '', relative = '', automationId = '' }) {
  return core.menuActionData({ platform: PLATFORM, kind, conversationId, sessionKey, authorId, relative, automationId });
}
export function verifyMenuAction(action, data = {}) {
  return core.verifyMenuAction(action, data, { platform: PLATFORM });
}
// `capabilities` is the connection's: with dialogs, every reply button opens its private window
// (settings, variables, the file browser, a file's preview) straight from the reply; without click
// delivery (Pub/Sub) the menu is the typed commands instead: the text rung of the same menu.
export function replyMenuCard({ footer = '', menu = null, capabilities = null } = {}) {
  const widgets = footer ? [chatText(footer)] : [];
  const { buttons, lines } = core.replyMenu({ platform: PLATFORM, menu });
  if (menu?.conversationId && capabilities?.buttons === false) {
    for (const line of lines) widgets.push(chatText(line));
  } else if (menu?.conversationId) {
    const action = capabilities?.modals === true ? chatDialogAction : chatAction;
    // Automation, Dashboard and Call are plain clicks (never a dialog): their answer is a private card.
    const draw = item => (item.launch ? chatAction : action)(item.label, item.action, '', item.data);
    const row = buttons.filter(item => item.kind !== 'file').map(draw);
    if (row.length) widgets.push(chatButtons(row));
    for (const item of buttons.filter(entry => entry.kind === 'file')) widgets.push(chatButtons([draw(item)]));
  }
  return chatCard('ChannelGate', widgets);
}

// Another feature's card that an automation posted (a reminder's Acknowledge card) with the menu's
// launch buttons — ⏰ Automation — first in the card's button row (a row of their own when it has
// none). Their click is answered with a card only the clicker sees (controls.js), never by
// replacing this one; the card's own buttons keep their data and order. A card without a menu (or
// a menu with no launch button) is returned unchanged, the very same object. `capabilities` is the
// connection's: one without click delivery (Pub/Sub) gets no launch button at all (its finalizer
// would only strip it again), but the typed twins of the same launches under the card
// (`Automation: /automation <id>`), as its reply menu lists them.
export function withLaunchButtons(card, menu = null, capabilities = null) {
  if (!card || !menu?.conversationId) return card;
  const launch = core.replyMenu({ platform: PLATFORM, menu }).buttons.filter(item => item.launch).map(item => chatAction(item.label, item.action, '', item.data));
  const sections = Array.isArray(card.sections) ? card.sections : [];
  if (!launch.length || !sections.length) return card;
  const last = sections[sections.length - 1];
  const widgets = Array.isArray(last.widgets) ? last.widgets : [];
  // The finalizer's own rule: only a declared `buttons: true` keeps a button (undeclared is the
  // least capable value), so anything else gets the typed lines.
  if (capabilities && capabilities.buttons !== true) {
    const typed = core.replyMenuLaunchLines(menu).map(line => chatText(line));
    return { ...card, sections: [...sections.slice(0, -1), { ...last, widgets: [...widgets, ...typed] }] };
  }
  const row = widgets.findLastIndex(widget => Array.isArray(widget?.buttonList?.buttons));
  const merged = row < 0 ? [...widgets, chatButtons(launch)]
    : widgets.map((widget, index) => (index === row ? { ...widget, buttonList: { ...widget.buttonList, buttons: [...launch, ...widget.buttonList.buttons] } } : widget));
  return { ...card, sections: [...sections.slice(0, -1), { ...last, widgets: merged }] };
}
