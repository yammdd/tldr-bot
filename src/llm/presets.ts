import type { Settings } from "../env";

export interface ProviderPreset {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly defaultBaseUrl: string;
  readonly defaultModel: string;
  readonly isCustom?: boolean;
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "gemini",
    name: "Google Gemini",
    description: "1M context window, fast for 500 to 1,500 message threads",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModel: "gemini-2.5-flash",
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    description: "Low cost, strong Vietnamese and multilingual synthesis",
    defaultBaseUrl: "https://api.deepseek.com",
    defaultModel: "deepseek-chat",
  },
  {
    id: "openai",
    name: "OpenAI",
    description: "Reliable structured JSON output (gpt-4o-mini / gpt-5-mini)",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
  },
  {
    id: "claude",
    name: "Anthropic Claude",
    description: "High faithfulness via official OpenAI-compatible endpoint",
    defaultBaseUrl: "https://api.anthropic.com/v1",
    defaultModel: "claude-haiku-4-5",
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    description:
      "Single API key routing to Gemini, Claude, GPT, DeepSeek, Llama",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "google/gemini-2.5-flash",
  },
  {
    id: "groq",
    name: "Groq",
    description: "Low-latency inference with Llama 3.3",
    defaultBaseUrl: "https://api.groq.com/openai/v1",
    defaultModel: "llama-3.3-70b-versatile",
  },
  {
    id: "custom",
    name: "Custom Endpoint",
    description: "Any OpenAI-compatible Base URL (LiteLLM, vLLM, gateway)",
    defaultBaseUrl: "https://",
    defaultModel: "gpt-4o-mini",
    isCustom: true,
  },
];

const PRESET_BY_ID: ReadonlyMap<string, ProviderPreset> = new Map(
  PROVIDER_PRESETS.map((p) => [p.id, p])
);

export function getPreset(providerId: string): ProviderPreset {
  return (
    PRESET_BY_ID.get(providerId) ??
    PRESET_BY_ID.get("custom") ??
    PROVIDER_PRESETS[PROVIDER_PRESETS.length - 1]!
  );
}

const MODEL_CONTEXT_HINTS: readonly (readonly [string, number])[] = [
  ["gemini", 1_000_000],
  ["claude", 200_000],
  ["gpt-5", 200_000],
  ["gpt-4.1", 1_000_000],
  ["gpt-4o", 128_000],
  ["o1", 128_000],
  ["o3", 200_000],
  ["o4", 200_000],
  ["deepseek", 64_000],
  ["llama-3.3", 128_000],
  ["llama-3.1", 128_000],
  ["qwen", 64_000],
  ["mistral-large", 128_000],
  ["gpt-4-turbo", 128_000],
  ["gpt-3.5", 16_000],
];

export function estimateModelContextWindow(modelName: string): number {
  const lowered = (modelName ?? "").trim().toLowerCase();
  for (const [needle, ctx] of MODEL_CONTEXT_HINTS) {
    if (lowered.includes(needle)) return ctx;
  }
  return 32_000;
}

export interface ContextThresholds {
  readonly modelContextWindow: number;
  readonly singlePassLimit: number;
  readonly chunkTargetTokens: number;
  readonly maxTotalInputTokens: number;
}

export function computeContextThresholds(
  modelName: string,
  settings: Pick<
    Settings,
    | "singlePassTokenThreshold"
    | "mapChunkTargetTokens"
    | "maxTotalInputTokens"
  >
): ContextThresholds {
  const modelContextWindow = estimateModelContextWindow(modelName);
  const safePerCallCap = Math.max(
    4_000,
    Math.floor(modelContextWindow * 0.65) - 4_000
  );
  const singlePassLimit = Math.min(
    settings.singlePassTokenThreshold,
    safePerCallCap
  );
  const chunkTargetTokens = Math.min(
    settings.mapChunkTargetTokens,
    Math.max(3_500, Math.floor(safePerCallCap * 0.75)),
    singlePassLimit
  );
  return {
    modelContextWindow,
    singlePassLimit,
    chunkTargetTokens,
    maxTotalInputTokens: settings.maxTotalInputTokens,
  };
}
