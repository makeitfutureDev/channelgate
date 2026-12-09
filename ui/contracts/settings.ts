// A person's own settings as Activity → Settings reads them (type-only). GET /activity/<id>/api/
// settings answers UserSettings (src/gateway/user-settings.js userSettingsSnapshot), and a change,
// POST of one SettingsChange to the same path, answers SettingsChangeAnswer. Settings → API tokens
// has its own routes (src/web/activity.js, src/gateway/api-tokens-view.js): the conversations,
// one conversation's tokens, minting one and revoking one.
//
// Nothing here is a secret value: variables, MCP tokens and the Composio token are listed by
// last4 only; a minted API token is in exactly one answer (MintedApiToken) and nowhere else. Every
// field a page reads is checked again in ui/activity/pages/settings.ts, so an older or partial
// answer renders rather than breaks.

export type SettingsRole = "admin" | "member" | "unapproved";

export interface SettingsAccount { id: string; name: string; role: SettingsRole }

export interface DigestSchedule { available: boolean; hours: number[]; timeZone: string }

export interface GeneralSettings {
  nudges: boolean;
  followupDigests: boolean;
  followupDigestSchedule: DigestSchedule;
  replyMentions: boolean;
  voiceAutoStart: boolean;
  // The server's own sentence about where starting on voice clips works (every chat system of the
  // gateway); the page says it from the person's own chat systems instead.
  voiceAutoStartReach?: string;
}

export interface VoiceProviders { gemini: boolean; chatgpt: boolean; defaultProvider: string }

export interface VoiceSettings {
  language: string;
  style: string;
  patience: string;
  instructions: string;
  provider: string;
  taskSpeed: string;
  voiceCommands?: boolean;
  muteWords?: string;
  unmuteWords?: string;
  styles: string[];
  patience_options: string[];
  task_speeds?: string[];
  providers?: VoiceProviders;
  minutes?: { text?: string } | null;
  limits: { language: number; instructions: number; phrases?: number };
  defaultPhrases?: { mute: string[]; unmute: string[] };
  unmuteListener?: boolean;
}

export interface EmailEndpoint { host: string; port: number | string; user?: string }

export interface EmailAccount {
  name: string;
  address: string;
  displayName: string;
  imap: EmailEndpoint;
  smtp: EmailEndpoint;
  sendEnabled: boolean;
  verifiedAt: string;
}

export interface ConnectionSettings {
  composioMode: "sdk" | "personal";
  composio: { configured?: boolean; last4?: string; label?: string };
  email: EmailAccount[];
}

export type McpAuthType = "bearer" | "composio" | "custom";

export interface McpServer {
  name: string;
  serverName: string;
  url: string;
  authType: McpAuthType | string;
  tokenLast4: string;
  headers: number;
  queryParams: number;
  setAt: string;
}

export interface McpSettings { limit: number; servers: McpServer[] }

export interface UserVariable {
  name: string;
  exposure: "hidden" | "readable" | string;
  hosts: string[];
  last4: string;
  provider?: string;
  /** Who set it (a conversation's variable only): the stored id or label, and the person's name. */
  setBy?: string;
  setByName?: string;
  setAt: number | string;
}

export interface SshKey {
  id: string;
  fingerprint: string;
  type: string;
  label: string;
  createdAt: number | string;
  lastUsedAt: number | string | null;
}

// One of the person's own settings as the settings layer shows it on this page
// (src/gateway/settings/types.ts SettingView): its value, the choices this person may pick here
// (a stored value they could not choose again is listed `locked`) and why it cannot be changed.
// A secret's view says only whether one is set.
export interface PersonalSettingOption { value: string; label: string; note?: string; locked?: true; card?: true }

export interface PersonalSettingView {
  key: string;
  label: string;
  kind?: string;
  value: unknown;
  effective?: unknown;
  options: PersonalSettingOption[] | null;
  /** The values a change here would be accepted for now; null where the layer judges no list. */
  accepts?: unknown[] | null;
  editable: boolean;
  /** Why it cannot be changed, in words; "" when it can. */
  reason: string;
}

export interface UserSettings {
  account: SettingsAccount;
  general: GeneralSettings;
  voice: VoiceSettings;
  connections: ConnectionSettings;
  mcps: McpSettings;
  variables: UserVariable[];
  skills?: { selected?: unknown[] };
  ssh: { max: number; keys: SshKey[] };
  // The settings layer's views; absent in an answer from an older server, where the page draws
  // the closed sets above instead.
  settings?: PersonalSettingView[];
}

// One change: `action` picks it from the server's closed set; the other fields are the action's.
export type SettingsChange = { action: string } & Record<string, unknown>;

export interface SettingsChangeAnswer { notice?: string; settings: UserSettings }

// A refusal of a change: the message is shown beside the form that sent it.
export interface SettingsRefusal { error: string; field?: string }

// Settings → API tokens.
export interface ApiTokenConversation { channelId: string; name: string; personal: boolean; count: number }
export interface ApiTokenConversations { channels: ApiTokenConversation[] }

export interface ApiToken {
  id: string;
  name: string;
  prefix: string;
  last4: string;
  createdBy: string;
  createdByName?: string;
  createdAt: number | string;
  lastUsedAt: number | string | null;
  revoked?: boolean;
  mine: boolean;
}

export interface ApiTokenList { manager: boolean; tokens: ApiToken[]; example: string }

// The one answer that holds a token's value.
export interface MintedApiToken { token: string; record: ApiToken; example: string }

export interface RevokedApiToken { token: ApiToken }
