// Old reply buttons survive restarts. Google's source envelope and the seal both bind the space.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { getDb, metaGet } from '../../db/index.js';
import { chatAction, chatButtons, chatCard, chatDialogAction, chatText } from './cards.js';

// `model` opens the session model picker (the /model launcher); it is never on the reply itself.
const KINDS = ['files', 'secrets', 'settings', 'file', 'model'];
const KEY = 'googlechat_reply_menu_key';
function seal(data) {
  getDb().prepare('INSERT OR IGNORE INTO _meta(key, value) VALUES(?, ?)').run(KEY, randomBytes(32).toString('base64'));
  return createHmac('sha256', Buffer.from(metaGet(KEY), 'base64')).update(JSON.stringify([data.k, data.c, data.t, data.u, data.p])).digest('base64url');
}
export function menuActionData({ kind, conversationId, sessionKey = '', authorId = '', relative = '' }) {
  if (!KINDS.includes(kind) || !conversationId) throw new Error('Menu requires a kind and conversation.');
  // `p` is the file a file button opens, or the folder a /files launcher opens on.
  const data = { k: kind, c: String(conversationId), t: String(sessionKey), u: String(authorId), p: kind === 'file' || kind === 'files' ? String(relative) : '' };
  return { ...data, s: seal(data) };
}
export function verifyMenuAction(action, data = {}) {
  const kind = String(action).replace(/^menu\./, '');
  if (!KINDS.includes(kind) || data.k !== kind || ['c', 't', 'u', 'p', 's'].some(key => typeof data[key] !== 'string')) return null;
  const expected = Buffer.from(seal(data)), supplied = Buffer.from(data.s);
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return null;
  return { kind, conversationId: data.c, sessionKey: data.t, authorId: data.u, relative: data.p };
}
// `capabilities` is the connection's: with dialogs, every reply button opens its private window
// (settings, variables, the file browser, a file's preview) straight from the reply; without click
// delivery (Pub/Sub) the menu is the typed commands instead.
export function replyMenuCard({ footer = '', menu = null, capabilities = null } = {}) {
  const widgets = footer ? [chatText(footer)] : [];
  if (menu?.conversationId && capabilities?.buttons === false) {
    widgets.push(chatText('Files: /files · Variables: /secrets · Settings: /settings'));
    for (const file of (menu.files || []).slice(0, 3)) widgets.push(chatText(`📄 /sendfile ${file.relative}`));
  } else if (menu?.conversationId) {
    const base = { conversationId: menu.conversationId, sessionKey: menu.sessionKey, authorId: menu.authorId };
    const labels = { files: '📂 Files', secrets: '🔑 Variables', settings: '⚙️ Settings' };
    const action = capabilities?.modals === true ? chatDialogAction : chatAction;
    const button = kind => action(labels[kind], `menu.${kind}`, '', menuActionData({ kind, ...base }));
    widgets.push(chatButtons(['files', 'secrets', 'settings'].map(button)));
    for (const file of (menu.files || []).slice(0, 3)) widgets.push(chatButtons([action(`📄 ${file.name}`, 'menu.file', '', menuActionData({ kind: 'file', ...base, relative: file.relative }))]));
  }
  return chatCard('ChannelGate', widgets);
}
