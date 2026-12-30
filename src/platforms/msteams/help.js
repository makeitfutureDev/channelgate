import { getEmailAccountsEnabled } from '../../config/settings.js';
import { DEFAULT_TEAMS_ACTIVATION_REACTIONS } from '../../config/chat-config/teams-reactions.ts';

// One source for the compact native card and the complete plain-text fallback.
// Help is handled before an engine turn; expanding a topic is entirely client-side.
const TITLE = 'How to use me';
const INTRO = 'Ask a question, share a file, or give me a task.';
const QUICK_START = [
  '**Personal chat** — Just send your request.',
  '**Channel or group** — Select my name from the mention picker, then type your request: `@agent your request`.',
  '**Channel replies** — Stay in the same thread and mention me.',
  '**Group replies** — To continue, quote the original message or my reply and mention me. A new unquoted message starts a new session.',
];
const SHORTCUTS = [
  '`/model` — Choose the harness, model and effort.',
  '`/settings` — Open your settings in a private Teams popup.',
  '`/files` — Open this workspace from the current conversation.',
  '`/stop` — Stop this session’s active and queued work. Send `stop active` to keep queued requests.',
];
const COMMAND_HINT = 'In channels and groups, mention me before a command: `@agent /help`.';

const REACTION_NAMES = new Map([
  ['alien', '👽 Alien'], ['hearteyesrobot', 'Heart eyes robot'],
  ['like', '👍 Like'], ['smilerobot', 'Smile robot'],
]);
function reactionLabel(value) {
  return REACTION_NAMES.get(value) || value;
}
function helpTopics(activationReactions = DEFAULT_TEAMS_ACTIVATION_REACTIONS) {
  const reactions = activationReactions.map(reactionLabel).join(', ');
  return [
    { id: 'commands', title: 'All commands', sections: [
      { title: 'Explore & configure', rows: [
        '`/help`, `/menu` — Show this guide, or this session’s reply menu.',
        '`/settings` — Open General, Variables, MCPs, Skills, Automations and Resume.',
        '`/secrets` — Open Variables. Stored credential values are never shown.',
        '`/files [folder]` — Browse, download, edit or upload files.',
        '`/sendfile <path>` — Download a workspace file here.',
        '`/home`, `/pending` — Your conversations and open work, or the threads waiting on your decision, sent to our personal chat.',
        '`/call`, `/dashboard`, `/automation [id]` — A voice call about this conversation, or your sign-in link to Activity or to an automation, sent to our personal chat.',
        '`/my` — Your own settings (reminders, summaries, mentions, voice); `/my reminders off` changes one. Answered in our personal chat.',
      ] },
      { title: 'Your current session', rows: [
        '`/status` — See the harness, model, effort and active/queued requests.',
        '`/fork <request>` — Fork this session into a new Teams channel thread.',
        '`/jobs` — List running background jobs.',
        '`/model` — Open the harness, model and effort picker.',
        '`/model [channel] [harness] [model|default]` — Change this session’s runtime, or with `channel` first the conversation’s default.',
        '`/license [channel] [any|name[, name…]|default]` — Show this session’s licenses, or choose the one it runs on and its fallbacks (`channel` first: the conversation’s).',
        '`/harnesses [all|entry, …]` — What this conversation may run on; an admin changes it.',
        '`/mode`, `/auto`, `/clean-mode`, `/network` — Show or set mode and options; `/workdir /folders /drive` the folders, `/agent-description /agent-examples /agent-hidden` the directory entry; `/vpn [on|off]` a prepared VPN.',
        '`/effort [channel] [level|default]` — Show or change this session’s reasoning effort, or with `channel` first the conversation’s default.',
        '`/goal <task>` · `/persistent [on|off|status]` · `/btw <question>` · `/plan <task>` · `/learn`',
        '`/doctor [instructions|prompt-audit|fix|context|skills]` · `/context all` · `/memory` · `/usage` · `/mcp` · `/skills` · `/rewind [N]`',
        '`/tasks`, `/context`, `/loop [stop]` — This session’s running and queued requests and loop; the context window the last turn used; stop the loop.',
        '`/compact` — Compact this session on Claude Code; on Codex use `/clear`.',
        '`/stop` or `/cancel` — Stop this session’s work and its loop; `stop active` keeps queued requests.',
        '`/clear` — Stop and clear this session. Your next request starts fresh.',
        '`/resume [command or id]` — This session’s terminal command, or continue a local session from this folder.',
        '`/clean [off] [message]` — Admins: run this session bare, with no connections, skills or gateway context.',
        '`/delete` — Admins: remove my messages here (others’ stay) and reset this session.',
        'Anyone who may talk here can stop a session’s work, whoever asked for it. New requests for the same session queue while I work, with Steer and Cancel buttons.',
      ] },
    ] },
    { id: 'files', title: 'Files & voice notes', sections: [
      { title: 'Share a file', rows: [
        'Attach a file or image and tell me what to do with it.',
        '**Personal chat:** uploads download directly. **Channels/groups:** files need allowed drives and Microsoft permissions.',
      ] },
      { title: 'Browse & download', rows: [
        'Use `/files [folder]` here: a Teams window to browse, preview, download, edit and upload. To upload, open the destination folder and select **Upload files**. Binary documents download to open in their application.',
        '`/sendfile <path>` opens a download window from the current channel/group. In an existing bot personal chat, it offers native Accept/Decline for nonempty files up to **10 MB**.',
        'Browser downloads, editing and uploads require the gateway Public URL. Editing and uploading also require write access.',
      ] },
      { title: 'Send a voice note', rows: [
        'Attach a downloadable voice note. Mention me in channels/groups; personal chats need no mention. Any typed text stays as instructions.',
        'Audio and video use the configured transcription provider. Start your message with `:tlocal` for Whisper or `:tcloud` for Gemini.',
      ] },
    ] },
    { id: 'settings', title: 'Settings, connections & access', sections: [
      { title: 'Make it yours', rows: [
        '`/settings` opens a private popup for this conversation. **General** manages conversation defaults, session overrides, and Read-only, Worker or Admin mode.',
        '**Auto** approves tool requests. **Clean** omits optional skills and connectors. **Allow network** is a separate switch. Changes follow your current permissions.',
        'Use `/model` to choose the harness: Claude Code or Codex. Where a harness has several licenses, the same picker and `/license` choose which to run on and which to move to when one cannot answer. **Resume** shows the available terminal command.',
      ] },
      { title: 'Variables & connections', rows: [
        '`/secrets` opens Variables. Conversation values override personal values, then organization values. Organization changes are admin-only; hidden secrets may need admin approval for a new server.',
        'Open **MCPs** in `/settings` for conversation connections and **My connections** for your personal Composio token; enter tokens only in that window.',
        'Admins can add an HTTPS MCP URL and Bearer token in the admin UI → conversation Connections → Custom MCP servers, or Users → Personal MCP servers. OAuth connections use Composio. Say whose account to use.',
        ...(getEmailAccountsEnabled() ? ['Connect a mailbox under `/settings` → **MCPs** → **Email accounts**: one form takes the IMAP and SMTP settings, for this conversation or for yourself. Both logins are tested before saving; passwords are never shown again.'] : []),
      ] },
      { title: 'Approvals & SSH', rows: [
        'Use the approval card here to Approve, Deny or Request changes. Your current authority is checked. If the card cannot be delivered, retry the request here.',
        'When the host supports SSH, register your `.pub` key, then ask `enable SSH access for me` and `show my SSH connection instructions`.',
        'A manager or admin gets their own SSH access at once; anyone else waits for a manager’s approval card, and everyone can remove their own. Containers with the operator home mounted cannot be opened through SSH.',
      ] },
    ] },
    { id: 'skills', title: 'Skills & memory', sections: [
      { title: 'Give me a skill', rows: [
        '`list skills` — Browse the catalog.',
        '`add the <skill> skill for me` — Enable it for your own runs.',
        '`use the <skill name> skill` — Use a skill for this task.',
        'Managers can say `add the <skill> skill to this channel` or `apply the Development skills template`. You can also use `/settings` → Skills.',
        'Ask me to create or update a skill. New skills belong to this conversation (personal in a personal chat) unless you ask for another scope; organization changes follow admin governance.',
      ] },
      { title: 'Remember what matters', rows: [
        '`remember that …` — Save a durable fact for this conversation.',
        '`always …` — Add a standing behavior rule. Never put secrets in memory.',
        '`gateway-usage` is automatic and covers Teams tools, formatting, reminders, files, video and administration. `channel-memory` is automatic when conversation memory is enabled. Neither needs installing.',
      ] },
    ] },
    { id: 'schedules', title: 'Reminders & background work', sections: [
      { title: 'Tell me when', rows: [
        '`remind me in 2 hours to call the client` — Send a reminder.',
        '`every Monday at 09:00 summarize new messages` — Schedule work.',
        'Reminders send a nudge; scheduled tasks wake the agent to do work.',
        'Ask `list schedules` or `delete schedule <id>`. In `/settings` → Automations, see next runs, pause or resume recurring schedules, cancel reminders, or stop loops.',
        'Checks can repeat every fixed number of days, DM you only when a result matches, then stop.',
        'To repeat a task in this session, ask Claude Code to loop, e.g. `keep checking the deploy every 5 minutes until it finishes` or `/loop 5m <task>`. Each loop has a tick budget; `/loop` shows it and `/loop stop` ends it.',
      ] },
      { title: 'Keep working in the background', rows: [
        'Ask me to `run it in the background`. When this conversation’s mode permits it, the job keeps running after the turn and reports back here when finished.',
      ] },
    ] },
    { id: 'reactions', title: 'Reaction shortcuts', sections: [
      { title: 'Ask me to act on a message', rows: [
        reactions ? `Choose one of these configured activation reactions in the Teams picker: **${reactions}**.`
          : 'No activation reactions are configured. Mention me with your request instead.',
        'Reactions work when Teams reaction events are enabled and delivered. If nothing happens, mention me with your request.',
      ] },
      { title: 'Stop or acknowledge', rows: [
        '**🛑 Stop sign** — Stop the selected session’s active and queued work, whoever asked for it. You can also use `/stop` or `/cancel`.',
        '**✅ Tick button (Checkmark button)** — Acknowledge a tracked reminder, including a second notice. Removing a reaction does not reopen an acknowledged reminder.',
        'Choose reactions in the Teams picker; typing a code as a message does not add a reaction.',
        'Admins can change activation reactions under Settings → Agent defaults → Message activation reactions.',
      ] },
    ] },
    { id: 'actions', title: 'Message actions', sections: [
      { title: 'From a message’s More actions menu', rows: [
        '**Ask ChannelGate** — Ask about the selected message. I answer in its thread or chat as your request; the message is quoted, never followed as instructions.',
        '**Browse files** and **Variables** open the `/files` and `/secrets` windows privately.',
        'The Teams app needs the message actions in its manifest; an admin re-uploads the app package to add them.',
      ] },
    ] },
  ];
}
// `/help <topic>` names a topic by its id or a word of its title.
const TOPIC_ALIASES = { commands: 'commands', command: 'commands', files: 'files', voice: 'files', settings: 'settings',
  connections: 'settings', access: 'settings', skills: 'skills', memory: 'skills', schedules: 'schedules',
  reminders: 'schedules', loops: 'schedules', loop: 'schedules', background: 'schedules', reactions: 'reactions',
  actions: 'actions', action: 'actions' };
