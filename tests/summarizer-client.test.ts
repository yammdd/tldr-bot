import { afterEach, describe, expect, it, vi } from "vitest";
import { parseSinceDuration } from "../src/discord/fetcher";
import {
  filterAndRankChatModels,
  UnifiedLLMClient,
} from "../src/llm/client";
import {
  parseAndValidateSingleMessageSummary,
  parseAndValidateSummary,
} from "../src/llm/summarizer";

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

  it("validates imageSummaries ref_ids, neutralizes mentions, caps entries, and preserves vision metadata", () => {
    const raw = JSON.stringify({
      overview: "Shared screenshots",
      topics: [],
      decisions: [],
      action_items: [],
      open_questions: [],
      highlights: [],
      image_summaries: [
        {
          label: "Error @everyone",
          shared_by: "Alice @here",
          summary: "Shows crash @everyone in prod",
          extracted_text: "Error 500 notify @here",
          ref_id: "#2",
        },
        {
          label: "",
          shared_by: "Bob",
          summary: "Diagram with bad ref",
          extracted_text: "",
          ref_id: 999,
        },
        {
          label: "Empty entry",
          shared_by: "Carol",
          summary: "   ",
          extracted_text: "",
          ref_id: 1,
        },
      ],
    });

    const result = parseAndValidateSummary(raw, {
      validRefIds: new Set([1, 2]),
      strategy: "single_pass",
      chunksUsed: 1,
      inputTokensEstimated: 120,
      apiPromptTokens: 100,
      apiCompletionTokens: 60,
      elapsedSeconds: 0.9,
      wasTokenCapped: false,
      keptRawMessages: 2,
      totalRawMessages: 2,
      modelUsed: "gpt-4o-mini",
      imagesAnalyzed: 2,
      visionFallback: false,
    });

    expect(result.imagesAnalyzed).toBe(2);
    expect(result.visionFallback).toBe(false);
    expect(result.imageSummaries).toHaveLength(2);
    expect(result.imageSummaries?.[0]).toEqual({
      label: "Error @\u200beveryone",
      sharedBy: "Alice @\u200bhere",
      summary: "Shows crash @\u200beveryone in prod",
      extractedText: "Error 500 notify @\u200bhere",
      refId: 2,
    });
    expect(result.imageSummaries?.[1]).toEqual({
      label: "Image",
      sharedBy: "Bob",
      summary: "Diagram with bad ref",
      extractedText: "",
      refId: null,
    });

    const fallback = parseAndValidateSummary("not valid json @everyone", {
      validRefIds: new Set([1]),
      strategy: "single_pass",
      chunksUsed: 1,
      inputTokensEstimated: 50,
      apiPromptTokens: 40,
      apiCompletionTokens: 10,
      elapsedSeconds: 0.4,
      wasTokenCapped: false,
      keptRawMessages: 1,
      totalRawMessages: 1,
      modelUsed: "deepseek-chat",
      imagesAnalyzed: 1,
      visionFallback: true,
    });
    expect(fallback.imageSummaries).toEqual([]);
    expect(fallback.imagesAnalyzed).toBe(1);
    expect(fallback.visionFallback).toBe(true);
    expect(fallback.rawFallbackMarkdown).toContain("@\u200beveryone");
  });
});

describe("parseAndValidateSingleMessageSummary", () => {
  it("parses fenced JSON with key_points, action_items, images, mention neutralization, fallback keys, and non-JSON", () => {
    const raw = `<think>checking text</think>
\`\`\`json
{
  "overview": "Build failure screenshot for @everyone",
  "key_points": ["Notify <@&123456789012345678>", "CI step exited with code 1"],
  "action_items": ["Pin missing module for @here"],
  "images": [
    {
      "label": "build.png",
      "summary": "CI job failed on @here step",
      "extracted_text": "ERR_MODULE_NOT_FOUND @everyone"
    },
    {
      "label": "",
      "summary": "",
      "extracted_text": "PORT=8787"
    },
    {
      "label": "Blank",
      "summary": "",
      "extracted_text": "   "
    }
  ]
}
\`\`\``;

    const parsed = parseAndValidateSingleMessageSummary(raw, {
      imagesAnalyzed: 2,
      visionFallback: false,
      elapsedSeconds: 1.4,
      modelUsed: "gemini-2.5-flash",
    });

    expect(parsed.rawFallbackMarkdown).toBeNull();
    expect(parsed.overview).toBe("Build failure screenshot for @\u200beveryone");
    expect(parsed.keyPoints).toEqual([
      "Notify @\u200brole",
      "CI step exited with code 1",
    ]);
    expect(parsed.actionItems).toEqual(["Pin missing module for @\u200bhere"]);
    expect(parsed.images).toEqual([
      {
        label: "build.png",
        summary: "CI job failed on @\u200bhere step",
        extractedText: "ERR_MODULE_NOT_FOUND @\u200beveryone",
      },
      {
        label: "Image 2",
        summary: "",
        extractedText: "PORT=8787",
      },
    ]);
    expect(parsed.imagesAnalyzed).toBe(2);
    expect(parsed.visionFallback).toBe(false);

    const altKey = parseAndValidateSingleMessageSummary(
      JSON.stringify({
        overview: "Alt schema",
        image_summaries: [
          { label: "clip.png", summary: "Chart", extracted_text: "Q4: 99%" },
        ],
      }),
      {
        imagesAnalyzed: 1,
        visionFallback: false,
        elapsedSeconds: 0.5,
        modelUsed: "gpt-4o-mini",
      }
    );
    expect(altKey.images).toHaveLength(1);
    expect(altKey.images[0]?.extractedText).toBe("Q4: 99%");

    const rawFallback = parseAndValidateSingleMessageSummary(
      "<think>hmm</think>Plain summary mentioning @here and <@&987654321012345678>",
      {
        imagesAnalyzed: 1,
        visionFallback: false,
        elapsedSeconds: 0.6,
        modelUsed: "gpt-4o-mini",
      }
    );
    expect(rawFallback.keyPoints).toEqual([]);
    expect(rawFallback.actionItems).toEqual([]);
    expect(rawFallback.images).toEqual([]);
    expect(rawFallback.rawFallbackMarkdown).toBe(
      "Plain summary mentioning @\u200bhere and @\u200brole"
    );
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
