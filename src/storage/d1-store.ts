import type { SupportedLanguage } from "../env";
import { getLanguageSpec, type LanguageSpec } from "../i18n";

export interface GuildRoleCacheRecord {
  readonly ownerId: string;
  readonly botTopPos: number;
  readonly botTopName: string;
  readonly rolePositions: Record<string, number>;
  readonly expiresAtMs: number;
}

export interface SummarySessionRecord {
  readonly sessionId: string;
  readonly guildId: string;
  readonly embedsJson: string;
  readonly metaJson: string;
  readonly expiresAtMs: number;
}

export interface UiSessionRecord {
  readonly sessionId: string;
  readonly guildId: string;
  readonly kind: string;
  readonly payloadJson: string;
  readonly expiresAtMs: number;
}

/**
 * Parameterized D1 storage layer for non-secret guild preferences,
 * bounded ephemeral caches, UI session payloads, cooldowns, and job leases.
 * Privacy invariant: raw Discord chat messages are never persisted here.
 */
export class D1Store {
  private readonly db: D1Database;

  constructor(db: D1Database) {
    this.db = db;
  }

  async getLanguage(
    guildId: string | null | undefined,
    defaultLanguage: SupportedLanguage = "en"
  ): Promise<SupportedLanguage> {
    if (!guildId) return defaultLanguage;
    const row = await this.db
      .prepare("SELECT language FROM guild_preferences WHERE guild_id = ?")
      .bind(guildId)
      .first<{ language: string }>();
    if (!row) return defaultLanguage;
    return getLanguageSpec(row.language, defaultLanguage).code;
  }

  async setLanguage(
    guildId: string,
    languageCode: string,
    defaultLanguage: SupportedLanguage = "en"
  ): Promise<LanguageSpec> {
    const spec = getLanguageSpec(languageCode, defaultLanguage);
    const updatedAtIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    await this.db
      .prepare(
        `INSERT INTO guild_preferences (guild_id, language, updated_at_iso)
         VALUES (?, ?, ?)
         ON CONFLICT(guild_id) DO UPDATE SET
           language = excluded.language,
           updated_at_iso = excluded.updated_at_iso`
      )
      .bind(guildId, spec.code, updatedAtIso)
      .run();
    return spec;
  }

  async getCachedSummary<T>(cacheKey: string): Promise<T | null> {
    const now = Date.now();
    const row = await this.db
      .prepare(
        "SELECT result_json, expires_at_ms FROM summary_cache WHERE cache_key = ?"
      )
      .bind(cacheKey)
      .first<{ result_json: string; expires_at_ms: number }>();
    if (!row || row.expires_at_ms <= now) return null;
    try {
      return JSON.parse(row.result_json) as T;
    } catch {
      return null;
    }
  }

  async setCachedSummary(
    cacheKey: string,
    guildId: string,
    result: unknown,
    ttlSeconds: number
  ): Promise<void> {
    if (ttlSeconds <= 0) return;
    const now = Date.now();
    const expiresAtMs = now + ttlSeconds * 1000;
    await this.db.batch([
      this.db
        .prepare("DELETE FROM summary_cache WHERE expires_at_ms <= ?")
        .bind(now),
      this.db
        .prepare(
          `INSERT INTO summary_cache (cache_key, guild_id, result_json, expires_at_ms)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(cache_key) DO UPDATE SET
             guild_id = excluded.guild_id,
             result_json = excluded.result_json,
             expires_at_ms = excluded.expires_at_ms`
        )
        .bind(cacheKey, guildId, JSON.stringify(result), expiresAtMs),
    ]);
  }

  async clearGuildCache(guildId: string): Promise<void> {
    await this.db
      .prepare("DELETE FROM summary_cache WHERE guild_id = ?")
      .bind(guildId)
      .run();
  }

  async saveSummarySession(
    sessionId: string,
    guildId: string,
    embeds: unknown,
    meta: unknown,
    ttlSeconds = 900
  ): Promise<void> {
    const now = Date.now();
    const expiresAtMs = now + ttlSeconds * 1000;
    await this.db.batch([
      this.db
        .prepare("DELETE FROM summary_sessions WHERE expires_at_ms <= ?")
        .bind(now),
      this.db
        .prepare(
          `INSERT INTO summary_sessions (session_id, guild_id, embeds_json, meta_json, expires_at_ms)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             embeds_json = excluded.embeds_json,
             meta_json = excluded.meta_json,
             expires_at_ms = excluded.expires_at_ms`
        )
        .bind(
          sessionId,
          guildId,
          JSON.stringify(embeds),
          JSON.stringify(meta),
          expiresAtMs
        ),
    ]);
  }

  async getSummarySession(
    sessionId: string
  ): Promise<SummarySessionRecord | null> {
    const now = Date.now();
    const row = await this.db
      .prepare(
        `SELECT session_id, guild_id, embeds_json, meta_json, expires_at_ms
         FROM summary_sessions WHERE session_id = ?`
      )
      .bind(sessionId)
      .first<{
        session_id: string;
        guild_id: string;
        embeds_json: string;
        meta_json: string;
        expires_at_ms: number;
      }>();
    if (!row || row.expires_at_ms <= now) return null;
    return {
      sessionId: row.session_id,
      guildId: row.guild_id,
      embedsJson: row.embeds_json,
      metaJson: row.meta_json,
      expiresAtMs: row.expires_at_ms,
    };
  }

