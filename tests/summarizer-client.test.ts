import { afterEach, describe, expect, it, vi } from "vitest";
import { parseSinceDuration } from "../src/discord/fetcher";
import {
  filterAndRankChatModels,
  UnifiedLLMClient,
} from "../src/llm/client";
import { parseAndValidateSummary } from "../src/llm/summarizer";

describe("parseAndValidateSummary", () => {
  it("strips <think> blocks, extracts fenced JSON, validates ref_ids, and neutralizes mass pings", () => {
    const raw = `<think>internal reasoning</think>
\`\`\`json
{
  "overview": "Ping @everyone about release",
  "topics": [
    {
      "title": "Launch plan",
      "speakers": ["Alice"],
      "summary": "Confirmed @here deploy",
      "status": "decided",
      "ref_ids": [1, 999, "#2"]
    }
  ],
  "decisions": ["Ship Friday"],
  "action_items": [{"owner": "Alice", "task": "Tag v2", "ref_id": 2}],
  "open_questions": [],
  "highlights": [{"label": "Spec", "shared_by": "Bob", "ref_id": 888}]
}
\`\`\``;

    const result = parseAndValidateSummary(raw, {
      validRefIds: new Set([1, 2]),
      strategy: "single_pass",
      chunksUsed: 1,
      inputTokensEstimated: 200,
      apiPromptTokens: 180,
      apiCompletionTokens: 90,
      elapsedSeconds: 1.2,
      wasTokenCapped: false,
      keptRawMessages: 5,
      totalRawMessages: 5,
      modelUsed: "gemini-2.5-flash",
    });

    expect(result.overview).toContain("@\u200beveryone");
    expect(result.topics[0]?.summary).toContain("@\u200bhere");
    expect(result.topics[0]?.refIds).toEqual([1, 2]);
    expect(result.highlights[0]?.refId).toBeNull();
  });
});

describe("filterAndRankChatModels & parseSinceDuration", () => {
  it("filters non-chat models and pins current model first", () => {
    const ranked = filterAndRankChatModels(
      [
        "models/text-embedding-004",
        "dall-e-3",
        "gpt-4o-mini",
        "models/gemini-2.5-flash",
        "custom-model",
      ],
      "custom-model"
    );
    expect(ranked[0]).toBe("custom-model");
    expect(ranked).toContain("gemini-2.5-flash");
    expect(ranked).not.toContain("text-embedding-004");
    expect(ranked).not.toContain("dall-e-3");
  });

  it("parses valid durations and rejects invalid strings", () => {
    expect(parseSinceDuration("30m")).toBe(30);
    expect(parseSinceDuration("1h30m")).toBe(90);
    expect(parseSinceDuration("3d")).toBe(4320);
    expect(parseSinceDuration("today")).toBeGreaterThanOrEqual(30);
    expect(parseSinceDuration("2m")).toBeNull();
    expect(parseSinceDuration("10d", 7)).toBeNull();
    expect(parseSinceDuration("2h garbage")).toBeNull();
  });
});

describe("UnifiedLLMClient fallbacks", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("degrades HTTP 400 max_tokens/response_format and falls back to SSE streaming on empty body", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { message: "Unsupported response_format" } }),
          { status: 400 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ choices: [{ message: { content: "" }, finish_reason: "stop" }] }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          'data: {"choices":[{"delta":{"content":"{\\"overview\\":\\"ok\\"}"}}]}\n\ndata: [DONE]\n',
          { status: 200 }
        )
      );

    const client = new UnifiedLLMClient({ requestTimeoutSeconds: 15 });
    const res = await client.completeChat(
      {
        providerId: "openai",
        providerName: "OpenAI",
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-5-mini",
        apiKey: "sk-testkey1234567890",
        updatedAtIso: "2026-01-01T00:00:00Z",
      },
      [{ role: "user", content: "Summarize" }],
      { jsonMode: true }
    );

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(res.content).toBe('{"overview":"ok"}');
  });
});