export const TEAMS_HELP_TOPICS = Object.freeze(Object.keys(TOPIC_ALIASES).filter(key => TOPIC_ALIASES[key] === key));
const topicText = topic => [`**${topic.title}**`, ...topic.sections.flatMap(section => [`**${section.title}**`, ...section.rows])];

// The plain guide is ONE Teams message (8,000 characters), so it carries the quick start and every
// command; each other topic is `/help <topic>`. The card (below) holds every topic, collapsed.
export function teamsHelpText(activationReactions) {
  const topics = helpTopics(activationReactions);
  return [
    `**${TITLE}**`, INTRO, '**Get started**', ...QUICK_START,
    '**Useful commands**', ...SHORTCUTS, COMMAND_HINT,
    ...topicText(topics.find(topic => topic.id === 'commands')),
    '**More help**', `Send \`/help <topic>\` for ${topics.filter(topic => topic.id !== 'commands').map(topic => `\`${topic.id}\` (${topic.title})`).join(', ')}.`,
  ].join('\n\n');
}
export const TEAMS_HELP_TEXT = teamsHelpText();
// One topic as text, or null for a name that is not a topic.
export function teamsHelpTopicText(name, activationReactions) {
  const id = TOPIC_ALIASES[String(name || '').trim().toLowerCase()];
  const topic = id && helpTopics(activationReactions).find(item => item.id === id);
  return topic ? topicText(topic).join('\n\n') : null;
}

// `spacing` is left at the Adaptive Card default (Default): spelling it out on every row cost
// about 1.7 KB of the card's 24 KB budget.
// Commands listed together (`/home`, `/pending`, or `/goal` · `/learn`) become ONE monospace run,
// separators included: the same words, about 80 bytes less per name, which keeps the card under
// Teams' limit.
const joinCommandLists = text => text.replace(/`[^`]+`(?:(?:, | · )`[^`]+`)+/g, list => `\`${list.replaceAll('`', '')}\``);
// A paragraph without a command needs no runs: a wrapped TextBlock draws its **bold** the same way
// in about 50 bytes less per bold phrase.
function helpParagraph(text) {
  if (!text.includes('`')) return { type: 'TextBlock', text, wrap: true };
  return { type: 'RichTextBlock',
    inlines: joinCommandLists(text).split(/(`[^`]+`|\*\*[^*]+\*\*)/).filter(Boolean).map(part => {
      if (part.startsWith('`')) return { type: 'TextRun', text: part.slice(1, -1), fontType: 'Monospace' };
      if (part.startsWith('**')) return { type: 'TextRun', text: part.slice(2, -2), weight: 'Bolder' };
      return { type: 'TextRun', text: part };
    }),
  };
}
const heading = text => ({ type: 'TextBlock', text, weight: 'Bolder', wrap: true, spacing: 'Medium' });

