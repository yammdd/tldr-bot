import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildResizedMediaUrl,
  extractGifSlug,
  fetchVisionImages,
  isAllowedDiscordMediaUrl,
  MAX_SINGLE_IMAGE_BYTES,
  selectMediaCandidates,
  type MediaCandidate,
} from "../src/discord/media";
import { preprocessMessages } from "../src/discord/preprocessor";
import type { DiscordMessage } from "../src/discord/types";
import { UnifiedLLMClient } from "../src/llm/client";
import { buildSinglePassMessages } from "../src/llm/prompts";

describe("media URL parsing and allowlist", () => {
  it("extracts readable GIF slugs from Tenor and Giphy URLs", () => {
    expect(
      extractGifSlug("https://tenor.com/view/cat-laughing-meme-gif-12345678")
    ).toBe("cat laughing meme");
    expect(
      extractGifSlug("https://tenor.com/view/thumbs-up-98765")
    ).toBe("thumbs up");
    expect(
      extractGifSlug("https://giphy.com/gifs/happy-dance-abcDEF123456")
    ).toBe("happy dance");
    expect(extractGifSlug("https://example.com/not-a-gif")).toBeNull();
  });

  it("enforces strict Discord CDN host allowlist and https scheme", () => {
    expect(
      isAllowedDiscordMediaUrl(
        "https://media.discordapp.net/attachments/1/2/shot.png?ex=abc&is=def&hm=ghi"
      )
    ).toBe(true);
    expect(
      isAllowedDiscordMediaUrl("https://cdn.discordapp.com/attachments/1/2/a.jpg")
    ).toBe(true);
    expect(
      isAllowedDiscordMediaUrl("https://images-ext-1.discordapp.net/external/x/y")
    ).toBe(true);
    expect(
      isAllowedDiscordMediaUrl("http://media.discordapp.net/attachments/1/2/a.png")
    ).toBe(false);
    expect(
      isAllowedDiscordMediaUrl("https://evil.example.com/image.png")
    ).toBe(false);
    expect(
      isAllowedDiscordMediaUrl("https://user:pass@media.discordapp.net/a.png")
    ).toBe(false);
  });

  it("preserves signed query parameters while resizing media.discordapp.net URLs", () => {
    const signed =
      "https://media.discordapp.net/attachments/1/2/img.png?ex=67abc&is=67000&hm=deadbeef";
    const resized = new URL(buildResizedMediaUrl(signed, "image"));
    expect(resized.searchParams.get("ex")).toBe("67abc");
    expect(resized.searchParams.get("is")).toBe("67000");
    expect(resized.searchParams.get("hm")).toBe("deadbeef");
    expect(resized.searchParams.get("width")).toBe("512");
    expect(resized.searchParams.get("height")).toBe("512");
    expect(resized.searchParams.get("format")).toBe("jpeg");

    const gifResized = new URL(buildResizedMediaUrl(signed, "gif"));
    expect(gifResized.searchParams.get("width")).toBe("384");

    const cdnUrl = "https://cdn.discordapp.com/attachments/1/2/img.png?ex=1";
    expect(buildResizedMediaUrl(cdnUrl, "image")).toBe(cdnUrl);
  });
});

describe("selectMediaCandidates and fetchVisionImages", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prioritizes static images over GIFs, deduplicates URLs, caps at 10, and sorts by refId", () => {
    const items: MediaCandidate[] = [
      {
        refId: 1,
        authorName: "Alice",
        kind: "gif",
        label: "wave",
        proxyUrl: "https://media.discordapp.net/gif1.gif?ex=1",
      },
      ...Array.from({ length: 11 }, (_, idx) => ({
        refId: idx + 2,
        authorName: "Bob",
        kind: "image" as const,
        label: `img-${idx}`,
        proxyUrl: `https://media.discordapp.net/img${idx}.png?ex=1`,
      })),
      {
        refId: 13,
        authorName: "Bob",
        kind: "image",
        label: "img-dup",
        proxyUrl: "https://media.discordapp.net/img10.png?ex=2",
      },
    ];

    const selected = selectMediaCandidates(items, 10);
    expect(selected).toHaveLength(10);
    expect(selected.every((s) => s.kind === "image")).toBe(true);
    expect(selected[0]?.refId).toBe(3);
    expect(selected[9]?.refId).toBe(13);
  });

  it("downloads valid images, retries unresized URL on 404, skips invalid MIME and oversized blobs", async () => {
    const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const bigBytes = new Uint8Array(MAX_SINGLE_IMAGE_BYTES + 10);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("retry.png") && url.includes("width=512")) {
        return new Response("not found", { status: 404 });
      }
      if (url.includes("retry.png")) {
        return new Response(tinyJpeg, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      if (url.includes("html.png")) {
        return new Response("<html>nope</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      if (url.includes("huge.png")) {
        return new Response(bigBytes, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      throw new Error("network boom");
    });

    const result = await fetchVisionImages(
      [
        {
          refId: 1,
          authorName: "Alice",
          kind: "image",
          label: "retry.png",
          proxyUrl: "https://media.discordapp.net/retry.png?ex=1",
        },
        {
          refId: 2,
          authorName: "Bob",
          kind: "image",
          label: "html.png",
          proxyUrl: "https://media.discordapp.net/html.png?ex=1",
        },
        {
          refId: 3,
          authorName: "Carol",
          kind: "image",
          label: "huge.png",
          proxyUrl: "https://media.discordapp.net/huge.png?ex=1",
        },
        {
          refId: 4,
          authorName: "Dave",
          kind: "image",
          label: "broken.png",
          proxyUrl: "https://media.discordapp.net/broken.png?ex=1",
        },
      ],
      10
    );

    expect(result).toHaveLength(1);
    expect(result[0]?.refId).toBe(1);
    expect(result[0]?.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);
  });
});

