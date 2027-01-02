export type SupportedLanguage = "en" | "vi" | "ja" | "ko" | "zh" | "auto";

export interface SummarizeWorkflowParams {
  jobId: string;
  guildId: string;
  channelId: string;
  channelName: string;
  requesterId: string;
  requesterDisplay: string;
  applicationId: string;
  interactionToken: string;
  count?: number;
  sinceMinutes?: number;
  afterMessageId?: string;
  focusQuery?: string;
  imagesOnly?: boolean;
  mode?: "tldr" | "image_ocr";
  targetMessageId?: string;
  scopeTag: string;
  isPrivate: boolean;
  bypassCache: boolean;
}

export interface Env {
  DB: D1Database;
  SUMMARIZE_WORKFLOW: Workflow<SummarizeWorkflowParams>;

  // Required secrets (set via `wrangler secret put` or `.dev.vars`)
  DISCORD_PUBLIC_KEY: string;
  DISCORD_BOT_TOKEN: string;
  DISCORD_APPLICATION_ID: string;
  VAULT_MASTER_KEY: string;

  // Optional non-secret runtime settings (set in wrangler.jsonc vars)
  DEFAULT_LANGUAGE?: string;
  MAX_MESSAGES_HARD_CAP?: string;
  DEFAULT_MESSAGE_COUNT?: string;
  MIN_MESSAGE_COUNT?: string;
  MAX_DAYS_SINCE?: string;
  MAX_SINGLE_MESSAGE_CHARS?: string;
  SINGLE_PASS_TOKEN_THRESHOLD?: string;
  MAP_CHUNK_TARGET_TOKENS?: string;
  MAX_TOTAL_INPUT_TOKENS?: string;
  MAX_PARALLEL_MAP_CALLS?: string;
  CACHE_TTL_SECONDS?: string;
  USER_COOLDOWN_SECONDS?: string;
  MAX_CONCURRENT_PER_GUILD?: string;
  LLM_REQUEST_TIMEOUT_SECONDS?: string;
  SMOKE_TEST_TIMEOUT_SECONDS?: string;
  MAX_VISION_IMAGES?: string;
  ALLOW_LOCAL_ENDPOINTS?: string;
}

export interface Settings {
  defaultLanguage: SupportedLanguage;
  maxMessagesHardCap: number;
  defaultMessageCount: number;
  minMessageCount: number;
  maxDaysSince: number;
  maxSingleMessageChars: number;
  singlePassTokenThreshold: number;
  mapChunkTargetTokens: number;
  maxTotalInputTokens: number;
  maxParallelMapCalls: number;
  cacheTtlSeconds: number;
  userCooldownSeconds: number;
  maxConcurrentPerGuild: number;
  llmRequestTimeoutSeconds: number;
  smokeTestTimeoutSeconds: number;
  maxVisionImages: number;
  allowLocalEndpoints: boolean;
}

const SUPPORTED_LANGUAGES: ReadonlySet<string> = new Set([
  "en",
  "vi",
  "ja",
  "ko",
  "zh",
  "auto",
]);

function parseBool(raw: string | undefined, fallback = false): boolean {
  if (!raw || raw.trim() === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

function parseIntClamped(
  raw: string | undefined,
  fallback: number,
  minVal: number,
  maxVal: number
): number {
  if (!raw || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minVal, Math.min(maxVal, parsed));
}

export function loadSettings(env: Env): Settings {
  const rawLang = (env.DEFAULT_LANGUAGE ?? "en").trim().toLowerCase();
  const defaultLanguage = (
    SUPPORTED_LANGUAGES.has(rawLang) ? rawLang : "en"
  ) as SupportedLanguage;

  const maxMessagesHardCap = parseIntClamped(
    env.MAX_MESSAGES_HARD_CAP,
    1500,
    50,
    2000
  );
  const defaultMessageCount = parseIntClamped(
    env.DEFAULT_MESSAGE_COUNT,
    100,
    5,
    maxMessagesHardCap
  );
  const minMessageCount = parseIntClamped(
    env.MIN_MESSAGE_COUNT,
    5,
    1,
    Math.min(50, defaultMessageCount)
  );

  return {
    defaultLanguage,
    maxMessagesHardCap,
    defaultMessageCount,
    minMessageCount,
    maxDaysSince: parseIntClamped(env.MAX_DAYS_SINCE, 7, 1, 14),
    maxSingleMessageChars: parseIntClamped(
      env.MAX_SINGLE_MESSAGE_CHARS,
      800,
      200,
      4000
    ),
    singlePassTokenThreshold: parseIntClamped(
      env.SINGLE_PASS_TOKEN_THRESHOLD,
      28000,
      4000,
      120000
    ),
    mapChunkTargetTokens: parseIntClamped(
      env.MAP_CHUNK_TARGET_TOKENS,
      18000,
      4000,
      60000
    ),
    maxTotalInputTokens: parseIntClamped(
      env.MAX_TOTAL_INPUT_TOKENS,
      100000,
      10000,
      300000
    ),
    maxParallelMapCalls: parseIntClamped(env.MAX_PARALLEL_MAP_CALLS, 3, 1, 6),
    cacheTtlSeconds: parseIntClamped(env.CACHE_TTL_SECONDS, 180, 0, 3600),
    userCooldownSeconds: parseIntClamped(env.USER_COOLDOWN_SECONDS, 10, 0, 120),
    maxConcurrentPerGuild: parseIntClamped(
      env.MAX_CONCURRENT_PER_GUILD,
      2,
      1,
      10
    ),
    llmRequestTimeoutSeconds: parseIntClamped(
      env.LLM_REQUEST_TIMEOUT_SECONDS,
      60,
      15,
      180
    ),
    smokeTestTimeoutSeconds: parseIntClamped(
      env.SMOKE_TEST_TIMEOUT_SECONDS,
      15,
      5,
      45
    ),
    maxVisionImages: parseIntClamped(env.MAX_VISION_IMAGES, 10, 0, 12),
    allowLocalEndpoints: parseBool(env.ALLOW_LOCAL_ENDPOINTS, false),
  };
}