  async saveUiSession(
    sessionId: string,
    guildId: string,
    kind: string,
    payload: unknown,
    ttlSeconds = 300
  ): Promise<void> {
    const now = Date.now();
    const expiresAtMs = now + ttlSeconds * 1000;
    await this.db.batch([
      this.db
        .prepare("DELETE FROM ui_sessions WHERE expires_at_ms <= ?")
        .bind(now),
      this.db
        .prepare(
          `INSERT INTO ui_sessions (session_id, guild_id, kind, payload_json, expires_at_ms)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             kind = excluded.kind,
             payload_json = excluded.payload_json,
             expires_at_ms = excluded.expires_at_ms`
        )
        .bind(sessionId, guildId, kind, JSON.stringify(payload), expiresAtMs),
    ]);
  }

  async getUiSession(sessionId: string): Promise<UiSessionRecord | null> {
    const now = Date.now();
    const row = await this.db
      .prepare(
        `SELECT session_id, guild_id, kind, payload_json, expires_at_ms
         FROM ui_sessions WHERE session_id = ?`
      )
      .bind(sessionId)
      .first<{
        session_id: string;
        guild_id: string;
        kind: string;
        payload_json: string;
        expires_at_ms: number;
      }>();
    if (!row || row.expires_at_ms <= now) return null;
    return {
      sessionId: row.session_id,
      guildId: row.guild_id,
      kind: row.kind,
      payloadJson: row.payload_json,
      expiresAtMs: row.expires_at_ms,
    };
  }

  async getGuildRoleCache(
    guildId: string
  ): Promise<GuildRoleCacheRecord | null> {
    const now = Date.now();
    const row = await this.db
      .prepare(
        `SELECT owner_id, bot_top_pos, bot_top_name, roles_json, expires_at_ms
         FROM guild_role_cache WHERE guild_id = ?`
      )
      .bind(guildId)
      .first<{
        owner_id: string;
        bot_top_pos: number;
        bot_top_name: string;
        roles_json: string;
        expires_at_ms: number;
      }>();
    if (!row || row.expires_at_ms <= now) return null;
    try {
      return {
        ownerId: row.owner_id,
        botTopPos: row.bot_top_pos,
        botTopName: row.bot_top_name,
        rolePositions: JSON.parse(row.roles_json) as Record<string, number>,
        expiresAtMs: row.expires_at_ms,
      };
    } catch {
      return null;
    }
  }

  async setGuildRoleCache(
    guildId: string,
    data: Omit<GuildRoleCacheRecord, "expiresAtMs">,
    ttlSeconds = 60
  ): Promise<void> {
    const expiresAtMs = Date.now() + ttlSeconds * 1000;
    await this.db
      .prepare(
        `INSERT INTO guild_role_cache (guild_id, owner_id, bot_top_pos, bot_top_name, roles_json, expires_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(guild_id) DO UPDATE SET
           owner_id = excluded.owner_id,
           bot_top_pos = excluded.bot_top_pos,
           bot_top_name = excluded.bot_top_name,
           roles_json = excluded.roles_json,
           expires_at_ms = excluded.expires_at_ms`
      )
      .bind(
        guildId,
        data.ownerId,
        data.botTopPos,
        data.botTopName,
        JSON.stringify(data.rolePositions),
        expiresAtMs
      )
      .run();
  }

  async checkCooldownRemaining(
    guildId: string,
    userId: string,
    cooldownSeconds: number
  ): Promise<number> {
    if (cooldownSeconds <= 0) return 0;
    const row = await this.db
      .prepare(
        "SELECT last_used_ms FROM user_cooldowns WHERE guild_id = ? AND user_id = ?"
      )
      .bind(guildId, userId)
      .first<{ last_used_ms: number }>();
    if (!row) return 0;
    const elapsedSec = (Date.now() - row.last_used_ms) / 1000;
    return elapsedSec < cooldownSeconds ? cooldownSeconds - elapsedSec : 0;
  }

  async touchCooldown(guildId: string, userId: string): Promise<void> {
    const now = Date.now();
    await this.db
      .prepare(
        `INSERT INTO user_cooldowns (guild_id, user_id, last_used_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(guild_id, user_id) DO UPDATE SET
           last_used_ms = excluded.last_used_ms`
      )
      .bind(guildId, userId, now)
      .run();
  }

  async tryAcquireGuildJob(
    jobId: string,
    guildId: string,
    maxPerGuild: number,
    leaseSeconds = 300
  ): Promise<boolean> {
    const now = Date.now();
    const expiresAtMs = now + leaseSeconds * 1000;
    await this.db
      .prepare("DELETE FROM active_jobs WHERE expires_at_ms <= ?")
      .bind(now)
      .run();

    const countRow = await this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM active_jobs WHERE guild_id = ? AND expires_at_ms > ?"
      )
      .bind(guildId, now)
      .first<{ cnt: number }>();
    if ((countRow?.cnt ?? 0) >= maxPerGuild) {
      return false;
    }

    await this.db
      .prepare(
        `INSERT INTO active_jobs (job_id, guild_id, expires_at_ms)
         VALUES (?, ?, ?)`
      )
      .bind(jobId, guildId, expiresAtMs)
      .run();
    return true;
  }

  async releaseGuildJob(jobId: string): Promise<void> {
    await this.db
      .prepare("DELETE FROM active_jobs WHERE job_id = ?")
      .bind(jobId)
      .run();
  }
}

export function makeSummaryCacheKey(params: {
  guildId: string;
  channelId: string;
  latestMessageId: string;
  scopeTag: string;
  languageCode: string;
  focusQuery?: string;
  modelId: string;
}): string {
  const normFocus = (params.focusQuery ?? "").trim().toLowerCase();
  return [
    params.guildId,
    params.channelId,
    params.latestMessageId,
    params.scopeTag,
    params.languageCode,
    params.modelId,
    normFocus,
  ].join(":");
}
