export interface TopicItem {
  readonly title: string;
  readonly speakers: readonly string[];
  readonly summary: string;
  readonly status: "decided" | "open" | "resolved" | "info";
  readonly refIds: readonly number[];
}

export interface ActionItem {
  readonly owner: string;
  readonly task: string;
  readonly refId: number | null;
}

export interface HighlightItem {
  readonly label: string;
  readonly sharedBy: string;
  readonly refId: number | null;
}

export interface SummaryResult {
  readonly overview: string;
  readonly topics: readonly TopicItem[];
  readonly decisions: readonly string[];
  readonly actionItems: readonly ActionItem[];
  readonly openQuestions: readonly string[];
  readonly highlights: readonly HighlightItem[];
  readonly rawFallbackMarkdown: string | null;
  readonly strategy: "single_pass" | "map_reduce";
  readonly chunksUsed: number;
  readonly inputTokensEstimated: number;
  readonly apiPromptTokens: number;
  readonly apiCompletionTokens: number;
  readonly elapsedSeconds: number;
  readonly wasTokenCapped: boolean;
  readonly keptRawMessages: number;
  readonly totalRawMessages: number;
  readonly modelUsed: string;
}

const THINK_BLOCK_RE = /<think>[\s\S]*?<\/think>/gi;
const CODE_FENCE_RE = /```(?:json)?\s*([\s\S]*?)\s*```/i;
const MASS_MENTION_RE = /@(everyone|here)\b/gi;
const ALLOWED_STATUSES: ReadonlySet<string> = new Set([
  "decided",
  "open",
  "resolved",
  "info",
]);

export function neutralizeMentions(text: string): string {
  return text.replace(MASS_MENTION_RE, (_m, target: string) => `@\u200b${target}`);
}

export function stripThinkTags(text: string): string {
  return text.replace(THINK_BLOCK_RE, "").trim();
}

export function extractJsonObject(
  rawText: string
): Record<string, unknown> | null {
  const cleaned = stripThinkTags(rawText);
  if (!cleaned) return null;

  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try next strategy.
    }
    return null;
  };

  const direct = tryParse(cleaned);
  if (direct) return direct;

  const fenceMatch = CODE_FENCE_RE.exec(cleaned);
  if (fenceMatch?.[1]) {
    const fenced = tryParse(fenceMatch[1].trim());
    if (fenced) return fenced;
  }

  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start !== -1 && end > start) {
    return tryParse(cleaned.slice(start, end + 1));
  }
  return null;
}

function cleanStr(value: unknown, maxLen = 1200): string {
  if (typeof value !== "string") return "";
  return neutralizeMentions(value.trim()).slice(0, maxLen);
}

