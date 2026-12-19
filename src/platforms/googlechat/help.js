import { getEmailAccountsEnabled } from '../../config/settings.js';
// Compact native Cards v2 help and its complete text fallback share the same content.
// Sections expand in the Chat client and do not submit an action or start an engine.
const TITLE = 'How to use me';
const INTRO = 'Ask a question, share a file, or give me a task.';
const QUICK_START = [
  '**Personal chat** — Just send your request.',
  '**Space or group** — Select my name from the mention picker, then type your request: `@agent your request`.',
  '**Thread replies** — Stay in the same thread and mention me. In a personal chat, new messages continue your main session; replies in a thread use that thread.',
];
const SHORTCUTS = [
  '`/model` — Choose the harness, model and effort.',
  '`/settings` — Open private controls for this conversation.',
  '`/files` — Browse this workspace from the current conversation.',
  '`/stop` — Stop this session’s active and queued work. Send `stop active` to keep queued requests.',
];
const COMMAND_HINT = 'In spaces and groups, mention me before a typed command: `@agent /help`. Registered slash commands selected from the Chat menu address me directly.';
const ALL_TOPICS = [
  { title: 'All commands', rows: [
    '`/help`, `/menu` — Show this guide, or this session’s reply menu.',
    '`/settings` — Open Agent, Access, MCP, Variables, Skills, Schedules, Diagnostics and You.',
    '`/settings <option> <value>` — Change mode, Auto, Lean, network, access, VPN or the harness/license/model/effort by typing it. `/settings help` lists the options.',
    '`/secrets` — Open Variables. Enter credential values only in the settings window only you can see, or the protected browser page; stored values are never shown or prefilled.',
    '`/files [folder]` — Browse, download, edit eligible text, or upload files with write access. Over the HTTP endpoint connection it opens in a window only you can see.',
    '`/sendfile <path>` — Open a workspace file for download.',
    '`/home` — See the conversations you can talk in, your open conversations and a sign-in link to Activity, in a message only you can see.',
    '`/pending` — List the threads waiting on your decision, with links: the follow-up digest on demand, in a message only you can see.',
    '`/dashboard` — Get your own sign-in link to the Activity dashboard, in a message only you can see.',
    '`/call` — Get a private link that opens a voice call with the agent about this conversation (when voice calls are enabled).',
    '`/automation [id]` — Get a private link to an automation’s settings: in the thread of its post, or with the id the post lists.',
    '`/my` — See your own settings (reminders, summaries, reply mentions, voice clips, voice preferences); `/my reminders off` changes one, in a message only you can see.',
    '`/status` — See the harness, model, effort and active/queued requests.',
    '`/jobs` — List running background jobs.',
    '`/model` — Over the HTTP endpoint connection, a window only you can see: pick a model, then its effort, then whether it applies to this thread or the whole conversation. Otherwise it opens the harness, model and effort settings card.',
    '`/model [channel] [harness] [model|default]` — Change the runtime directly, subject to policy: this session’s, or with `channel` first the conversation’s default.',
    '`/license [channel] [any|name[, name…]|default]` — Where a harness has several licenses: show them, or choose the one this session (with `channel` first: the conversation) runs on and the ones to move to when it fails.',
    '`/harnesses [all|entry[, entry…]]` — Show which harnesses and licenses this conversation may run on. An organization admin sets the list (Enterprise); it must keep the license the conversation runs on.',
    '`/mode [read|worker|admin]`, `/auto [on|off]`, `/lean channel [on|off]`, `/network [on|off]` — Show the conversation’s mode and options, or change them: an organization admin changes a space’s, the owner of a direct message their own mode and Auto; Lean and network are an organization admin’s everywhere.',
    '`/workdir [path|none]`, `/folders [add <path> [ro|rw]|remove <path>|none]`, `/drive [link|off]` — Show the conversation’s work folder, additional folders and Google Drive folder, or change them: an organization admin changes them.',
    '`/agent-description <text>`, `/agent-examples <one; two; three>`, `/agent-hidden [on|off]` — Show or change how this space’s agent is described in the agent directory: whoever manages the space changes it.',
    '`/vpn [on|off]` — Where an administrator prepared a VPN for this space: show it, or turn it on or off. Whoever manages the space (in a direct message, its owner; in an older one, an organization admin) changes it; turning it on needs Network on.',
    '`/effort [channel] [level|default]` — Show or change reasoning effort: this session’s, or with `channel` first the conversation’s default.',
    '`/tasks` — See this session’s running and queued requests and its loop.',
    '`/goal <task>` · `/persistent [on|off|status]` · `/btw <question>` · `/plan <task>` · `/learn`',
    '`/doctor [instructions|prompt-audit|fix|context|skills]` · `/context all` · `/memory` · `/usage` · `/mcp` · `/skills` · `/rewind [N]`',
    '`/context` — See how much of the context window the last turn used.',
    '`/compact` — Compact this session on Claude Code; on Codex use `/clear`.',
    '`/loop [stop]` — Show or stop this session’s loop.',
    '`/stop` or `/cancel` — Stop this session’s active and queued work and its loop. Send `stop active` to keep queued requests.',
    '`/clear` — Stop and clear this session. Your next request starts fresh.',
    '`/resume [command or id]` — This session’s terminal command, or continue a local session from this folder.',
    '`/clean [off] [message]` — Run this session bare: no connections, skills or gateway context.',
    '`/delete` — Admins: remove my messages in this session (other people’s stay) and reset it.',
    '`/fork <new message>` — In a threaded space, start a new thread from a copy of this thread’s session and send it that message. It waits for this thread’s current work first. Ask me to “split these topics into forks” to get one approval card for several at once.',
    '`/fork :shortcut [:effort] <new message>` — Fork onto the runtime an admin model shortcut names. Another license or harness starts fresh from this thread’s recent messages, which needs the Workspace administrator’s approval of the app’s message-history scope; without it the fork is refused and says why.',
    'Anyone who may talk here can stop a session’s work, whoever asked for it. New requests for the same session queue while I work, with Steer and Cancel buttons.',
    'In a threaded space, send `/stop`, `/status`, `/tasks`, `/loop`, `/clear` or `/delete` in the request’s thread. In a group chat or a space without threads, quote my reply (or your request) when you send it.',
  ] },
  { title: 'Files & voice notes', rows: [
    'Attach a file or image and tell me what to do with it. Downloadable Chat uploads are saved into this conversation’s workspace.',
    'Files shared through the Drive picker may not be downloadable by the app. If a file cannot be read, upload it directly or provide an accessible copy.',
    'Use `/files [folder]` to browse folders and open files. Browser downloads, editing and uploads require the gateway Public URL. Editing and uploading also require write access.',
    '`/sendfile <path>` opens a protected browser download. It does not upload a copy of the file to Chat.',
    'Attach a downloadable voice note. Mention me in spaces/groups; personal chats need no mention. Any typed text stays as instructions.',
    'Voice notes need local Whisper enabled and installed. Raw audio is never sent to Claude or Codex. If transcription is unavailable, send text or ask an administrator to check Whisper.',
  ] },
  { title: 'Settings, connections & access', rows: [
    '`/settings` opens private controls in this conversation. **Agent** manages conversation defaults, session overrides, and Read-only, Worker or Admin mode; **Access** sets who may use and manage the conversation.',
    '**Auto** approves tool requests. **Lean** omits optional skills and connectors. **Allow network** is a separate switch. Changes follow your current permissions.',
    'Use `/model` to choose the harness: Claude Code or Codex. Where a harness has several licenses — ones an admin added, or a dedicated Codex login set in the admin UI → Channel Runtime — the same picker and `/license` choose which to run on; when a license cannot answer, the turn moves to the next one you selected. **Diagnostics** shows the terminal commands that resume this session.',
    '**Variables**: where the app uses the HTTP endpoint connection, `/secrets` and the reply menu open a settings window (a dialog only you can see) that takes new values; otherwise a protected browser page does. Google Chat cannot mask text input, so never paste tokens or passwords into a message or a card posted in the conversation.',
    'Conversation values override personal values, then organization values. Organization changes are admin-only; hidden secrets may need admin approval for a new server.',
    'Open **MCPs** to manage conversation connections. Use the protected browser page for personal Composio tokens. SDK mode manages its own identities; saved Personal-mode tokens remain inactive there.',
    'Admins can add an HTTPS MCP URL and Bearer token in the admin UI → conversation Connections → Custom MCP servers, or Users → Personal MCP servers. OAuth connections use Composio. Say whose account to use.',
    'Connect a mailbox from **MCPs** → **Email accounts** on the protected browser page: one form takes the IMAP and SMTP settings, for this conversation or for yourself. Both logins are tested before saving; passwords are never shown again.',
    'Use approval controls here to Approve, Deny or Request changes. Your current authority is checked.',
    'When the host supports SSH, register your `.pub` key, then ask `enable SSH access for me` and `show my SSH connection instructions`. A manager or admin gets their own access at once; a request from anyone else waits until a manager approves it. A manager must grant access for another person. Containers with the operator home mounted cannot be opened through SSH.',
  ] },
  { title: 'Skills & memory', rows: [
    '`list skills` — Browse the catalog.',
    '`add the <skill> skill for me` — Enable it for your own runs.',
    '`use the <skill name> skill` — Use a skill for this task.',
    'Managers can say `add the <skill> skill to this channel` or `apply the Development skills template`. You can also use `/settings` → Skills.',
    'Ask me to create or update a skill. New skills belong to this conversation (personal in a personal chat) unless you request another scope. Organization changes follow admin governance.',
    '`remember that …` — Save a durable fact for this conversation. `always …` — Add a standing behavior rule. Never put secrets in memory.',
    '`gateway-usage` is automatic and covers Google Chat tools, formatting, reminders, files, video and administration. `channel-memory` is automatic when conversation memory is enabled. Neither needs installing.',
  ] },
  { title: 'Reminders & background work', rows: [
    '`remind me in 2 hours to call the client` — Send a reminder.',
    '`every Monday at 09:00 summarize new messages` — Schedule work.',
    'Reminders send a nudge; scheduled tasks wake the agent to do work.',
    'Ask `list schedules` or `delete schedule <id>`. In **Schedules**, see next runs, pause or resume recurring schedules, cancel reminders, or stop loops.',
    'To repeat a task in this session, ask Claude Code to loop, e.g. `keep checking the deploy every 5 minutes until it finishes` or `/loop 5m <task>`. Each loop has a tick budget; `/loop` shows it and `/loop stop` ends it.',
    'Ask me to `run it in the background`. When this conversation’s mode permits it, the job keeps running after the turn and reports back here when finished.',
    'A started job shows a **Check status** button; its elapsed time and recent output are shown only to you. `/jobs` lists the running ones.',
  ] },
  { title: 'Reply controls', rows: [
    'The reply menu opens **Files**, **Variables** and **Settings** for this conversation.',
    'If this app uses Google Chat\'s Pub/Sub connection, Google delivers no button clicks: type the commands instead (`/files`, `/secrets`, `/settings <option> <value>`, `/stop`), and approvals arrive as private links.',
    'Use `/stop` or `/cancel` to stop work.',
    'Where reaction events are enabled: react with the configured start emoji (🤖 by default) to ask me to act on a message, 🛑 on a request or my working message to stop that session’s work (its author or an admin), and ✅ to acknowledge a tracked reminder.',
  ] },
];

