// The answers the admin Skills page reads (src/web/routes/skills.js), as far as the page uses them.
// Every secret is a has* flag: a source token, the publishing token and the webhook secret are
// never part of an answer, and an MCP access token's value only of the one POST that creates it.

// A plugin package's metadata (never its manifest).
export interface PluginMeta { kind?: unknown; engines?: unknown; components?: Readonly<Record<string, unknown>> }

export interface CatalogSkill {
  slug: string;
  name?: string;
  description?: string;
  version?: string;
  sourceId?: number | string | null;
  ownerKind?: string;
  visibility?: string;
  deleted?: boolean;
  enabled?: boolean;
  unavailable?: boolean;
  currentRevisionId?: number | null;
  pinnedRevisionId?: number | null;
  plugin?: PluginMeta | null;
  owner?: string;
  category?: string;
  tags?: string[];
  requires?: string[];
  model?: string;
  createdBy?: string;
  discoverable?: boolean;
  mandatory?: boolean;
  excluded?: boolean;
  channelScope?: string;
  pinReason?: string;
  stagedCount?: number;
  missingSkillMd?: boolean;
  diagnosticOnly?: boolean;
  assigned?: boolean;
  usage30d?: { total?: number };
}

export interface CatalogAnswer {
  skills: CatalogSkill[];
  categories: { category: string }[];
  sources: { id: number | string; label?: string; url?: string }[];
}

export interface SkillSource {
  id: number;
  kind: string;
  url: string;
  label?: string;
  mode?: string;
  enabled?: boolean;
  hasSecret?: boolean;
  pinnedRef?: string;
  lastSyncAt?: string;
  lastSyncError?: string;
  lastSyncStats?: { conflicts?: unknown[] };
}

export interface SkillTemplate {
  slug: string;
  name: string;
  description?: string;
  builtin?: boolean;
  skills?: string[];
  categories?: string[];
  resolved: string[];
}

export interface StagedRevision {
  plugin?: PluginMeta | null;
  meta?: { plugin?: PluginMeta | null } | null;
  id: number;
  slug: string;
  skillName?: string;
  revisionNo: number;
  version?: string;
  fileCount: number;
  ownerKind?: string;
  sourceId?: number;
  sourceRef: string;
  createdAt?: string;
}

export interface Proposal {
  id: number;
  slug: string;
  kind: string;
  target?: string;
  note?: string;
  files: { path: string; content?: string; encoding?: string }[];
  proposedBy?: string;
  channelSlug?: string;
  createdAt?: string;
}

export interface AccessToken {
  id: number;
  name: string;
  prefix: string;
  kind?: string;
  ownerId?: string;
  scopes?: string[];
  revoked?: boolean;
  createdAt?: string;
  lastUsedAt?: string;
}

export interface Overview {
  stats: Record<string, number | undefined>;
  features: { skillTemplates?: boolean; mandatoryOrgSkills?: boolean };
  sources: SkillSource[];
  templates: SkillTemplate[];
  staged: StagedRevision[];
  proposals: Proposal[];
  settings: {
    syncIntervalMinutes?: number;
    contextWarnTokens?: number;
    hasPublishGithubToken?: boolean;
    hasWebhookSecret?: boolean;
    webhookUrl?: string;
    mcpUrl?: string;
    publish?: { owner?: string; repo?: string; subpath?: string; mode?: string } | null;
    publishSourceId?: number | null;
  };
  tokens: AccessToken[];
  orgSkills: string[];
}

export interface Profile {
  slug: string;
  name?: string;
  isDM?: boolean;
  channelId?: string;
  skillTemplate?: string;
  own?: string[];
  section?: string[];
  skills: string[];
  contextTokens?: number;
  warnings?: number;
  warningMessages?: string[];
}

export interface SkillFile { path: string; size: number; executable?: boolean; content?: string | null; encoding?: string }

export interface SkillRevision { id: number; revisionNo: number; status: string; version?: string; createdAt?: string; sourceRef?: string }

export interface SkillDetail {
  skill: CatalogSkill;
  files: SkillFile[];
  revisions: SkillRevision[];
  effectiveRevisionId?: number | null;
  usage?: { total: number; lastTs?: string } | null;
}

export interface UsageReport {
  channelSlug?: string;
  used: { slug: string; name: string; total: number; users: number; channels: number; lastTs?: string; inCatalog?: boolean }[];
  channels: { channelSlug: string; total: number; skills: number; lastTs?: string }[];
  neverUsed: { slug: string; via?: string; requiredBy?: string[] }[];
  notes?: string[];
  contextTokens?: number | null;
}
