import { describe, expect, it } from "vitest";
import { APPLICATION_COMMANDS } from "../src/discord/commands";
import {
  buildSingleMessageEmbed,
  buildSummaryEmbeds,
  COLOR_INK_SLATE,
  COLOR_TERRACOTTA,
} from "../src/discord/ui-summary";
import { UI_STRINGS } from "../src/i18n";

const EMOJI_RE = /\p{Extended_Pictographic}/u;

describe("UI copy hygiene", () => {
  it("contains zero exclamation marks, em/en-dashes, decorative emojis, or third-party AI brand copy", () => {
    for (const [key, value] of Object.entries(UI_STRINGS)) {
      expect(value, `Exclamation mark in ${key}`).not.toContain("!");
      expect(value, `Em-dash in ${key}`).not.toContain("\u2014");
      expect(value, `En-dash in ${key}`).not.toContain("\u2013");
      expect(EMOJI_RE.test(value), `Decorative emoji in ${key}`).toBe(false);
      expect(value.toLowerCase(), `Brand copy in ${key}`).not.toContain(
        "meta ai"
      );
    }

    for (const cmd of APPLICATION_COMMANDS) {
      const texts = [
        cmd.name,
        cmd.description ?? "",
        ...(cmd.options ?? []).map((o) => String(o.description ?? "")),
      ];
      for (const text of texts) {
        expect(text).not.toContain("!");
        expect(text).not.toContain("\u2014");
        expect(text).not.toContain("\u2013");
        expect(EMOJI_RE.test(text)).toBe(false);
      }
    }

    expect(APPLICATION_COMMANDS).toHaveLength(8);
    const tldrCmd = APPLICATION_COMMANDS.find((c) => c.name === "tldr");
    expect(
      tldrCmd?.options?.some((o) => o.name === "message" && o.type === 3)
    ).toBe(true);
    expect(tldrCmd?.options?.some((o) => o.name === "images_only")).toBe(false);
    expect(
      APPLICATION_COMMANDS.some(
        (c) => c.name === "TL;DR from here" && c.type === 3
      )
    ).toBe(true);
    expect(
      APPLICATION_COMMANDS.some((c) => c.name === "Summarize images")
    ).toBe(false);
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

  it("renders Images & screenshots section, sanitizes OCR backticks, preserves jump links, and shows vision fallback note", () => {
    const embeds = buildSummaryEmbeds({
      result: {
        ...baseResult,
        visionFallback: true,
        imagesAnalyzed: 1,
        imageSummaries: [
          {
            label: "error.png",
            sharedBy: "Alice",
            summary: "Screenshot of a deployment failure in the worker console.",
            extractedText: "TypeError: `env.DB` is undefined\nline 42",
            refId: 1,
          },
        ],
      },
      conv: baseConv,
      channelName: "general",
      publicShare: true,
      requesterDisplay: "Bob",
    });

    const first = embeds[0];
    expect(first?.description).toContain(
      "Note: the active model (gemini-2.5-flash) does not accept image input, so attached images were skipped."
    );
    const imgField = first?.fields?.find(
      (f) => f.name === "Images & screenshots"
    );
    expect(imgField).toBeDefined();
    expect(imgField?.value).toContain("**error.png** (**Alice**):");
    expect(imgField?.value).toContain(
      "Text: `TypeError: 'env.DB' is undefined line 42`"
    );
    expect(imgField?.value).toContain(
      "([jump](https://discord.com/channels/1/2/3))"
    );
  });
});

describe("buildSingleMessageEmbed", () => {
  it("renders text-only key points/action items, private styling, and cache badge", () => {
    const embed = buildSingleMessageEmbed({
      result: {
        overview: "Long rollout plan for v2.1.",
        keyPoints: ["Zero downtime cutover", "Rollback window is 30 minutes"],
        actionItems: ["Alice verifies D1 indexes before launch"],
        images: [],
        rawFallbackMarkdown: null,
        imagesAnalyzed: 0,
        visionFallback: false,
        elapsedSeconds: 0.9,
        modelUsed: "gpt-4o-mini",
      },
      channelName: "ops",
      authorName: "Alice",
      messageJumpUrl: "https://discord.com/channels/1/2/3",
      requesterDisplay: "Bob",
      publicShare: false,
      fromCache: true,
    });

    expect(embed.title).toBe("Message Summary | #ops");
    expect(embed.color).toBe(COLOR_TERRACOTTA);
    expect(embed.description).toContain(
      "**Alice** ([jump](https://discord.com/channels/1/2/3))"
    );
    expect(embed.description).toContain("Long rollout plan for v2.1.");
    expect(embed.fields?.[0]?.name).toBe("Key points");
    expect(embed.fields?.[0]?.value).toContain("- Zero downtime cutover");
    expect(embed.fields?.[1]?.name).toBe("Action items");
    expect(embed.fields?.[1]?.value).toContain(
      "- Alice verifies D1 indexes before launch"
    );
    expect(embed.footer?.text).toBe(
      "Only visible to you | 0.9s | gpt-4o-mini | cache"
    );
  });

  it("renders overview, visionFallback note, escaped OCR code blocks, jump link, footer, and enforces Discord limits", () => {
    const embed = buildSingleMessageEmbed({
      result: {
        overview: "Two screenshots from the staging rollout.",
        keyPoints: ["Deployment completed on worker edge"],
        actionItems: [],
        images: [
          {
            label: "terminal.png",
            summary: "Shows wrangler deploy output.",
            extractedText: "```ts\nconst ok = true;\n```",
          },
          {
            label: "metrics.png",
            summary: "Latency stayed under 40ms.",
            extractedText: "",
          },
        ],
        rawFallbackMarkdown: null,
        imagesAnalyzed: 2,
        visionFallback: true,
        elapsedSeconds: 1.25,
        modelUsed: "gemini-2.5-flash",
      },
      channelName: "ops",
      authorName: "Alice",
      messageJumpUrl: "https://discord.com/channels/1/2/3",
      requesterDisplay: "Bob",
      publicShare: true,
    });

    expect(embed.title).toBe("Message Summary | #ops");
    expect(embed.color).toBe(COLOR_INK_SLATE);
    expect(embed.description).toContain(
      "**Alice** ([jump](https://discord.com/channels/1/2/3))"
    );
    expect(embed.description).toContain(
      "Two screenshots from the staging rollout."
    );
    expect(embed.description).toContain(
      "Note: the active model (gemini-2.5-flash) does not accept image input, so attached images were skipped."
    );
    expect(embed.fields).toHaveLength(3);
    expect(embed.fields?.[0]?.name).toBe("Key points");
    expect(embed.fields?.[1]?.name).toBe("1. terminal.png");
    expect(embed.fields?.[1]?.value).toContain("**Text:**\n```\n'''ts");
    expect(embed.fields?.[2]?.name).toBe("2. metrics.png");
    expect(embed.fields?.[2]?.value).toBe("Latency stayed under 40ms.");
    expect(embed.footer?.text).toBe(
      "Requested by Bob | 2 image(s) | 1.3s | gemini-2.5-flash"
    );

    const largeEmbed = buildSingleMessageEmbed({
      result: {
        overview: "Large batch of dense screenshots.",
        keyPoints: ["Point ".repeat(40)],
        actionItems: ["Task ".repeat(30)],
        images: Array.from({ length: 10 }, (_, idx) => ({
          label: `page-${idx + 1}.png`,
          summary: "Summary ".repeat(60),
          extractedText: "line of extracted ocr text ".repeat(55),
        })),
        rawFallbackMarkdown: null,
        imagesAnalyzed: 10,
        visionFallback: false,
        elapsedSeconds: 2.0,
        modelUsed: "gpt-4o",
      },
      channelName: "docs",
      authorName: "Alice",
      messageJumpUrl: "https://discord.com/channels/1/2/99",
      requesterDisplay: "Bob",
    });

    let totalChars =
      (largeEmbed.title?.length ?? 0) +
      (largeEmbed.description?.length ?? 0) +
      (largeEmbed.footer?.text.length ?? 0);
    for (const f of largeEmbed.fields ?? []) {
      expect(f.name.length).toBeLessThanOrEqual(256);
      expect(f.value.length).toBeLessThanOrEqual(1024);
      totalChars += f.name.length + f.value.length;
    }
    expect(totalChars).toBeLessThanOrEqual(5200);
  });
});
