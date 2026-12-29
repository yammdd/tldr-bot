import { describe, expect, it } from "vitest";
import { buildSummaryEmbeds, COLOR_INK_SLATE, COLOR_TERRACOTTA } from "../src/discord/ui-summary";
import { UI_STRINGS } from "../src/i18n";

describe("UI copy hygiene", () => {
  it("contains zero exclamation marks, em/en-dashes, or third-party AI brand copy", () => {
    for (const [key, value] of Object.entries(UI_STRINGS)) {
      expect(value, `Exclamation mark in ${key}`).not.toContain("!");
      expect(value, `Em-dash in ${key}`).not.toContain("\u2014");
      expect(value, `En-dash in ${key}`).not.toContain("\u2013");
      expect(value.toLowerCase(), `Brand copy in ${key}`).not.toContain(
        "meta ai"
      );
    }
  });
});

describe("buildSummaryEmbeds privacy and pagination", () => {
  const baseConv = {
    turns: [{ refId: 1, textLine: "[#1 10:00] Alice: hello", rawMsgCount: 1, isSessionBreak: false }],
    refToJumpUrl: { 1: "https://discord.com/channels/1/2/3" },
    validRefIds: [1],
    participants: [{ userId: "1", displayName: "Alice", messageCount: 1 }],
    participantsSummary: "Alice (1 msgs)",
    requesterMentions: [
      {
        refId: 1,
        messageId: "3",
        authorName: "Alice",
        timestampHhmm: "10:00",
        snippet: "Can you review this?",
        jumpUrl: "https://discord.com/channels/1/2/3",
      },
    ],
    mediaCandidates: [],
    rawMessageCount: 1,
    keptMessageCount: 1,
    timeRangeLabel: "10:00 - 10:05 UTC",
  };

  const baseResult = {
    overview: "Quick check-in",
    topics: [
      {
        title: "Review request",
        speakers: ["Alice"],
        summary: "Alice asked for feedback.",
        status: "open" as const,
        refIds: [1],
      },
    ],
    decisions: [],
    actionItems: [],
    openQuestions: [],
    highlights: [],
    rawFallbackMarkdown: null,
    strategy: "single_pass" as const,
    chunksUsed: 1,
    inputTokensEstimated: 50,
    apiPromptTokens: 40,
    apiCompletionTokens: 20,
    elapsedSeconds: 0.8,
    wasTokenCapped: false,
    keptRawMessages: 1,
    totalRawMessages: 1,
    modelUsed: "gemini-2.5-flash",
  };

  it("hides Mentions of you in public views and shows it in private views", () => {
    const publicEmbeds = buildSummaryEmbeds({
      result: baseResult,
      conv: baseConv,
      channelName: "general",
      publicShare: true,
      requesterDisplay: "Bob",
    });
    expect(publicEmbeds[0]?.color).toBe(COLOR_INK_SLATE);
    expect(
      publicEmbeds[0]?.fields?.some((f) => f.name === "Mentions of you")
    ).toBe(false);

    const privateEmbeds = buildSummaryEmbeds({
      result: baseResult,
      conv: baseConv,
      channelName: "general",
      publicShare: false,
      requesterDisplay: "Bob",
    });
    expect(privateEmbeds[0]?.color).toBe(COLOR_TERRACOTTA);
    expect(
      privateEmbeds[0]?.fields?.some((f) => f.name === "Mentions of you")
    ).toBe(true);
  });
});