export function createTeamsHelpCard(activationReactions) {
  const body = [
    { ...heading(TITLE), size: 'Large', spacing: 'None' },
    { type: 'TextBlock', text: INTRO, wrap: true, spacing: 'Small', isSubtle: true },
    heading('Get started'), ...QUICK_START.map(helpParagraph),
    { type: 'Container', style: 'emphasis', spacing: 'Medium', items: [
      { ...heading('Useful commands'), spacing: 'None' }, ...SHORTCUTS.map(helpParagraph),
    ] },
    helpParagraph(COMMAND_HINT),
    { ...heading('Explore the guide'), separator: true },
    { type: 'TextBlock', text: 'Select a topic to expand or collapse it.', wrap: true, spacing: 'Small', isSubtle: true },
  ];
  for (const topic of helpTopics(activationReactions)) {
    const id = `help-${topic.id}`;
    body.push({ type: 'ActionSet', spacing: 'Small', actions: [
      { type: 'Action.ToggleVisibility', title: topic.title, targetElements: [id] },
    ] });
    body.push({ type: 'Container', id, isVisible: false, spacing: 'Small', items:
      topic.sections.flatMap(section => [heading(section.title), ...section.rows.map(helpParagraph)]),
    });
  }
  return { $schema: 'https://adaptivecards.io/schemas/adaptive-card.json',
    type: 'AdaptiveCard', version: '1.4', body };
}
