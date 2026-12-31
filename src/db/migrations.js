// Versioned schema migrations. Each entry is applied in order, exactly once, tracked by SQLite's
// built-in `PRAGMA user_version`. On every startup (on every machine) the runner in ./index.js
// applies whichever migrations are newer than the DB's current version, inside a single
// transaction — so updating a machine's code and restarting brings its schema up to date with no
// manual step. To evolve the schema, APPEND a new { version, up } entry; never edit an existing
// one (already-migrated machines won't re-run it).
//
// Design: config-shaped rows (users, channels, meta, sessions, schedules, acks, followups, jobs)
// store their full record as a JSON blob so every field is preserved verbatim and future fields
// need no migration; the columns pulled out alongside the blob exist only so the hot queries
// (filter by channel, enabled, etc.) are indexable. The two dashboard tables (usage, events) use
// fully typed columns + indexes because they're aggregated by day/week/month/channel/user.
import { repairClaudeCumulativeCost } from "./claude-session-usage.js";

import { ensureMemoryFtsTable } from "./fts.js";

import { threadTurnMigration } from "./thread-turn-migration.ts";
import { turnAnswerMigration } from "./turn-answer-migration.ts";
import { activityBindingMigration } from "./activity-binding-migration.ts";
import { retiredToolCardsMigration } from "./retired-tool-cards-migration.ts";

