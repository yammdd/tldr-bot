-- D1 Schema for TL;DR Bot (Cloudflare Workers)
-- Privacy invariant: NO raw Discord chat messages are ever stored in D1.
-- All Discord snowflake IDs are stored as TEXT to preserve 64-bit precision.

CREATE TABLE IF NOT EXISTS vault_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS guild_credentials (
  guild_id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  provider_name TEXT NOT NULL,
  endpoint_host TEXT NOT NULL,
  model TEXT NOT NULL,
  nonce TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  updated_at_iso TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS guild_preferences (
  guild_id TEXT PRIMARY KEY,
  language TEXT NOT NULL DEFAULT 'en',
  updated_at_iso TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS summary_cache (
  cache_key TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  result_json TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_summary_cache_guild
  ON summary_cache (guild_id);

CREATE INDEX IF NOT EXISTS idx_summary_cache_expires
  ON summary_cache (expires_at_ms);

CREATE TABLE IF NOT EXISTS summary_sessions (
  session_id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  embeds_json TEXT NOT NULL,
  meta_json TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_summary_sessions_expires
  ON summary_sessions (expires_at_ms);

CREATE TABLE IF NOT EXISTS ui_sessions (
  session_id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ui_sessions_expires
  ON ui_sessions (expires_at_ms);

CREATE TABLE IF NOT EXISTS guild_role_cache (
  guild_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  bot_top_pos INTEGER NOT NULL,
  bot_top_name TEXT NOT NULL,
  roles_json TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_cooldowns (
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  last_used_ms INTEGER NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);

CREATE TABLE IF NOT EXISTS active_jobs (
  job_id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_active_jobs_guild_expires
  ON active_jobs (guild_id, expires_at_ms);