function cleanRefIds(
  rawIds: unknown,
  validRefIds: ReadonlySet<number>,
  limit = 3
): number[] {
  if (!Array.isArray(rawIds)) return [];
  const cleaned: number[] = [];
  const seen = new Set<number>();
  for (const item of rawIds) {
    const num = Number.parseInt(String(item).replace(/^#/, ""), 10);
    if (!Number.isFinite(num)) continue;
    if (validRefIds.has(num) && !seen.has(num)) {
      seen.add(num);
      cleaned.push(num);
      if (cleaned.length >= limit) break;
    }
  }
  return cleaned;
}

function cleanSingleRef(
  rawId: unknown,
  validRefIds: ReadonlySet<number>
): number | null {
  if (rawId === null || rawId === undefined) return null;
  const num = Number.parseInt(String(rawId).replace(/^#/, ""), 10);
  if (!Number.isFinite(num)) return null;
  return validRefIds.has(num) ? num : null;
}

export interface ParseSummaryMeta {
  validRefIds: ReadonlySet<number>;
  strategy: "single_pass" | "map_reduce";
  chunksUsed: number;
  inputTokensEstimated: number;
  apiPromptTokens: number;
  apiCompletionTokens: number;
  elapsedSeconds: number;
  wasTokenCapped: boolean;
  keptRawMessages: number;
  totalRawMessages: number;
  modelUsed: string;
}

export function parseAndValidateSummary(
  rawContent: string,
  meta: ParseSummaryMeta
): SummaryResult {
  const data = extractJsonObject(rawContent);
  if (!data) {
    return {
      overview: "",
      topics: [],
      decisions: [],
      actionItems: [],
      openQuestions: [],
      highlights: [],
      rawFallbackMarkdown: neutralizeMentions(stripThinkTags(rawContent)).slice(
        0,
        3800
      ),
      strategy: meta.strategy,
      chunksUsed: meta.chunksUsed,
      inputTokensEstimated: meta.inputTokensEstimated,
      apiPromptTokens: meta.apiPromptTokens,
      apiCompletionTokens: meta.apiCompletionTokens,
      elapsedSeconds: meta.elapsedSeconds,
      wasTokenCapped: meta.wasTokenCapped,
      keptRawMessages: meta.keptRawMessages,
      totalRawMessages: meta.totalRawMessages,
      modelUsed: meta.modelUsed,
    };
  }

  const overview = cleanStr(data.overview, 400);

  const topics: TopicItem[] = [];
  if (Array.isArray(data.topics)) {
    for (const rawTopic of data.topics) {
      if (!rawTopic || typeof rawTopic !== "object") continue;
      const t = rawTopic as Record<string, unknown>;
      const title = cleanStr(t.title, 120);
      const summary = cleanStr(t.summary, 900);
      if (!title && !summary) continue;
      const speakers = Array.isArray(t.speakers)
        ? t.speakers
            .filter((s): s is string => typeof s === "string" && !!s.trim())
            .map((s) => cleanStr(s, 60))
            .slice(0, 10)
        : [];
      const rawStatus = String(t.status ?? "info").trim().toLowerCase();
      const status = (
        ALLOWED_STATUSES.has(rawStatus) ? rawStatus : "info"
      ) as TopicItem["status"];
      topics.push({
        title: title || "Topic",
        speakers,
        summary,
        status,
        refIds: cleanRefIds(t.ref_ids, meta.validRefIds, 3),
      });
    }
  }

  const decisions = Array.isArray(data.decisions)
    ? data.decisions
        .filter((d): d is string => typeof d === "string" && !!d.trim())
        .map((d) => cleanStr(d, 350))
        .slice(0, 10)
    : [];

  const actionItems: ActionItem[] = [];
  if (Array.isArray(data.action_items)) {
    for (const rawAct of data.action_items) {
      if (!rawAct || typeof rawAct !== "object") continue;
      const a = rawAct as Record<string, unknown>;
      const task = cleanStr(a.task, 350);
      if (!task) continue;
      actionItems.push({
        owner: cleanStr(a.owner, 80),
        task,
        refId: cleanSingleRef(a.ref_id, meta.validRefIds),
      });
    }
  }

  const openQuestions = Array.isArray(data.open_questions)
    ? data.open_questions
        .filter((q): q is string => typeof q === "string" && !!q.trim())
        .map((q) => cleanStr(q, 350))
        .slice(0, 8)
    : [];

  const highlights: HighlightItem[] = [];
  if (Array.isArray(data.highlights)) {
    for (const rawHl of data.highlights) {
      if (!rawHl || typeof rawHl !== "object") continue;
      const h = rawHl as Record<string, unknown>;
      const label = cleanStr(h.label, 240);
      if (!label) continue;
      highlights.push({
        label,
        sharedBy: cleanStr(h.shared_by, 80),
        refId: cleanSingleRef(h.ref_id, meta.validRefIds),
      });
    }
  }

  return {
    overview,
    topics: topics.slice(0, 10),
    decisions,
    actionItems: actionItems.slice(0, 10),
    openQuestions,
    highlights: highlights.slice(0, 8),
    rawFallbackMarkdown: null,
    strategy: meta.strategy,
    chunksUsed: meta.chunksUsed,
    inputTokensEstimated: meta.inputTokensEstimated,
    apiPromptTokens: meta.apiPromptTokens,
    apiCompletionTokens: meta.apiCompletionTokens,
    elapsedSeconds: meta.elapsedSeconds,
    wasTokenCapped: meta.wasTokenCapped,
    keptRawMessages: meta.keptRawMessages,
    totalRawMessages: meta.totalRawMessages,
    modelUsed: meta.modelUsed,
  };
}