export const migrations = [
  {
    version: 1,
    up(db) {
      db.exec(`
        -- Users, keyed by Slack user id.
        CREATE TABLE users (
          user_id TEXT PRIMARY KEY,
          data    TEXT NOT NULL
        );

        -- Channel index (id -> { slug, name, type, isDM }).
        CREATE TABLE channels (
          channel_id TEXT PRIMARY KEY,
          slug       TEXT NOT NULL,
          data       TEXT NOT NULL
        );
        CREATE INDEX idx_channels_slug ON channels(slug);

        -- Per-channel meta (the big lockdown/config record), keyed by slug.
        CREATE TABLE channel_meta (
          slug TEXT PRIMARY KEY,
          data TEXT NOT NULL
        );

        -- Thread -> Claude session id, per channel.
        CREATE TABLE sessions (
          slug       TEXT NOT NULL,
          thread_key TEXT NOT NULL,
          session_id TEXT NOT NULL,
          PRIMARY KEY (slug, thread_key)
        );

        -- Schedules / reminders. channel_id + enabled are columns for the hot filters.
        CREATE TABLE schedules (
          id         TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL DEFAULT '',
          enabled    INTEGER NOT NULL DEFAULT 1,
          data       TEXT NOT NULL
        );
        CREATE INDEX idx_schedules_channel ON schedules(channel_id);

        -- Pending reminder acknowledgments.
        CREATE TABLE acks (
          id         TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL DEFAULT '',
          data       TEXT NOT NULL
        );
        CREATE INDEX idx_acks_channel ON acks(channel_id);

        -- Personal follow-up state: observed threads + per-user done markers.
        CREATE TABLE followup_threads (
          thread_key TEXT PRIMARY KEY,
          data       TEXT NOT NULL
        );
        CREATE TABLE followup_done (
          user_id    TEXT NOT NULL,
          thread_key TEXT NOT NULL,
          done_ms    INTEGER NOT NULL,
          PRIMARY KEY (user_id, thread_key)
        );

        -- Durable in-flight background job records (crash recovery).
        CREATE TABLE bg_jobs (
          id   TEXT PRIMARY KEY,
          data TEXT NOT NULL
        );

        -- Usage / spend ledger — one row per run. Typed + indexed for dashboards.
        CREATE TABLE usage (
          id             INTEGER PRIMARY KEY AUTOINCREMENT,
          ts             TEXT NOT NULL,
          channel_id     TEXT NOT NULL DEFAULT '',
          slug           TEXT NOT NULL DEFAULT '',
          author_id      TEXT NOT NULL DEFAULT '',
          engine         TEXT NOT NULL DEFAULT '',
          model          TEXT NOT NULL DEFAULT '',
          task_kind      TEXT NOT NULL DEFAULT '',
          tokens_in      INTEGER NOT NULL DEFAULT 0,
          tokens_out     INTEGER NOT NULL DEFAULT 0,
          cost_usd       REAL,
          cost_estimated INTEGER NOT NULL DEFAULT 0,
          duration_ms    INTEGER
        );
        CREATE INDEX idx_usage_ts ON usage(ts);
        CREATE INDEX idx_usage_channel ON usage(channel_id);
        CREATE INDEX idx_usage_author ON usage(author_id);

        -- Event log — the audit/execution stream. channel/author/slug pulled out for filtering.
        CREATE TABLE events (
          id      INTEGER PRIMARY KEY AUTOINCREMENT,
          ts      TEXT NOT NULL,
          event   TEXT NOT NULL,
          channel TEXT NOT NULL DEFAULT '',
          author  TEXT NOT NULL DEFAULT '',
          slug    TEXT NOT NULL DEFAULT '',
          data    TEXT
        );
        CREATE INDEX idx_events_ts ON events(ts);
        CREATE INDEX idx_events_event ON events(event);
        CREATE INDEX idx_events_channel ON events(channel);
      `);
    },
  },
  {
    version: 2,
    up(db) {
      db.exec(`
        -- Durable in-flight INTERACTIVE run records (restart recovery). A row exists ONLY while a
        -- Slack turn is actually running — written when the run starts, deleted in its finally. So
        -- any row still present at boot was written by the previous (now-dead) daemon and never
        -- reached its finally: that turn was interrupted by the restart and is auto-re-run. Full
        -- record in a JSON blob, same rationale as bg_jobs (no migration for new fields).
        CREATE TABLE active_runs (
          id   TEXT PRIMARY KEY,
          data TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 3,
    up(db) {
      db.exec(`
        -- HTTP run API jobs. A run started via POST /api/runs is tracked here so its status
        -- survives a restart and GET /api/runs/:id keeps working. Unlike active_runs, these are
        -- NOT auto-re-run on boot (an API caller polls/gets a webhook, and re-firing could
        -- double-deliver): a row left as running/queued at boot is reported as "interrupted".
        -- Full record in a JSON blob (same rationale as bg_jobs); status/created_ms pulled out
        -- for the "prune old / list recent" queries.
        CREATE TABLE api_jobs (
          id         TEXT PRIMARY KEY,
          status     TEXT NOT NULL DEFAULT 'queued',
          created_ms INTEGER NOT NULL DEFAULT 0,
          data       TEXT NOT NULL
        );
        CREATE INDEX idx_api_jobs_created ON api_jobs(created_ms);
      `);
    },
  },
  {
    version: 4,
    up(db) {
      db.exec(`
        -- Which engine (claude|codex) minted a thread's session id. A session id is engine-specific
        -- — Claude mints a UUID, Codex mints its own thread_id, and neither can resume the other's —
        -- so when a thread's effective engine flips (channel/global default changed, or a
        -- "claude"/"codex" directive), the runner must start a FRESH session under the new engine
        -- instead of a cross-engine resume that errors. This column records the owning engine so the
        -- mismatch is detectable. Pre-existing rows default to '' (unknown → treated as "matches"),
        -- so no legacy thread is force-reset; the engine is stamped on the next session write.
        ALTER TABLE sessions ADD COLUMN engine TEXT NOT NULL DEFAULT '';
      `);
    },
  },
  {
    version: 5,
    up(db) {
      db.exec(`
        -- One-shot context for user-stopped Slack turns. If request N in a thread is stopped after
        -- request N-1 already created a resumable session, the engine can resume N-1 but may not
        -- know N. Store only the stopped user request and consume it on the next turn.
        CREATE TABLE stopped_turns (
          slug       TEXT NOT NULL,
          thread_key TEXT NOT NULL,
          data       TEXT NOT NULL,
          PRIMARY KEY (slug, thread_key)
        );
      `);
    },
  },
  {
    version: 6,
    up(db) {
      db.exec(`
        -- Composio SDK sessions are remote MCP runtimes scoped to one stable Slack identity,
        -- Slack thread, and connection-management access class. Store only non-secret remote
        -- identifiers/URLs; the organization SDK key remains in settings.json.
        CREATE TABLE composio_sessions (
          session_key TEXT PRIMARY KEY,
          identity_id TEXT NOT NULL,
          scope_kind  TEXT NOT NULL,
          thread_key  TEXT NOT NULL,
          access_kind TEXT NOT NULL,
          session_id  TEXT NOT NULL,
          mcp_url     TEXT NOT NULL,
          created_ms  INTEGER NOT NULL,
          updated_ms  INTEGER NOT NULL
        );
        CREATE INDEX idx_composio_sessions_identity
          ON composio_sessions(identity_id);
      `);
    },
  },
  {
    version: 7,
    up(db) {
      db.exec(`
        -- Scheduled follow-up digest messages map back to the exact source threads visibly listed
        -- in that Slack DM. This makes a reaction on the aggregate digest deterministic even when
        -- the recipient's live pending set changes later.
        CREATE TABLE followup_digest_messages (
          message_key TEXT PRIMARY KEY,
          created_ms  INTEGER NOT NULL,
          data        TEXT NOT NULL
        );
        CREATE INDEX idx_followup_digest_messages_created
          ON followup_digest_messages(created_ms);
      `);
    },
  },
  {
    version: 8,
    up(db) {
      // Old code allocated a slug from a process-local snapshot, so two concurrent first messages
      // could insert the same slug. Repair any legacy duplicates deterministically before making
      // uniqueness a database invariant. Preserve the JSON projection and clone shared meta for a
      // renamed row so it retains the prior channel posture.
      const rows = db.prepare("SELECT channel_id, slug, data FROM channels ORDER BY rowid").all();
      const used = new Set();
      const occupied = new Set(rows.map((row) => row.slug));
      const update = db.prepare("UPDATE channels SET slug = ?, data = ? WHERE channel_id = ?");
      const getMeta = db.prepare("SELECT data FROM channel_meta WHERE slug = ?");
      const putMeta = db.prepare("INSERT OR IGNORE INTO channel_meta(slug, data) VALUES(?, ?)");
      for (const row of rows) {
        let slug = row.slug;
        if (used.has(slug)) {
          const base = `${slug}-${String(row.channel_id).toLowerCase()}`;
          slug = base;
          for (let n = 2; occupied.has(slug) || used.has(slug); n++) slug = `${base}-${n}`;
          let data;
          try { data = JSON.parse(row.data); } catch { data = {}; }
          data.slug = slug;
          update.run(slug, JSON.stringify(data), row.channel_id);
          const meta = getMeta.get(row.slug);
          if (meta) {
            let metaData;
            try { metaData = JSON.parse(meta.data); } catch { metaData = {}; }
            metaData.channelId = row.channel_id;
            if (data.name) metaData.name = data.name;
            putMeta.run(slug, JSON.stringify(metaData));
          }
        }
        used.add(slug);
      }
      db.exec("CREATE UNIQUE INDEX idx_channels_slug_unique ON channels(slug)");
    },
  },
  {
    version: 9,
    up(db) {
      db.exec(`
        -- Durable, single-use approvals for UNSANDBOXED background-shell jobs. Unlike ordinary
        -- permission/plan approvals these requests intentionally survive daemon/engine restarts:
        -- the Slack button resolves the exact serialized action directly through the daemon.
        -- Pending rows have no expiry; terminal rows are retained briefly as an audit/replay guard.
        CREATE TABLE approval_requests (
          id         TEXT PRIMARY KEY,
          action_key TEXT NOT NULL,
          status     TEXT NOT NULL DEFAULT 'pending',
          created_ms INTEGER NOT NULL,
          updated_ms INTEGER NOT NULL,
          data       TEXT NOT NULL
        );
        CREATE INDEX idx_approval_requests_status_updated
          ON approval_requests(status, updated_ms);
        CREATE UNIQUE INDEX idx_approval_requests_pending_action
          ON approval_requests(action_key) WHERE status = 'pending';
      `);
    },
  },
  {
    version: 10,
    up(db) {
      db.exec(`
        -- Preserve the original usage row as the Slack/daemon RUN record. Canonical provider
        -- accounting lives in components so native children add tokens/value without pretending
        -- to be additional Slack runs, and historical raw evidence is never destructively erased.
        ALTER TABLE usage ADD COLUMN runtime_model TEXT NOT NULL DEFAULT '';
        ALTER TABLE usage ADD COLUMN accounting_status TEXT NOT NULL DEFAULT 'legacy-unverified';
        ALTER TABLE usage ADD COLUMN repair_batch_id TEXT NOT NULL DEFAULT '';

        CREATE TABLE usage_components (
          id                         INTEGER PRIMARY KEY AUTOINCREMENT,
          usage_id                   INTEGER NOT NULL,
          source_key                 TEXT NOT NULL UNIQUE,
          source_kind                TEXT NOT NULL DEFAULT 'root',
          provider_session_id        TEXT NOT NULL DEFAULT '',
          parent_provider_session_id TEXT NOT NULL DEFAULT '',
          provider_turn_id           TEXT NOT NULL DEFAULT '',
          started_ts                 TEXT NOT NULL DEFAULT '',
          ended_ts                   TEXT NOT NULL DEFAULT '',
          model                      TEXT NOT NULL DEFAULT '',
          tokens_in                  INTEGER NOT NULL DEFAULT 0,
          tokens_cached              INTEGER NOT NULL DEFAULT 0,
          tokens_cache_write         INTEGER NOT NULL DEFAULT 0,
          tokens_out                 INTEGER NOT NULL DEFAULT 0,
          reasoning_tokens           INTEGER NOT NULL DEFAULT 0,
          cost_usd                   REAL,
          cost_estimated             INTEGER NOT NULL DEFAULT 0,
          pricing_basis              TEXT NOT NULL DEFAULT '',
          provenance                 TEXT NOT NULL DEFAULT '',
          confidence                 TEXT NOT NULL DEFAULT 'verified',
          duration_ms                INTEGER,
          FOREIGN KEY (usage_id) REFERENCES usage(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_usage_components_usage ON usage_components(usage_id);
        CREATE INDEX idx_usage_components_session ON usage_components(provider_session_id);

        CREATE TABLE usage_requests (
          id                 INTEGER PRIMARY KEY AUTOINCREMENT,
          component_id       INTEGER NOT NULL,
          request_index      INTEGER NOT NULL,
          model              TEXT NOT NULL DEFAULT '',
          tokens_in          INTEGER NOT NULL DEFAULT 0,
          tokens_cached      INTEGER NOT NULL DEFAULT 0,
          tokens_cache_write INTEGER NOT NULL DEFAULT 0,
          tokens_out         INTEGER NOT NULL DEFAULT 0,
          reasoning_tokens   INTEGER NOT NULL DEFAULT 0,
          context_window     INTEGER NOT NULL DEFAULT 0,
          long_context       INTEGER NOT NULL DEFAULT 0,
          cost_usd           REAL,
          UNIQUE(component_id, request_index),
          FOREIGN KEY (component_id) REFERENCES usage_components(id) ON DELETE CASCADE
        );

        CREATE TABLE usage_repair_batches (
          id              TEXT PRIMARY KEY,
          created_ts      TEXT NOT NULL,
          cutoff_usage_id INTEGER NOT NULL,
          status          TEXT NOT NULL,
          backup_path     TEXT NOT NULL DEFAULT '',
          data            TEXT NOT NULL DEFAULT '{}'
        );

        UPDATE usage SET accounting_status = CASE
          WHEN engine = 'codex' THEN 'legacy-unverified'
          ELSE 'provider-reported'
        END;
      `);
    },
  },
  {
    version: 11,
    up(db) {
      db.exec(`
        -- Per-thread runtime overrides (engine / model / effort / clean), one keyed row per
        -- override; absence of a row = no override. Previously four JSON files per channel
        -- (thread-engines.json / thread-models.json / thread-efforts.json / thread-clean.json)
        -- maintained by unsynchronized read-modify-writeFile: two concurrent messages in different
        -- threads could drop each other's values, and a reader could see a truncated file mid-
        -- write. Single-row upsert/delete statements are atomic, so none of that can happen here.
        -- The legacy JSON is imported once at DB open (see import-legacy.js importThreadOverrides)
        -- and the old files stay on disk as inert backups.
        CREATE TABLE thread_overrides (
          slug       TEXT NOT NULL,
          thread_key TEXT NOT NULL,
          kind       TEXT NOT NULL, -- 'engine' | 'model' | 'effort' | 'clean'
          value      TEXT NOT NULL,
          PRIMARY KEY (slug, thread_key, kind)
        );
      `);
    },
  },
  {
    version: 12,
    up(db) {
      db.exec(`
        -- License enforcement ledger (src/ee/limits.js). One row per (UTC month, conversation).
        --
        -- Deliberately NOT the existing \`usage\` table, even though that table does carry a
        -- conversation id and a timestamp per run. Three reasons, all of them structural:
        --   1. \`usage\` rows are written when a run FINISHES (gateway/usage.js recordUsage), and
        --      the license cap is counted at SPAWN. Counting completed rows would let any number
        --      of concurrent turns past a cap that is already reached.
        --   2. \`usage\` records spend. A refused turn spends nothing and must not appear there,
        --      and rewriting the spend ledger's semantics to carry licensing state would make two
        --      unrelated features share one source of truth.
        --   3. The month's ADMITTED conversation set and the once-per-month 80% warning flag are
        --      licensing state with no home in a spend ledger.
        --
        -- \`conversation_id\` is the QUALIFIED id (src/platforms/ids.js) — bare for Slack,
        -- prefixed elsewhere — so two surfaces can never collide into one allowance. Nothing here
        -- leaves the install in clear: the usage report hashes every id (src/ee/limits.js).
        CREATE TABLE license_usage (
          month           TEXT NOT NULL,               -- 'YYYY-MM', UTC
          conversation_id TEXT NOT NULL,
          admitted        INTEGER NOT NULL DEFAULT 0,  -- in this month's allowed conversation set
          admitted_seq    INTEGER NOT NULL DEFAULT 0,  -- admission order within the month
          runs            INTEGER NOT NULL DEFAULT 0,  -- engine runs started this month
          warned          INTEGER NOT NULL DEFAULT 0,  -- the 80% warning has been posted once
          first_ts        TEXT NOT NULL DEFAULT '',
          last_ts         TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (month, conversation_id)
        );
        CREATE INDEX idx_license_usage_month ON license_usage(month);
      `);
    },
  },
  {
    version: 13,
    up(db) {
      db.exec(`
        -- WHERE a thread's session was last run (v0.8 container-per-channel runtime). A JSON
        -- string: { backend, fingerprint, image } — the runtime backend id, the create-time
        -- fingerprint of the environment it ran in, and the image ref for a container backend.
        --
        -- Additive with a default so older code keeps booting on the new schema: every existing
        -- row is a host row, and '' reads as "unknown, therefore host" everywhere (the runtime
        -- registry resolves an unknown/missing backend id to host for exactly this reason).
        -- Read by /status and /resume, which must name the environment a session can be reopened
        -- in — a container session is resumed with an exec into its channel's container, not with
        -- a bare CLI command on the host.
        ALTER TABLE sessions ADD COLUMN runtime TEXT NOT NULL DEFAULT '';
      `);
    },
  },
  {
    version: 14,
    up(db) {
      db.exec(`
        -- Skills platform Core (src/gateway/skills/, docs/SKILLS.md). The LOCAL skill catalog: every
        -- skill a conversation can be granted lives here as immutable, content-hashed revisions that
        -- hold the exact bytes of every file — SKILL.md included. The parsed frontmatter columns on
        -- \`skills\` are a DERIVED index (rebuilt from the revision on every activation), never the
        -- canonical content, so a key the parser does not model (allowed-tools, say) is never lost.
        -- Ownership is explicit per skill (owner_kind): a synced skill is re-synced or forked, never
        -- edited in place. Tombstones (deleted_at) keep dependents readable instead of breaking them.
        CREATE TABLE skills (
          id                  INTEGER PRIMARY KEY AUTOINCREMENT,
          slug                TEXT NOT NULL UNIQUE,          -- the folder name under .claude/skills/
          name                TEXT NOT NULL DEFAULT '',      -- frontmatter name (what the Skill tool fires)
          description         TEXT NOT NULL DEFAULT '',      -- frontmatter description (the always-on text)
          owner_kind          TEXT NOT NULL DEFAULT 'local', -- bundled | local | folder | git
          source_id           INTEGER,                       -- skill_sources.id for synced skills
          source_path         TEXT NOT NULL DEFAULT '',      -- skill directory inside its source
          current_revision_id INTEGER,                       -- newest ACTIVE revision; NULL = none yet
          pinned_revision_id  INTEGER,                       -- operator pin/rollback; NULL follows current
          category            TEXT NOT NULL DEFAULT '',
          tags                TEXT NOT NULL DEFAULT '[]',    -- JSON string[]
          requires            TEXT NOT NULL DEFAULT '[]',    -- JSON string[] of skill slugs (dependencies)
          version             TEXT NOT NULL DEFAULT '',      -- semver from the frontmatter (human metadata)
          meta                TEXT NOT NULL DEFAULT '{}',    -- JSON: the full parsed frontmatter
          created_at          TEXT NOT NULL,
          updated_at          TEXT NOT NULL,
          created_by          TEXT NOT NULL DEFAULT '',      -- platform user id for locally authored skills
          deleted_at          TEXT NOT NULL DEFAULT ''       -- tombstone ('' = live)
        );
        CREATE INDEX idx_skills_source ON skills(source_id);
        CREATE INDEX idx_skills_owner ON skills(owner_kind);

        CREATE TABLE skill_revisions (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          skill_id     INTEGER NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
          revision_no  INTEGER NOT NULL,
          status       TEXT NOT NULL DEFAULT 'active',  -- active | staged (awaiting review) | rejected
          content_hash TEXT NOT NULL,                   -- sha256 over every (path, bytes) — the integrity identity
          version      TEXT NOT NULL DEFAULT '',
          source_ref   TEXT NOT NULL DEFAULT '',        -- git commit / folder / 'manual' / 'proposal:<id>'
          note         TEXT NOT NULL DEFAULT '',
          file_count   INTEGER NOT NULL DEFAULT 0,
          total_bytes  INTEGER NOT NULL DEFAULT 0,
          created_at   TEXT NOT NULL,
          created_by   TEXT NOT NULL DEFAULT '',
          UNIQUE (skill_id, revision_no)
        );
        CREATE INDEX idx_skill_revisions_skill ON skill_revisions(skill_id, status);

        CREATE TABLE skill_revision_files (
          revision_id  INTEGER NOT NULL REFERENCES skill_revisions(id) ON DELETE CASCADE,
          path         TEXT NOT NULL,                   -- posix path relative to the skill folder
          content      BLOB NOT NULL,                   -- exact bytes
          size         INTEGER NOT NULL,
          sha256       TEXT NOT NULL,
          content_type TEXT NOT NULL DEFAULT '',
          executable   INTEGER NOT NULL DEFAULT 0,      -- materialized 0755 instead of 0644
          PRIMARY KEY (revision_id, path)
        );

        -- Where synced skills come from. A git source is one GitHub repository (optionally a
        -- branch + subfolder, the /tree/<branch>/<path> form); a folder source is a directory on
        -- the daemon host. mode=review stages every new revision for an admin to approve before it
        -- can reach a channel (synced third-party skills are an instruction supply chain); mode=auto
        -- activates on sync. pinned_ref freezes a git source at one commit.
        CREATE TABLE skill_sources (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          kind            TEXT NOT NULL,                 -- git | folder
          label           TEXT NOT NULL DEFAULT '',
          url             TEXT NOT NULL DEFAULT '',      -- repository URL or host directory
          ref             TEXT NOT NULL DEFAULT '',      -- branch/tag ('' = the repository default)
          subpath         TEXT NOT NULL DEFAULT '',      -- only discover skills below this folder
          pinned_ref      TEXT NOT NULL DEFAULT '',      -- commit sha to stay on ('' = follow ref)
          mode            TEXT NOT NULL DEFAULT 'review',-- auto | review
          enabled         INTEGER NOT NULL DEFAULT 1,
          last_sync_at    TEXT NOT NULL DEFAULT '',
          last_sync_ref   TEXT NOT NULL DEFAULT '',
          last_sync_error TEXT NOT NULL DEFAULT '',
          last_sync_stats TEXT NOT NULL DEFAULT '{}',
          created_at      TEXT NOT NULL,
          created_by      TEXT NOT NULL DEFAULT ''
        );

        -- Channel skill templates ("Development", "Sales", …): data, not enums. A template names
        -- explicit skills and/or categories; applying it copies a SNAPSHOT of the resolved slugs
        -- into the conversation's own grant list (never a live link).
        CREATE TABLE skill_templates (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          slug        TEXT NOT NULL UNIQUE,
          name        TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          skills      TEXT NOT NULL DEFAULT '[]',        -- JSON string[] of skill slugs
          categories  TEXT NOT NULL DEFAULT '[]',        -- JSON string[] of categories (case-insensitive)
          builtin     INTEGER NOT NULL DEFAULT 0,
          created_at  TEXT NOT NULL,
          updated_at  TEXT NOT NULL
        );

        -- One row per observed skill use. Claude fires skills through its Skill tool, so those rows
        -- are EXACT; a Codex turn has no such tool and reads the SKILL.md file, so those rows are
        -- INFERRED from a read/shell command and labelled as such. Never carries prompt text.
        CREATE TABLE skill_usage (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          ts              TEXT NOT NULL,
          slug            TEXT NOT NULL,
          skill_id        INTEGER,
          revision_id     INTEGER,
          channel_slug    TEXT NOT NULL DEFAULT '',
          conversation_id TEXT NOT NULL DEFAULT '',
          user_id         TEXT NOT NULL DEFAULT '',
          engine          TEXT NOT NULL DEFAULT '',
          session_id      TEXT NOT NULL DEFAULT '',
          run_id          TEXT NOT NULL DEFAULT '',
          origin          TEXT NOT NULL DEFAULT '',
          signal          TEXT NOT NULL                  -- exact | inferred
        );
        CREATE INDEX idx_skill_usage_ts ON skill_usage(ts);
        CREATE INDEX idx_skill_usage_channel ON skill_usage(channel_slug, ts);
        CREATE INDEX idx_skill_usage_slug ON skill_usage(slug, ts);

        -- Proposed changes to a shared skill (anyone may propose; an admin decides). An approved
        -- change becomes one new revision of that skill.
        CREATE TABLE skill_proposals (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          slug          TEXT NOT NULL,
          kind          TEXT NOT NULL,                   -- change | promote
          status        TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected
          files         TEXT NOT NULL DEFAULT '[]',      -- JSON [{ path, content, encoding }]
          note          TEXT NOT NULL DEFAULT '',
          proposed_by   TEXT NOT NULL DEFAULT '',
          channel_slug  TEXT NOT NULL DEFAULT '',
          created_at    TEXT NOT NULL,
          decided_at    TEXT NOT NULL DEFAULT '',
          decided_by    TEXT NOT NULL DEFAULT '',
          decision_note TEXT NOT NULL DEFAULT '',
          revision_id   INTEGER
        );
        CREATE INDEX idx_skill_proposals_status ON skill_proposals(status);
      `);
    },
  },
  {
    version: 15,
    up(db) {
      db.exec(`
        -- Skills platform, round two (docs/SKILLS.md): personal skills, Git publishing, external
        -- access tokens and gateway-to-gateway sources.
        -- visibility: 'org' (every conversation may be granted it) | 'personal' (only its author's
        -- own runs; listed only to the author and admins).
        ALTER TABLE skills ADD COLUMN visibility TEXT NOT NULL DEFAULT 'org';
        -- Where a revision was published to Git (the configured publish repository): the commit
        -- sha of the last file write, and when. '' = never published.
        ALTER TABLE skill_revisions ADD COLUMN published_ref TEXT NOT NULL DEFAULT '';
        ALTER TABLE skill_revisions ADD COLUMN published_at TEXT NOT NULL DEFAULT '';
        -- A gateway source (kind 'gateway') authenticates to its peer with an access token that
        -- peer minted; write-only, never listed, never in a channel folder.
        ALTER TABLE skill_sources ADD COLUMN secret TEXT NOT NULL DEFAULT '';
        -- Access tokens for the catalog's own MCP endpoint (/mcp/skills): laptop Claude Code, Codex,
        -- other MCP clients and peer gateways. Stored hashed; the value is shown exactly once.
        CREATE TABLE skill_access_tokens (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          name         TEXT NOT NULL,
          token_hash   TEXT NOT NULL UNIQUE,
          token_prefix TEXT NOT NULL DEFAULT '',
          scopes       TEXT NOT NULL DEFAULT '["read"]',  -- JSON string[]: read | propose | manage | sync
          created_at   TEXT NOT NULL,
          created_by   TEXT NOT NULL DEFAULT '',
          last_used_at TEXT NOT NULL DEFAULT '',
          revoked_at   TEXT NOT NULL DEFAULT ''
        );
      `);
    },
  },
  {
    version: 16,
    up(db) {
      db.exec(`
        -- An operator EXCLUSION is sticky: a skill an admin removed (skill_sources exclude, the admin
        -- UI's Remove, a migrated Skills Manager exclusion) stays out of the catalog when a sync or
        -- a host-folder import delivers it again — unlike a plain tombstone (deleted_at), which a
        -- returning source restores. '' = not excluded; restoring a skill clears both columns.
        ALTER TABLE skills ADD COLUMN excluded_at TEXT NOT NULL DEFAULT '';
      `);
    },
  },
  {
    version: 17,
    up(db) {
      // Derived, rebuildable search index for channel-owned Markdown memory. The files in each
      // channel work folder remain the source of truth; this table contains no unique state — so
      // an engine without FTS5 (Node 22.13's bundled SQLite) skips it instead of failing the
      // migration and with it the whole database open. (Retired by migration 78: memory search
      // reads the Markdown directly and no longer keeps an index.)
      if (!ensureMemoryFtsTable(db)) {
        console.warn("[db] SQLite FTS5 is unavailable in this Node build; channel memory search uses a plain scan");
      }
    },
  },
  {
    version: 18,
    up(db) {
      db.exec(`
        -- Which section of the skills repository a skill belongs to (docs/SKILLS.md "Sections"):
        -- '' = the shared library; otherwise the Slack channel id whose section
        -- (channels/<channelId>/<slug>/) holds it. A source-owned skill follows its folder; a
        -- locally authored one carries the scope it was created with. The channel tier includes
        -- every skill scoped to that channel automatically.
        ALTER TABLE skills ADD COLUMN channel_scope TEXT NOT NULL DEFAULT '';
      `);
    },
  },
  {
    version: 19,
    up(db) {
      // Templates used to select whole categories dynamically. Freeze their currently resolved
      // members into explicit slugs before retiring that behavior, so an upgrade never empties an
      // existing template or silently changes it when a source later adds a category peer.
      const templates = db.prepare("SELECT id, skills, categories FROM skill_templates").all();
      const liveSkills = db.prepare("SELECT slug, category FROM skills WHERE deleted_at = ''").all();
      const parseList = (raw) => {
        try {
          const v = JSON.parse(raw || "[]");
          return Array.isArray(v) ? v.map(String) : [];
        } catch {
          return [];
        }
      };
      const save = db.prepare("UPDATE skill_templates SET skills = ?, categories = '[]' WHERE id = ?");
      for (const template of templates) {
        const explicit = parseList(template.skills);
        const categories = new Set(parseList(template.categories).map((c) => c.toLowerCase()));
        const seen = new Set(explicit.map((s) => s.toLowerCase()));
        for (const skill of liveSkills) {
          if (!skill.category || !categories.has(skill.category.toLowerCase()) || seen.has(skill.slug.toLowerCase())) continue;
          explicit.push(skill.slug);
          seen.add(skill.slug.toLowerCase());
        }
        save.run(JSON.stringify(explicit), template.id);
      }
      db.exec(`
        -- Catalog governance: ordinary members may discover only approved skills. Existing
        -- catalogs keep their current behavior on upgrade; admins can withdraw discoverability
        -- without removing an already-granted skill from its conversations.
        ALTER TABLE skills ADD COLUMN discoverable INTEGER NOT NULL DEFAULT 1;
      `);
    },
  },
  {
    version: 20,
    up(db) {
      // Remove a retired integration's dead secret from the records that still carry it.
      // `skillsToken` was the Skills Manager MCP token; nothing has read it since the local skills
      // catalog replaced that integration, but it stayed inside the channel_meta / users JSON
      // blobs — where the admin channel listing, which spreads the whole record, handed it back in
      // cleartext. Deleting the field is the only way to stop a stored value from leaking: masking
      // a name nobody remembers is exactly what failed the first time.
      //
      // Rewrites only the rows that actually have one, so an install without any is untouched.
      // The field list is config/dead-fields.js, but it is INLINED here on purpose: a migration is
      // a historical record and must keep doing what it did on the day it shipped, even after that
      // list grows.
      const strip = (table, idColumn) => {
        let rows;
        try {
          rows = db.prepare(`SELECT ${idColumn} AS id, data FROM ${table}`).all();
        } catch {
          return; // table absent on a partially built DB — nothing to clean
        }
        const save = db.prepare(`UPDATE ${table} SET data = ? WHERE ${idColumn} = ?`);
        for (const row of rows) {
          let record;
          try {
            record = JSON.parse(row.data);
          } catch {
            continue; // unparseable blob — left exactly as found rather than rewritten
          }
          if (!record || typeof record !== "object" || !Object.hasOwn(record, "skillsToken")) continue;
          delete record.skillsToken;
          save.run(JSON.stringify(record), row.id);
        }
      };
      strip("channel_meta", "slug");
      strip("users", "user_id");
    },
  },
  {
    version: 21,
    up(db) {
      db.exec(`
        -- Single-use tokens behind the LINK form of an approval (GET /approve/<token> renders a
        -- confirmation page, POST performs the decision). The token itself is HMAC-signed and
        -- self-describing, so this table stores no secret and no request detail — only the nonce,
        -- what it may do, when it stops working, and whether it has already been spent. That is
        -- what makes a link exactly single-use across processes: the HMAC proves the token was
        -- minted here, this row proves it has not been used yet.
        CREATE TABLE approval_link_tokens (
          nonce       TEXT PRIMARY KEY,
          approval_id TEXT NOT NULL,
          kind        TEXT NOT NULL,
          action      TEXT NOT NULL,
          scope       TEXT NOT NULL DEFAULT '',
          requester   TEXT NOT NULL DEFAULT '',
          expires_ms  INTEGER NOT NULL,
          used_ms     INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX idx_approval_link_tokens_expires ON approval_link_tokens(expires_ms);
        CREATE INDEX idx_approval_link_tokens_approval ON approval_link_tokens(approval_id, used_ms);
      `);
    },
  },
  {
    version: 22,
    up(db) {
      db.exec(`
        CREATE TABLE inbound_events (
          namespace TEXT NOT NULL,
          event_id TEXT NOT NULL,
          conversation_id TEXT NOT NULL,
          status TEXT NOT NULL,
          created_ms INTEGER NOT NULL,
          owner TEXT NOT NULL DEFAULT '',
          data TEXT NOT NULL,
          PRIMARY KEY(namespace, event_id)
        );
        CREATE INDEX idx_inbound_events_queue ON inbound_events(namespace, status, created_ms);
      `);
    },
  },
  {
    version: 23,
    up(db) {
      db.exec(`
        CREATE TABLE conversation_reply_sessions (
          conversation_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          thread_key TEXT NOT NULL,
          PRIMARY KEY(conversation_id, message_id)
        );
      `);
    },
  },
  {
    version: 24,
    up(db) {
      db.exec(`
        CREATE TABLE teams_graph_subscriptions (
          app_id TEXT NOT NULL,
          conversation_id TEXT NOT NULL,
          data TEXT NOT NULL,
          PRIMARY KEY(app_id, conversation_id)
        );
      `);
    },
  },
  {
    version: 25,
    up(db) {
      db.exec(`
        CREATE TABLE system_health_resources (
          timestamp INTEGER PRIMARY KEY,
          cpu REAL, cpu_peak REAL, memory REAL, memory_peak REAL, load REAL, load_peak REAL,
          storage REAL, storage_peak REAL,
          cpu_count INTEGER NOT NULL, memory_count INTEGER NOT NULL, load_count INTEGER NOT NULL, storage_count INTEGER NOT NULL
        );
        CREATE TABLE system_health_storage (
          timestamp INTEGER NOT NULL, resolution INTEGER NOT NULL,
          used REAL, total REAL, available REAL, percent REAL, peak REAL,
          PRIMARY KEY(timestamp, resolution)
        );
        CREATE TABLE system_health_hardware (
          id INTEGER PRIMARY KEY CHECK(id = 1), collected_at INTEGER NOT NULL, snapshot TEXT NOT NULL
        );
        CREATE TABLE system_health_changes (
          id INTEGER PRIMARY KEY, timestamp INTEGER NOT NULL, fields TEXT NOT NULL
        );
        CREATE INDEX idx_system_health_changes_time ON system_health_changes(timestamp);
      `);
    },
  },
  {
    version: 26,
    up(db) {
      db.exec(`
        CREATE TABLE question_requests (
          id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          thread_key TEXT NOT NULL,
          author_id TEXT NOT NULL,
          status TEXT NOT NULL,
          revision INTEGER NOT NULL,
          updated_ms INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE INDEX idx_question_requests_pending ON question_requests(channel_id, thread_key, author_id, status);
        CREATE UNIQUE INDEX idx_question_requests_one_pending ON question_requests(channel_id, thread_key, author_id) WHERE status = 'pending';
      `);
    },
  },
  {
    // SSH access to channel containers (docs/SSH-ACCESS.md): one public key per person, bound to the
    // chat identity that registered it, and the audit of every brokered session. The per-channel
    // grant list lives in channel_meta (`sshUsers`) like the other access lists.
    version: 27,
    up(db) {
      db.exec(`
        CREATE TABLE ssh_keys (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          fingerprint TEXT NOT NULL UNIQUE,
          key_type TEXT NOT NULL,
          public_key TEXT NOT NULL,
          label TEXT NOT NULL DEFAULT '',
          created_ms INTEGER NOT NULL,
          last_used_ms INTEGER
        );
        CREATE INDEX idx_ssh_keys_user ON ssh_keys(user_id);
        CREATE TABLE ssh_sessions (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          slug TEXT NOT NULL,
          channel_id TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          client TEXT NOT NULL DEFAULT '',
          container TEXT NOT NULL DEFAULT '',
          started_ms INTEGER NOT NULL,
          ended_ms INTEGER,
          end_reason TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX idx_ssh_sessions_slug ON ssh_sessions(slug, started_ms);
      `);
    },
  },
  {
    // Usage the gateway did NOT launch — a terminal `claude`/`codex`, the VS Code extension, the
    // desktop apps, or an SSH/VS Code session inside a channel container. Two tables:
    //
    //  * `usage.session_id` closes the identification gap. The ledger already knows every run the
    //    gateway made, but not which ENGINE session it was, so an outside session could only be
    //    told apart by heuristics. Stamping it makes the exclusion exact from here on; the
    //    `sessions` table (current bindings only) covers what history it can.
    //  * `external_usage` is the scanned result, aggregated per (scope, engine, session, UTC hour,
    //    model) so a year of transcripts stays small and the dashboard's hour/day/month buckets are
    //    a prefix match on `bucket`. `external_usage_files` is the incremental-scan bookmark: an
    //    unchanged transcript is never reopened.
    version: 28,
    up(db) {
      db.exec(`
        ALTER TABLE usage ADD COLUMN session_id TEXT NOT NULL DEFAULT '';
        CREATE INDEX idx_usage_session ON usage(session_id) WHERE session_id <> '';
        CREATE TABLE external_usage (
          id INTEGER PRIMARY KEY,
          scope TEXT NOT NULL,
          scope_key TEXT NOT NULL DEFAULT '',
          engine TEXT NOT NULL,
          session_id TEXT NOT NULL,
          bucket TEXT NOT NULL,
          model TEXT NOT NULL DEFAULT '',
          origin TEXT NOT NULL DEFAULT 'other',
          cwd TEXT NOT NULL DEFAULT '',
          channel_id TEXT NOT NULL DEFAULT '',
          slug TEXT NOT NULL DEFAULT '',
          turns INTEGER NOT NULL DEFAULT 0,
          requests INTEGER NOT NULL DEFAULT 0,
          tokens_in INTEGER NOT NULL DEFAULT 0,
          tokens_cached INTEGER NOT NULL DEFAULT 0,
          tokens_cache_write INTEGER NOT NULL DEFAULT 0,
          tokens_out INTEGER NOT NULL DEFAULT 0,
          cost_usd REAL,
          cost_estimated INTEGER NOT NULL DEFAULT 1,
          updated_ms INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX idx_external_usage_key
          ON external_usage(scope, scope_key, engine, session_id, bucket, model);
        CREATE INDEX idx_external_usage_bucket ON external_usage(bucket);
        CREATE TABLE external_usage_files (
          scope TEXT NOT NULL,
          scope_key TEXT NOT NULL DEFAULT '',
          engine TEXT NOT NULL,
          session_id TEXT NOT NULL,
          size INTEGER NOT NULL DEFAULT 0,
          mtime_ms INTEGER NOT NULL DEFAULT 0,
          scanned_ms INTEGER NOT NULL,
          PRIMARY KEY (scope, scope_key, engine, session_id)
        );
      `);
    },
  },
  {
    // One row per issued public file link. The token itself is never stored — only its
    // SHA-256 — and the row keeps a channel plus a RELATIVE path, re-resolved inside that
    // channel's folder on every fetch, so a moved or escaped path stops resolving instead of
    // widening what the link can reach.
    version: 29,
    up(db) {
      db.exec(`
        CREATE TABLE public_file_links (
          id TEXT PRIMARY KEY,
          token_hash TEXT NOT NULL UNIQUE,
          channel_id TEXT NOT NULL,
          slug TEXT NOT NULL,
          relative TEXT NOT NULL,
          filename TEXT NOT NULL,
          purpose TEXT NOT NULL,
          created_by TEXT NOT NULL,
          created_ms INTEGER NOT NULL,
          expires_ms INTEGER NOT NULL,
          max_downloads INTEGER NOT NULL,
          downloads INTEGER NOT NULL DEFAULT 0,
          revoked_ms INTEGER NOT NULL DEFAULT 0,
          last_download_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX idx_public_file_links_channel ON public_file_links(channel_id, expires_ms);
      `);
    },
  },
  {
    // The egress proxy's placeholder grants (src/gateway/egress/grants.js). A row maps the
    // placeholder a channel container holds to WHERE the real value lives — the scope, the channel,
    // the owner and the secret's NAME — and never to the value itself: that is resolved live at
    // swap time from the store that owns it, so a rotation needs no re-issue. Removing a secret
    // revokes its row (a leaked placeholder dies with it); re-adding mints a new one. The partial
    // unique index is what makes "the live placeholder for this key" a single row.
    version: 30,
    up(db) {
      db.exec(`
        CREATE TABLE egress_grants (
          placeholder TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          channel_id TEXT NOT NULL DEFAULT '',
          owner_id TEXT NOT NULL DEFAULT '',
          secret_name TEXT NOT NULL,
          created_ms INTEGER NOT NULL,
          revoked_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE UNIQUE INDEX idx_egress_grants_key ON egress_grants(scope, channel_id, owner_id, secret_name) WHERE revoked_ms = 0;
        CREATE INDEX idx_egress_grants_channel ON egress_grants(channel_id);
      `);
    },
  },
  {
    // A skill proposal's TARGET beyond the skill itself: for kind "template" the slug of the skill
    // template the requester wants the skill added to (only admins edit templates; anyone may ask).
    version: 31,
    up(db) {
      db.exec(`ALTER TABLE skill_proposals ADD COLUMN target TEXT NOT NULL DEFAULT '';`);
    },
  },
  {
    // Run history outlives its schedule, including one-time and deleted tasks.
    version: 32,
    up(db) {
      db.exec(`
        CREATE TABLE schedule_runs (
          id TEXT PRIMARY KEY,
          schedule_id TEXT NOT NULL,
          channel_id TEXT NOT NULL,
          started_ms INTEGER NOT NULL,
          status TEXT NOT NULL,
          data TEXT NOT NULL
        );
        CREATE INDEX idx_schedule_runs_schedule ON schedule_runs(schedule_id, started_ms);
        CREATE INDEX idx_schedule_runs_channel ON schedule_runs(channel_id, started_ms);
        CREATE INDEX idx_schedule_runs_started ON schedule_runs(started_ms);
      `);
    },
  },
  {
    // External conversations retain their Slack root beyond run-history retention and restarts.
    version: 33,
    up(db) {
      db.exec(`
        CREATE TABLE api_conversations (
          channel_id TEXT NOT NULL,
          conversation_key TEXT NOT NULL,
          thread_ts TEXT NOT NULL,
          thread_permalink TEXT,
          created_ms INTEGER NOT NULL,
          updated_ms INTEGER NOT NULL,
          PRIMARY KEY (channel_id, conversation_key)
        );
      `);
    },
  },
  {
    // Teams chat file launchers outlive transport instances. Only their authority references,
    // never file contents, browser grants or private dialog state, belong in this ledger.
    version: 34,
    up(db) {
      db.exec(`
        CREATE TABLE teams_file_launchers (
          id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          expires_ms INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE INDEX idx_teams_file_launchers_expiry ON teams_file_launchers(expires_ms);
      `);
    },
  },
  {
    // Distinct scheduled fires may display cards under one daily Slack anchor. Keep one pending
    // request per source session/recipient, while legacy foreground cards stay thread-scoped.
    version: 35,
    up(db) {
      db.exec(`
        DROP INDEX idx_question_requests_one_pending;
        CREATE UNIQUE INDEX idx_question_requests_one_pending ON question_requests(
          channel_id, author_id, COALESCE(NULLIF(json_extract(data, '$.sessionThreadKey'), ''), thread_key)
        ) WHERE status = 'pending';
      `);
    },
  },
  {
    // Dashboard identities are independent of chat users. Credential IDs are globally unique.
    version: 36,
    up(db) {
      db.exec(`
        CREATE TABLE admin_accounts (
          id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
          user_handle TEXT NOT NULL UNIQUE, enabled INTEGER NOT NULL DEFAULT 1,
          auth_version INTEGER NOT NULL DEFAULT 1, bootstrap_allowed INTEGER NOT NULL DEFAULT 0,
          created_ms INTEGER NOT NULL
        );
        CREATE TABLE admin_passkeys (
          id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES admin_accounts(id) ON DELETE CASCADE,
          public_key BLOB NOT NULL, counter INTEGER NOT NULL, transports TEXT NOT NULL,
          device_type TEXT NOT NULL, backed_up INTEGER NOT NULL, name TEXT NOT NULL,
          created_ms INTEGER NOT NULL, last_used_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX idx_admin_passkeys_account ON admin_passkeys(account_id);
        CREATE TABLE admin_enrollment_tokens (
          digest TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES admin_accounts(id) ON DELETE CASCADE,
          auth_version INTEGER NOT NULL, expires_ms INTEGER NOT NULL
        );
        CREATE INDEX idx_admin_enrollment_expiry ON admin_enrollment_tokens(expires_ms);
      `);
    },
  },
  {
    // Link dashboard credential containers only after proof of the stable platform user ID.
    // Historical names/emails are not ownership evidence. Pending legacy invites are revoked.
    version: 37,
    up(db) {
      db.exec(`
        ALTER TABLE admin_accounts ADD COLUMN user_id TEXT;
        CREATE UNIQUE INDEX idx_admin_accounts_user ON admin_accounts(user_id) WHERE user_id IS NOT NULL;
        CREATE TABLE admin_identity_links (
          id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES admin_accounts(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL, auth_version INTEGER NOT NULL, session_digest TEXT NOT NULL,
          code_digest TEXT NOT NULL, expires_ms INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX idx_admin_identity_links_user ON admin_identity_links(user_id);
        CREATE INDEX idx_admin_identity_links_expiry ON admin_identity_links(expires_ms);
        DELETE FROM admin_enrollment_tokens;
        UPDATE admin_accounts SET auth_version = auth_version + 1;
      `);
    },
  },
  {
    // Track real thread admissions from this version onward; historical runs cannot reliably
    // reconstruct their thread identity, so no synthetic backfill is created.
    version: 38,
    up(db) {
      db.exec(`
        CREATE TABLE license_thread_usage (
          month TEXT NOT NULL, channel_id TEXT NOT NULL, thread_key TEXT NOT NULL,
          first_ts TEXT NOT NULL,
          PRIMARY KEY (month, channel_id, thread_key)
        );
      `);
    },
  },
  {
    // Channel-level user tokens for the HTTP run API (src/gateway/api-tokens.js): a token belongs
    // to ONE conversation and ONE person; a run it starts acts as that person, with their live
    // rank. Only the sha256 of the value is stored. The organization-wide run API key stays as a
    // deprecated fallback in settings.
    version: 39,
    up(db) {
      db.exec(`
        CREATE TABLE api_tokens (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,
          token_prefix TEXT NOT NULL DEFAULT '',
          last4 TEXT NOT NULL DEFAULT '',
          channel_id TEXT NOT NULL,
          slug TEXT NOT NULL,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          last_used_at TEXT NOT NULL DEFAULT '',
          revoked_at TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX idx_api_tokens_channel ON api_tokens(channel_id);
        CREATE INDEX idx_api_tokens_creator ON api_tokens(created_by);
      `);
    },
  },
  {
    // Skill catalog access tokens get a KIND: 'catalog' (admin-minted, the library for other
    // systems and peer gateways — never personal skills) or 'user' (minted by a person for
    // themselves; resolves to that person's live reach: organization, their channels, their own
    // personal skills). Existing rows are catalog tokens.
    version: 40,
    up(db) {
      db.exec(`
        ALTER TABLE skill_access_tokens ADD COLUMN kind TEXT NOT NULL DEFAULT 'catalog';
        ALTER TABLE skill_access_tokens ADD COLUMN owner_id TEXT NOT NULL DEFAULT '';
        CREATE INDEX IF NOT EXISTS idx_skill_access_tokens_owner ON skill_access_tokens(owner_id);
      `);
    },
  },
  {
    // Claude Code's terminal result reports the provider SESSION's cumulative cost and per-model
    // usage (CLI ≥ 2.1.277 restores a resumed session's earlier spend), so every resumed turn was
    // charged its thread's whole history again. Keep the raw cumulative beside each row, and
    // re-difference the rows recorded since the image first pinned a cumulative-reporting CLI
    // (2.1.281, 2026-09-24) — lossless: the original figure survives in the new column.
    version: 41,
    up(db) {
      db.exec(`
        ALTER TABLE usage ADD COLUMN provider_cost_cumulative REAL;
        ALTER TABLE usage ADD COLUMN provider_model_usage TEXT NOT NULL DEFAULT '';
      `);
      repairClaudeCumulativeCost(db, { since: "2026-09-24T00:00:00.000Z" });
    },
  },
  {
    // Old pins have no reliable provenance; preserve them as intentional.
    version: 42,
    up(db) {
      db.exec("ALTER TABLE skills ADD COLUMN pin_reason TEXT NOT NULL DEFAULT 'manual'");
    },
  },
  {
    // Channel-to-channel agent mail (src/gateway/agent-mail.js): one row per message a channel's
    // agent sent to another channel's agent, from the send until its reply landed back in the
    // asking thread. Durable so a daemon restart can tell both threads what happened instead of
    // losing the exchange. `data` carries the message, the reply and the delivery facts; the typed
    // columns are what the guards (in-flight per pair, per-hour counts) and the audit queries read.
    version: 43,
    up(db) {
      db.exec(`
        CREATE TABLE agent_messages (
          id TEXT PRIMARY KEY,
          from_channel_id TEXT NOT NULL,
          from_slug TEXT NOT NULL,
          from_thread_key TEXT NOT NULL,
          requested_by TEXT NOT NULL,
          to_channel_id TEXT NOT NULL,
          to_slug TEXT NOT NULL,
          to_thread_key TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL,
          created_ms INTEGER NOT NULL,
          updated_ms INTEGER NOT NULL,
          data TEXT NOT NULL DEFAULT '{}'
        );
        CREATE INDEX idx_agent_messages_pair ON agent_messages(from_thread_key, to_channel_id, created_ms);
        CREATE INDEX idx_agent_messages_source ON agent_messages(from_channel_id, created_ms);
        CREATE INDEX idx_agent_messages_status ON agent_messages(status);
      `);
    },
  },
  {
    version: 44,
    up(db) {
      db.exec(`
        CREATE TABLE slack_threads (
          channel_id TEXT NOT NULL,
          thread_ts TEXT NOT NULL,
          slug TEXT NOT NULL,
          starter_id TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT '',
          updated_ms INTEGER NOT NULL,
          done_ms INTEGER NOT NULL DEFAULT 0,
          root_done INTEGER NOT NULL DEFAULT 0,
          root_reaction_ms INTEGER NOT NULL DEFAULT 0,
          checked_ms INTEGER NOT NULL DEFAULT 0,
          error_ms INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (channel_id, thread_ts)
        );
        CREATE INDEX idx_slack_threads_starter ON slack_threads(starter_id, updated_ms DESC);
      `);
    },
  },
  {
    version: 45,
    up(db) {
      db.exec("ALTER TABLE slack_threads ADD COLUMN last_message_ms INTEGER NOT NULL DEFAULT 0");
      // v44 wrote negative overrides for ordinary prompts as well as Reopen. The corrected
      // completion policy must stop those old prompt markers from defeating existing checks.
      db.exec("UPDATE slack_threads SET done_ms=0 WHERE done_ms < 0");
    },
  },
  {
    version: 46,
    up(db) {
      db.exec("ALTER TABLE slack_threads ADD COLUMN agent_engaged INTEGER NOT NULL DEFAULT 0");
    },
  },
  {
    version: 47,
    up(db) {
      // Keep Slack's explicit session title separate from the root-message preview so passive
      // discovery cannot undo a rename. The watermark rejects retried/out-of-order events.
      db.exec("ALTER TABLE slack_threads ADD COLUMN session_title TEXT NOT NULL DEFAULT ''");
      db.exec("ALTER TABLE slack_threads ADD COLUMN session_title_ts REAL NOT NULL DEFAULT 0");
    },
  },
  {
    version: 48,
    up(db) {
      // Identify our display-only root check so it cannot sustain its own completion evidence.
      db.exec("ALTER TABLE slack_threads ADD COLUMN completion_mirror_user TEXT NOT NULL DEFAULT ''");
      db.exec("ALTER TABLE slack_threads ADD COLUMN completion_marker_retry_ms INTEGER NOT NULL DEFAULT 0");
    },
  },
  {
    version: 49,
    up(db) {
      db.exec("ALTER TABLE slack_threads ADD COLUMN later_ms INTEGER NOT NULL DEFAULT 0");
    },
  },
  {
    version: 50,
    up(db) {
      // Remember a possibly installed bot clock before the Slack write, including across crashes.
      db.exec("ALTER TABLE slack_threads ADD COLUMN later_marker INTEGER NOT NULL DEFAULT 0");
      // Repair threads postponed before the root clock shipped, once through the bounded worker.
      db.exec("UPDATE slack_threads SET completion_marker_retry_ms=1 WHERE later_ms>0");
    },
  },
  {
    version: 51,
    up(db) {
      // Activity credentials never share administrator accounts or sessions.
      db.exec(`
        CREATE TABLE activity_accounts (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL,
          team_id TEXT NOT NULL,
          origin TEXT NOT NULL,
          UNIQUE(owner_id, team_id, origin)
        );
        CREATE TABLE activity_passkeys (
          id TEXT PRIMARY KEY,
          account_id TEXT NOT NULL REFERENCES activity_accounts(id) ON DELETE CASCADE,
          public_key BLOB NOT NULL,
          counter INTEGER NOT NULL,
          transports TEXT NOT NULL DEFAULT '[]',
          name TEXT NOT NULL,
          created_ms INTEGER NOT NULL,
          last_used_ms INTEGER
        );
        CREATE INDEX idx_activity_passkeys_account ON activity_passkeys(account_id);
      `);
    },
  },
  {
    version: 52,
    up(db) {
      // Existing people keep the automatic reply mention; future users explicitly default off.
      const update = db.prepare("UPDATE users SET data = ? WHERE user_id = ?");
      for (const row of db.prepare("SELECT user_id, data FROM users").all()) {
        let record;
        try { record = JSON.parse(row.data); } catch { continue; }
        if (!record || typeof record !== "object" || Array.isArray(record)) continue;
        if (typeof record.replyMentions === "boolean") continue;
        update.run(JSON.stringify({ ...record, replyMentions: true }), row.user_id);
      }
    },
  },
  {
    version: 53,
    up(db) {
      // Dedicated-account channels previously forced every Codex selection to their account.
      // Preserve that account for saved defaults/pins without keeping the channel-wide lock.
      for (const row of db.prepare("SELECT slug, data FROM channel_meta").all()) {
        let meta;
        try { meta = JSON.parse(row.data); } catch { continue; }
        if (meta?.codexAuthSource !== "channel") continue;
        meta.engine = "codex-channel";
        meta.codexChannelLegacyHistory = true;
        if (Array.isArray(meta.approvedEngines)) meta.approvedEngines = meta.approvedEngines.map(id => id === "codex" ? "codex-channel" : id);
        if (meta.allowedCodexMcps && !meta.allowedChannelCodexMcps) meta.allowedChannelCodexMcps = meta.allowedCodexMcps;
        db.prepare("UPDATE channel_meta SET data=? WHERE slug=?").run(JSON.stringify(meta), row.slug);
        db.prepare("UPDATE sessions SET engine='codex-channel' WHERE slug=? AND engine='codex'").run(row.slug);
        db.prepare("UPDATE thread_overrides SET value='codex-channel' WHERE slug=? AND kind='engine' AND value='codex'").run(row.slug);
        for (const schedule of db.prepare("SELECT id, data FROM schedules WHERE channel_id=?").all(meta.channelId || "")) {
          let data;
          try { data = JSON.parse(schedule.data); } catch { continue; }
          if (data?.engine !== "codex") continue;
          db.prepare("UPDATE schedules SET data=? WHERE id=?").run(JSON.stringify({ ...data, engine: "codex-channel" }), schedule.id);
        }
      }
    },
  },
  {
    version: 54,
    up(db) {
      // Only the admitted /fork creation path records ownership of a bot-authored root.
      db.exec("ALTER TABLE slack_threads ADD COLUMN fork_source_ts TEXT NOT NULL DEFAULT ''");
      db.exec("ALTER TABLE slack_threads ADD COLUMN fork_bot_user_id TEXT NOT NULL DEFAULT ''");
    },
  },
  {
    version: 55,
    up(db) {
      db.exec(`
        CREATE TABLE voice_calls (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL,
          team_id TEXT NOT NULL,
          started_ms INTEGER NOT NULL,
          ended_ms INTEGER NOT NULL,
          duration_ms INTEGER NOT NULL,
          cost_usd REAL NOT NULL,
          model TEXT NOT NULL,
          summary TEXT NOT NULL,
          reason TEXT NOT NULL,
          threads TEXT NOT NULL
        );
        CREATE INDEX idx_voice_calls_owner ON voice_calls(owner_id, team_id, started_ms DESC, id DESC);
      `);
    },
  },
  {
    version: 56,
    up(db) {
      // Visibility belongs to each participant; starter_id remains the completion authority.
      db.exec(`
        CREATE TABLE slack_thread_participants (
          channel_id TEXT NOT NULL,
          thread_ts TEXT NOT NULL,
          user_id TEXT NOT NULL,
          hidden_ms INTEGER NOT NULL DEFAULT 0,
          last_own_message_ts TEXT NOT NULL DEFAULT '',
          PRIMARY KEY(channel_id, thread_ts, user_id),
          FOREIGN KEY(channel_id, thread_ts) REFERENCES slack_threads(channel_id, thread_ts) ON DELETE CASCADE
        );
        CREATE INDEX idx_slack_thread_participants_user ON slack_thread_participants(user_id, channel_id, thread_ts);
        INSERT INTO slack_thread_participants(channel_id,thread_ts,user_id,last_own_message_ts)
          SELECT channel_id,thread_ts,starter_id,thread_ts FROM slack_threads WHERE starter_id!='';
      `);
    },
  },
  {
    version: 57,
    up(db) {
      // Only a successfully created voice-call root can attribute its bot message to a caller.
      db.exec("ALTER TABLE slack_threads ADD COLUMN voice_bot_user_id TEXT NOT NULL DEFAULT ''");
    },
  },
  {
    // Activity sessions survive a gateway restart. Only the sha256 of the cookie secret is kept;
    // a passkey session lives 30 days, a Slack-link or admin hand-off session 12 hours.
    version: 58,
    up(db) {
      db.exec(`
        CREATE TABLE activity_sessions (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL,
          team_id TEXT NOT NULL,
          origin TEXT NOT NULL,
          credential_id TEXT NOT NULL DEFAULT '',
          admin_auth TEXT NOT NULL DEFAULT '',
          cookie_hash TEXT NOT NULL,
          csrf TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX idx_activity_sessions_owner ON activity_sessions(owner_id, created_at);
        CREATE INDEX idx_activity_sessions_expiry ON activity_sessions(expires_at);
      `);
    },
  },
  {
    version: 59,
    up(db) {
      // Automatic completion dismissal is personal and separate from an explicit Hide.
      db.exec(`
        ALTER TABLE slack_thread_participants ADD COLUMN dismissed_ms INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE slack_threads ADD COLUMN completion_reopened_ms INTEGER NOT NULL DEFAULT 0;
        UPDATE slack_threads SET completion_reopened_ms=ABS(done_ms) WHERE done_ms<0;
        UPDATE slack_thread_participants SET dismissed_ms=COALESCE((
          SELECT done_ms FROM slack_threads t
          WHERE t.channel_id=slack_thread_participants.channel_id
            AND t.thread_ts=slack_thread_participants.thread_ts
            AND t.starter_id=slack_thread_participants.user_id AND t.done_ms>0
        ),0);
      `);
    },
  },
  {
    version: 60,
    up(db) {
      // Non-Slack Activity uses canonical session keys, never native reply addresses.
      db.exec(`
        CREATE TABLE platform_threads (
          channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL, platform TEXT NOT NULL,
          slug TEXT NOT NULL, starter_id TEXT NOT NULL, title TEXT NOT NULL,
          updated_ms INTEGER NOT NULL, last_message_ms INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'idle', done_ms INTEGER NOT NULL DEFAULT 0,
          later_ms INTEGER NOT NULL DEFAULT 0, error_ms INTEGER NOT NULL DEFAULT 0,
          completion_reopened_ms INTEGER NOT NULL DEFAULT 0,
          source_url TEXT NOT NULL DEFAULT '', agent_engaged INTEGER NOT NULL DEFAULT 1,
          PRIMARY KEY(channel_id,thread_ts)
        );
        CREATE TABLE platform_thread_participants (
          channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL, user_id TEXT NOT NULL,
          hidden_ms INTEGER NOT NULL DEFAULT 0, dismissed_ms INTEGER NOT NULL DEFAULT 0,
          last_own_message_ms INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(channel_id,thread_ts,user_id),
          FOREIGN KEY(channel_id,thread_ts) REFERENCES platform_threads(channel_id,thread_ts) ON DELETE CASCADE
        );
        CREATE INDEX idx_platform_thread_participants_user ON platform_thread_participants(user_id,channel_id,thread_ts);
        CREATE TABLE platform_thread_messages (
          channel_id TEXT NOT NULL, message_id TEXT NOT NULL, thread_ts TEXT NOT NULL,
          message_ms INTEGER NOT NULL,
          PRIMARY KEY(channel_id,message_id),
          FOREIGN KEY(channel_id,thread_ts) REFERENCES platform_threads(channel_id,thread_ts) ON DELETE CASCADE
        );
      `);
    },
  },
  {
    version: 61,
    up(db) {
      // Old reaction-only completion has no actor timestamp. Reconcile it once per person;
      // already dismissed or reopened work must never be archived by that old check again.
      db.exec(`
        ALTER TABLE slack_thread_participants ADD COLUMN historical_completion_checked INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE slack_threads ADD COLUMN historical_completion_marker_user TEXT NOT NULL DEFAULT '';
        UPDATE slack_thread_participants AS p SET historical_completion_checked=0
        WHERE EXISTS (
          SELECT 1 FROM slack_threads t WHERE t.channel_id=p.channel_id AND t.thread_ts=p.thread_ts
            AND (t.done_ms>0 OR (t.root_done=1 AND (t.done_ms>=0 OR t.root_reaction_ms>ABS(t.done_ms))))
        );
        UPDATE slack_thread_participants AS p SET dismissed_ms=MAX(dismissed_ms,COALESCE((
          SELECT f.done_ms FROM followup_done f JOIN slack_threads t
            ON f.thread_key=t.channel_id || '::' || t.thread_ts
          WHERE t.channel_id=p.channel_id AND t.thread_ts=p.thread_ts AND f.user_id=p.user_id
            AND (t.done_ms>0 OR (t.root_done=1 AND (t.done_ms>=0 OR t.root_reaction_ms>ABS(t.done_ms))))
            AND f.done_ms>t.completion_reopened_ms
            AND f.done_ms>CAST(CAST(p.last_own_message_ts AS REAL)*1000 AS INTEGER)
        ),0));
        UPDATE slack_thread_participants SET historical_completion_checked=1
        WHERE dismissed_ms>0 OR EXISTS (
          SELECT 1 FROM followup_done f WHERE f.user_id=slack_thread_participants.user_id
            AND f.thread_key=slack_thread_participants.channel_id || '::' || slack_thread_participants.thread_ts
        ) OR EXISTS (
          SELECT 1 FROM slack_threads t
          WHERE t.channel_id=slack_thread_participants.channel_id
            AND t.thread_ts=slack_thread_participants.thread_ts
            AND (t.completion_reopened_ms>0 OR t.done_ms<0)
        );
      `);
    },
  },
  {
    version: 62,
    up(db) {
      db.exec(`
        CREATE TABLE user_devices (
          id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, token TEXT NOT NULL,
          bundle_id TEXT NOT NULL, environment TEXT NOT NULL, name TEXT NOT NULL,
          created_ms INTEGER NOT NULL, last_seen_ms INTEGER NOT NULL,
          UNIQUE(token,bundle_id,environment)
        );
        CREATE INDEX idx_user_devices_owner ON user_devices(owner_id);
        CREATE TABLE incoming_calls (
          id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, channel_id TEXT NOT NULL,
          thread_ts TEXT NOT NULL, token_hash TEXT NOT NULL, title TEXT NOT NULL,
          status TEXT NOT NULL, created_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL,
          call_id TEXT NOT NULL DEFAULT '', notified INTEGER NOT NULL DEFAULT 0, notice_claim_ms INTEGER NOT NULL DEFAULT 0, ring_ms INTEGER NOT NULL
        );
        CREATE INDEX idx_incoming_calls_owner ON incoming_calls(owner_id, created_ms);
      `);
    },
  },
  {
    version: 63,
    up(db) {
      // Retire the built-in Toolbox credentials in persisted records. Keep this field list
      // fixed: future retirements append migrations rather than changing history.
      for (const [table, idColumn] of [["users", "user_id"], ["channel_meta", "slug"]]) {
        const save = db.prepare(`UPDATE ${table} SET data = ? WHERE ${idColumn} = ?`);
        for (const row of db.prepare(`SELECT ${idColumn} AS id, data FROM ${table}`).all()) {
          let record;
          try { record = JSON.parse(row.data); } catch { continue; }
          if (!record || typeof record !== "object" || Array.isArray(record)) continue;
          if (!["toolboxToken", "toolboxTokenLabel"].some(key => Object.hasOwn(record, key))) continue;
          delete record.toolboxToken;
          delete record.toolboxTokenLabel;
          save.run(JSON.stringify(record), row.id);
        }
      }
    },
  },
  {
    // Admin dashboard sessions survive a gateway restart. Only the sha256 of the cookie token is
    // kept; every use still re-checks the account, its auth version and the sign-in method.
    version: 64,
    up(db) {
      db.exec(`
        CREATE TABLE admin_sessions (
          token_hash TEXT PRIMARY KEY,
          account_id TEXT NOT NULL,
          auth_version INTEGER NOT NULL,
          bootstrap INTEGER NOT NULL DEFAULT 0,
          method TEXT NOT NULL,
          password_fingerprint TEXT NOT NULL DEFAULT '',
          password_slack_version INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL,
          authenticated_at INTEGER NOT NULL
        );
        CREATE INDEX idx_admin_sessions_created ON admin_sessions(created_at);
      `);
    },
  },
  {
    // ROI inputs that have no row of their own to live on (src/gateway/roi.js): an API source
    // (kind 'api', its conversation + source id), a skill (kind 'skill', the slug) and the
    // gateway's default hourly rate (kind 'default'). A schedule keeps its ROI on its own record.
    version: 65,
    up(db) {
      db.exec(`
        CREATE TABLE roi_assignments (
          kind          TEXT NOT NULL,
          channel_id    TEXT NOT NULL DEFAULT '',
          ref           TEXT NOT NULL,
          minutes_saved REAL NOT NULL DEFAULT 0,
          hourly_rate   REAL NOT NULL DEFAULT 0,
          updated_at    INTEGER NOT NULL,
          updated_by    TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (kind, channel_id, ref)
        );
      `);
    },
  },
  {
    version: 66,
    up(db) {
      db.exec(`
        CREATE TABLE slack_running_reactions (
          channel_id TEXT NOT NULL,
          thread_ts TEXT NOT NULL,
          retry_ms INTEGER,
          PRIMARY KEY (channel_id, thread_ts)
        );
      `);
    },
  },
  {
    version: 67,
    up(db) {
      db.exec(threadTurnMigration);
      db.exec(turnAnswerMigration);
    },
  },
  {
    version: 68,
    up(db) {
      // One hub thread per (call or chat session, channel): where everything a person said or
      // dispatched for that channel during the session is collected (gateway/conversation-hubs.ts).
      // Returning to a channel in the same session reuses its hub.
      db.exec(`
        CREATE TABLE conversation_hubs (
          session_key TEXT NOT NULL,
          channel_id TEXT NOT NULL,
          thread_key TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          created_ms INTEGER NOT NULL,
          PRIMARY KEY(session_key, channel_id)
        );
        CREATE INDEX idx_conversation_hubs_owner ON conversation_hubs(owner_id, created_ms DESC);
      `);
    },
  },
  {
    version: 69,
    up(db) {
      // A counter every channel_meta write bumps, whichever module or process made it: the
      // daemon's workspace snapshot (config/store.js) is reused until this changes, so a read
      // after any write sees it, without parsing and resolving every conversation per read.
      db.exec(`
        CREATE TABLE channel_meta_version (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          version INTEGER NOT NULL
        );
        INSERT INTO channel_meta_version(id, version) VALUES (1, 0);
        CREATE TRIGGER channel_meta_version_insert AFTER INSERT ON channel_meta
          BEGIN UPDATE channel_meta_version SET version = version + 1 WHERE id = 1; END;
        CREATE TRIGGER channel_meta_version_update AFTER UPDATE ON channel_meta
          BEGIN UPDATE channel_meta_version SET version = version + 1 WHERE id = 1; END;
        CREATE TRIGGER channel_meta_version_delete AFTER DELETE ON channel_meta
          BEGIN UPDATE channel_meta_version SET version = version + 1 WHERE id = 1; END;
      `);
    },
  },
  {
    version: 70,
    up(db) {
      // An Activity session, passkey account and call receipt of a Microsoft Teams or Google
      // Chat account name that account's own chat system instead of the Slack workspace.
      activityBindingMigration(db);
    },
  },
  {
    version: 71,
    up(db) {
      // A pending approval card saved under a gateway tool name retired in 0.7.3 is translated to
      // the call that name stands for now, or closed; an "approve forever" grant of a retired
      // name is removed, never translated (src/db/retired-tool-cards-migration.ts).
      retiredToolCardsMigration(db);
    },
  },
  {
    version: 72,
    up(db) {
      // The messages the gateway posted itself in a Microsoft Teams or Google Chat session (the
      // turn's working message and answer, command replies, question cards), by the session they
      // belong to: what `/delete` may remove where the chat system lets an app remove only its own
      // messages (src/gateway/own-messages-store.ts). Ids only, never text.
      db.exec(`
        CREATE TABLE platform_own_messages (
          conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, session_key TEXT NOT NULL,
          posted_ms INTEGER NOT NULL,
          PRIMARY KEY(conversation_id, message_id)
        );
        CREATE INDEX idx_platform_own_messages_session ON platform_own_messages(conversation_id, session_key, posted_ms);
      `);
    },
  },
  {
    version: 73,
    up(db) {
      // Which status reaction a Slack thread root carries: "running" while the agent works (every
      // row written before this), "pending" once it finished and the thread waits for a person
      // (src/slack/thread-running-reaction.ts).
      db.exec("ALTER TABLE slack_running_reactions ADD COLUMN shown TEXT NOT NULL DEFAULT 'running'");
    },
  },
  {
    version: 74,
    up(db) {
      // The emoji each marker on a Slack thread root was written with, now that an administrator
      // may choose them (src/config/status-reactions.ts): a marker is taken off under the name it
      // went on with, whatever the setting says by then. Rows and threads written before this
      // carry the built-in emoji; '' on a thread means exactly that.
      db.exec(`
        ALTER TABLE slack_running_reactions ADD COLUMN name TEXT NOT NULL DEFAULT '';
        UPDATE slack_running_reactions SET name = CASE shown WHEN 'pending' THEN 'large_orange_circle' WHEN 'running' THEN 'arrow_forward' ELSE '' END;
        ALTER TABLE slack_threads ADD COLUMN done_marker_name TEXT NOT NULL DEFAULT '';
        ALTER TABLE slack_threads ADD COLUMN later_marker_name TEXT NOT NULL DEFAULT '';
      `);
    },
  },
  {
    version: 75,
    up(db) {
      // The skills each engine session was last offered, per grant owner: '' for the shared
      // tiers (organization, conversation, thread), a person's id for their personal grants. A
      // resumed session still remembers a skill from its own history, so the next turn compares
      // this record with what it is granted and tells the session which skills were withdrawn
      // (src/gateway/skills/session-offers.ts). Skill names only, never their contents.
      db.exec(`
        CREATE TABLE session_skill_offers (
          slug TEXT NOT NULL, session_id TEXT NOT NULL, owner TEXT NOT NULL,
          skills TEXT NOT NULL, updated_ms INTEGER NOT NULL,
          PRIMARY KEY(slug, session_id, owner)
        );
        CREATE INDEX idx_session_skill_offers_updated ON session_skill_offers(updated_ms);
      `);
    },
  },
  {
    version: 76,
    up(db) {
      // Departments: named groups of people an organization admin defines, each person a manager
      // or a member of it (src/gateway/departments.ts over departments-store.ts). People are
      // stored by the account id the user records use; linked accounts on other chat systems are
      // resolved when standing is read, never stored here. `data` holds the department's later
      // fields (its skills) as JSON, so they need no migration of their own.
      db.exec(`
        CREATE TABLE departments (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}',
          created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX idx_departments_name ON departments(name COLLATE NOCASE);
        CREATE TABLE department_members (
          department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('manager','member')),
          added_ms INTEGER NOT NULL,
          PRIMARY KEY(department_id, user_id)
        );
        CREATE INDEX idx_department_members_user ON department_members(user_id);
      `);
    },
  },
  {
    version: 77,
    up(db) {
      db.exec(`
        CREATE TABLE direct_connections (
          id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, provider TEXT NOT NULL,
          status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL
        );
        CREATE INDEX idx_direct_connections_owner ON direct_connections(owner_id);
        CREATE TABLE direct_oauth_flows (
          state_hash TEXT PRIMARY KEY, owner_id TEXT NOT NULL, session_id TEXT NOT NULL,
          origin TEXT NOT NULL, expires_ms INTEGER NOT NULL, data TEXT NOT NULL
        );
        CREATE INDEX idx_direct_oauth_expiry ON direct_oauth_flows(expires_ms);
      `);
    },
  },
  {
    version: 78,
    up(db) {
      // The derived memory search index of migration 17 is retired: channel memory is searched by
      // reading its Markdown in process (src/gateway/memory-search.ts), which was already the
      // only source of truth. The table held no state of its own. A build whose SQLite cannot
      // load FTS5 cannot drop an FTS5 table either; there it stays, unused, rather than fail the
      // migration and with it the database open.
      try {
        db.exec("DROP TABLE IF EXISTS channel_memory_fts");
      } catch (error) {
        console.warn("[db] the retired memory search index could not be dropped (left in place):", error?.message || error);
      }
    },
  },
  {
    version: 79,
    up(db) {
      // Activity's "Last message" column: the newest message a person sent the agent in a thread,
      // as a short one-line preview, with the message it came from (a Slack timestamp, or the
      // message's time in the gateway's own index) so an older delivery never replaces a newer
      // one. Empty until the thread's next such message arrives; nothing is read back from history.
      db.exec(`
        ALTER TABLE slack_threads ADD COLUMN last_user_text TEXT NOT NULL DEFAULT '';
        ALTER TABLE slack_threads ADD COLUMN last_user_ts TEXT NOT NULL DEFAULT '';
        ALTER TABLE platform_threads ADD COLUMN last_user_text TEXT NOT NULL DEFAULT '';
        ALTER TABLE platform_threads ADD COLUMN last_user_ms INTEGER NOT NULL DEFAULT 0;
      `);
    },
  },
];