describe("preprocessor media enrichment (skip videos)", () => {
  it("parses images, GIFs, Tenor URLs, and stickers while excluding videos from mediaCandidates", () => {
    const alice = { id: "1", username: "alice", global_name: "Alice" };
    const messages: DiscordMessage[] = [
      {
        id: "101",
        type: 0,
        author: alice,
        content: "https://tenor.com/view/cat-nodding-gif-55555",
        embeds: [
          {
            type: "gifv",
            url: "https://tenor.com/view/cat-nodding-gif-55555",
            thumbnail: {
              proxy_url: "https://images-ext-1.discordapp.net/external/cat/gif",
            },
          },
        ],
        timestamp: "2026-01-01T10:00:00Z",
      },
      {
        id: "102",
        type: 0,
        author: alice,
        content: "screenshot and clip",
        sticker_items: [{ id: "9", name: "Wave" }],
        attachments: [
          {
            filename: "ui.png",
            content_type: "image/png",
            proxy_url: "https://media.discordapp.net/attachments/1/2/ui.png?ex=1",
          },
          {
            filename: "demo.mp4",
            content_type: "video/mp4",
            proxy_url: "https://media.discordapp.net/attachments/1/2/demo.mp4?ex=1",
          },
        ],
        embeds: [
          {
            type: "video",
            title: "Ignored video embed",
            thumbnail: {
              proxy_url: "https://images-ext-1.discordapp.net/external/vid/thumb",
            },
          },
        ],
        timestamp: "2026-01-01T10:00:30Z",
      },
    ];

    const conv = preprocessMessages(messages, {
      guildId: "77",
      channelId: "88",
    });

    const text = conv.turns.map((t) => t.textLine).join("\n");
    expect(text).toContain("[gif: cat nodding]");
    expect(text).toContain("[sticker: Wave]");
    expect(text).toContain("[img: ui.png]");
    expect(text).toContain("[video: demo.mp4]");

    expect(conv.mediaCandidates).toHaveLength(2);
    expect(conv.mediaCandidates.map((m) => m.kind).sort()).toEqual([
      "gif",
      "image",
    ]);
    expect(
      conv.mediaCandidates.some((m) => m.proxyUrl.includes("demo.mp4"))
    ).toBe(false);
    expect(
      conv.mediaCandidates.some((m) => m.proxyUrl.includes("vid/thumb"))
    ).toBe(false);
  });
});

describe("UnifiedLLMClient multimodal auto-fallback", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends image_url content array and falls back to text-only on HTTP 400/422", async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      sentBodies.push(body);
      if (sentBodies.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: "image_url not supported" } }),
          { status: 422 }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"overview":"fallback ok"}' } }],
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        }),
        { status: 200 }
      );
    });

    const messages = buildSinglePassMessages({
      channelName: "design",
      timeRange: "10:00 - 10:05 UTC",
      participantsSummary: "Alice (1 msgs)",
      transcriptText: "[#1 10:00] Alice: check this [img: ui.png]",
      languageCode: "en",
      visionImages: [
        {
          refId: 1,
          authorName: "Alice",
          kind: "image",
          label: "ui.png",
          dataUrl: "data:image/jpeg;base64,/9j/4AAQ",
        },
      ],
    });

    const client = new UnifiedLLMClient({ requestTimeoutSeconds: 15 });
    const res = await client.completeChat(
      {
        providerId: "deepseek",
        providerName: "DeepSeek",
        baseUrl: "https://api.deepseek.com",
        model: "deepseek-chat",
        apiKey: "sk-testkey1234567890",
        updatedAtIso: "2026-01-01T00:00:00Z",
      },
      messages
    );

    expect(sentBodies).toHaveLength(2);
    const firstUser = (sentBodies[0]?.messages as Array<{ content: unknown }>)[1];
    expect(Array.isArray(firstUser?.content)).toBe(true);
    const secondUser = (sentBodies[1]?.messages as Array<{ content: unknown }>)[1];
    expect(typeof secondUser?.content).toBe("string");
    expect(res.content).toBe('{"overview":"fallback ok"}');
  });
});