export function googleChatHelpText() { return [
  `**${TITLE}**`, INTRO, '**Get started**', ...QUICK_START,
  '**Useful commands**', ...SHORTCUTS, COMMAND_HINT,
  ...topics().flatMap(topic => [`**${topic.title}**`, ...topic.rows]),
].join('\n\n'); }
// The full text with every optional row, for tests and docs; runtime replies call googleChatHelpText().
export const GOOGLE_CHAT_HELP_TEXT = [
  `**${TITLE}**`, INTRO, '**Get started**', ...QUICK_START,
  '**Useful commands**', ...SHORTCUTS, COMMAND_HINT,
  ...ALL_TOPICS.flatMap(topic => [`**${topic.title}**`, ...topic.rows]),
].join('\n\n');

// Card rendering. Each row keeps the exact fallback wording; the card adds Material icons,
// emoji section headers and a command/description split so the guide scans like a menu.
// The email accounts row is shown only while the admin switch is on (Settings → Email accounts).
function topics() {
  if (getEmailAccountsEnabled()) return ALL_TOPICS;
  return ALL_TOPICS.map(topic => ({ ...topic, rows: topic.rows.filter(text => !text.startsWith('Connect a mailbox')) }));
}

const ICONS = {
  '/help': 'help', '/settings': 'settings', '/secrets': 'key', '/files': 'folder_open', '/sendfile': 'download',
  '/status': 'monitoring', '/jobs': 'pending_actions', '/fork': 'call_split', '/model': 'tune', '/license': 'badge', '/harnesses': 'verified_user', '/mode': 'shield', '/auto': 'bolt', '/lean': 'compress', '/network': 'public', '/workdir': 'folder_special', '/agent-description': 'travel_explore', '/effort': 'speed', '/stop': 'stop_circle', '/clear': 'restart_alt',
  '/tasks': 'checklist', '/context': 'data_usage', '/compact': 'compress', '/loop': 'repeat',
};
const QUICK_ICONS = ['person', 'groups', 'forum'];
const HEADERS = {
  'Get started': '🚀  Get started', 'Useful commands': '⚡  Useful commands', 'All commands': '⌨️  All commands',
  'Files & voice notes': '📎  Files & voice notes', 'Settings, connections & access': '⚙️  Settings, connections & access',
  'Skills & memory': '🧠  Skills & memory', 'Reminders & background work': '⏰  Reminders & background work',
  'Reply controls': '💬  Reply controls',
};
const inline = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<b>$1</b>');
const icon = name => ({ materialIcon: { name } });
function decorated(text, iconName, extra = {}) {
  return { decoratedText: { ...(iconName ? { startIcon: icon(iconName) } : {}), text, wrapText: true, ...extra } };
}
// "`/stop` or `/cancel` — Stop …" → bold commands over their description, with the command's icon.
function row(text, fallbackIcon = '') {
  const command = /^((?:`[^`]+`(?: or )?)+) — (.+)$/s.exec(text);
  if (command) {
    const names = [...command[1].matchAll(/`([^`]+)`/g)].map(match => match[1]);
    // Typed example phrases ("`list skills`") read as things to say, not commands.
    const iconName = ICONS[names[0].split(' ')[0]] || fallbackIcon || (names[0].startsWith('/') ? 'chevron_right' : 'chat_bubble');
    return decorated(`${names.map(name => `<b>${inline(name)}</b>`).join('  ·  ')}<br>${inline(command[2])}`, iconName);
  }
  const labelled = /^\*\*([^*]+)\*\* — (.+)$/s.exec(text);
  if (labelled) return decorated(`<b>${inline(labelled[1])}</b><br>${inline(labelled[2])}`, fallbackIcon || 'chevron_right');
  return { textParagraph: { text: inline(text) } };
}
const section = (title, widgets, collapsible = false) => ({ header: HEADERS[title] || title, widgets,
  ...(collapsible ? { collapsible: true, uncollapsibleWidgetsCount: 0 } : {}) });

export function createGoogleChatHelpCard() {
  return { header: { title: TITLE, subtitle: INTRO }, sections: [
    section('Get started', QUICK_START.map((text, index) => row(text, QUICK_ICONS[index]))),
    section('Useful commands', [...SHORTCUTS.map(text => row(text)),
      decorated(inline(COMMAND_HINT), 'info')]),
    ...topics().map(topic => section(topic.title, topic.rows.map(text => row(text)), true)),
  ] };
}
