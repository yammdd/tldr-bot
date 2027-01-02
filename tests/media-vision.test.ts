import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildResizedMediaUrl,
  extractGifSlug,
  extractMessageMediaCandidates,
  fetchVisionImages,
  isAllowedDiscordMediaUrl,
  isStaticImageAttachment,
  MAX_HIGH_RES_SINGLE_IMAGE_BYTES,
  MAX_SINGLE_IMAGE_BYTES,
  normalizeMime,
  selectMediaCandidates,
  type MediaCandidate,
} from "../src/discord/media";
import { preprocessMessages } from "../src/discord/preprocessor";
import type { DiscordMessage } from "../src/discord/types";
import { UnifiedLLMClient } from "../src/llm/client";
import {
  buildSingleMessageSummaryMessages,
  buildSinglePassMessages,
} from "../src/llm/prompts";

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

  it("preserves signed query parameters and aspect ratio with format=webp on media.discordapp.net URLs", () => {
    const signed =
      "https://media.discordapp.net/attachments/1/2/img.png?ex=67abc&is=67000&hm=deadbeef";
    const resized = new URL(buildResizedMediaUrl(signed, "image"));
    expect(resized.searchParams.get("ex")).toBe("67abc");
    expect(resized.searchParams.get("is")).toBe("67000");
    expect(resized.searchParams.get("hm")).toBe("deadbeef");
    expect(resized.searchParams.get("width")).toBe("512");
    expect(resized.searchParams.get("height")).toBeNull();
    expect(resized.searchParams.get("format")).toBe("webp");

    const resized1024 = new URL(buildResizedMediaUrl(signed, "image", 1024));
    expect(resized1024.searchParams.get("width")).toBe("1024");
    expect(resized1024.searchParams.get("height")).toBeNull();
    expect(resized1024.searchParams.get("format")).toBe("webp");

    const nativePortrait = new URL(
      buildResizedMediaUrl(signed, "image", 1024, { width: 412, height: 1024 })
    );
    expect(nativePortrait.searchParams.get("width")).toBe("412");
    expect(nativePortrait.searchParams.get("height")).toBe("1024");
    expect(nativePortrait.searchParams.get("format")).toBe("webp");

    const scaledPortrait = new URL(
      buildResizedMediaUrl(signed, "image", 1024, { width: 1600, height: 3200 })
    );
    expect(scaledPortrait.searchParams.get("width")).toBe("512");
    expect(scaledPortrait.searchParams.get("height")).toBe("1024");
    expect(scaledPortrait.searchParams.get("format")).toBe("webp");

    const gifResized = new URL(buildResizedMediaUrl(signed, "gif"));
    expect(gifResized.searchParams.get("width")).toBe("384");
    expect(gifResized.searchParams.get("height")).toBeNull();
    expect(gifResized.searchParams.get("format")).toBe("webp");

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

  it("uses 512px directly for standard mode and tiers 1024px -> 512px without raw-oversize waste in highRes mode", async () => {
    const tinyWebp = new Uint8Array([0x52, 0x49, 0x46, 0x46]);
    const bigBytes = new Uint8Array(MAX_HIGH_RES_SINGLE_IMAGE_BYTES + 10);
    const stdBigBytes = new Uint8Array(MAX_SINGLE_IMAGE_BYTES + 10);
    const requestedUrls: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("http-fail.png") && url.includes("width=")) {
        return new Response("not found", { status: 404 });
      }
      if (url.includes("http-fail.png")) {
        return new Response(tinyWebp, {
          status: 200,
          headers: { "content-type": "image/webp" },
        });
      }
      if (url.includes("downscale.png") && url.includes("width=1024")) {
        return new Response("oversized", {
          status: 200,
          headers: {
            "content-type": "image/webp",
            "content-length": String(MAX_HIGH_RES_SINGLE_IMAGE_BYTES + 2048),
          },
        });
      }
      if (url.includes("downscale.png") && url.includes("width=512")) {
        return new Response(tinyWebp, {
          status: 200,
          headers: { "content-type": "image/webp" },
        });
      }
      if (url.includes("std-huge.png")) {
        return new Response(stdBigBytes, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      if (url.includes("huge-both.png")) {
        return new Response(bigBytes, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      if (url.includes("std.png")) {
        return new Response(tinyWebp, {
          status: 200,
          headers: { "content-type": "image/webp" },
        });
      }
      if (url.includes("html.png")) {
        return new Response("<html>nope</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      if (url.includes("missing-404.png")) {
        return new Response("gone", { status: 404 });
      }
      throw new Error("network boom");
    });

    // Standard mode: 512px webp directly (no 1024px request, no raw-oversize waste, no URL fallback on oversize)
    const stdResult = await fetchVisionImages(
      [
        {
          refId: 1,
          authorName: "Alice",
          kind: "image",
          label: "std.png",
          proxyUrl: "https://media.discordapp.net/std.png?ex=1",
        },
        {
          refId: 2,
          authorName: "Bob",
          kind: "image",
          label: "std-huge.png",
          proxyUrl: "https://media.discordapp.net/attachments/1/2/std-huge.png?ex=1",
        },
      ],
      10
    );
    expect(stdResult).toHaveLength(1);
    const stdCalls = requestedUrls.filter((u) => u.includes("std.png"));
    expect(stdCalls).toHaveLength(1);
    expect(stdCalls[0]).toContain("width=512");
    expect(stdCalls[0]).toContain("format=webp");
    const stdHugeCalls = requestedUrls.filter((u) => u.includes("std-huge.png"));
    expect(stdHugeCalls).toHaveLength(1);

    // High-res mode: 1024px -> 512px -> raw only on HTTP errors; oversize falls back to signed CDN URL without raw subrequest
    const highResResult = await fetchVisionImages(
      [
        {
          refId: 1,
          authorName: "Alice",
          kind: "image",
          label: "http-fail.png",
          proxyUrl: "https://media.discordapp.net/http-fail.png?ex=1",
        },
        {
          refId: 2,
          authorName: "Eve",
          kind: "image",
          label: "downscale.png",
          proxyUrl: "https://media.discordapp.net/downscale.png?ex=1",
        },
        {
          refId: 3,
          authorName: "Bob",
          kind: "image",
          label: "html.png",
          proxyUrl: "https://media.discordapp.net/html.png?ex=1",
        },
        {
          refId: 4,
          authorName: "Carol",
          kind: "image",
          label: "huge-both.png",
          proxyUrl: "https://media.discordapp.net/attachments/1/2/huge-both.png?ex=1",
        },
        {
          refId: 5,
          authorName: "Dave",
          kind: "image",
          label: "missing-404.png",
          proxyUrl: "https://media.discordapp.net/attachments/1/2/missing-404.png?ex=1",
        },
      ],
      10,
      { highRes: true }
    );

    expect(highResResult).toHaveLength(3);
    expect(highResResult.map((r) => r.refId)).toEqual([1, 2, 4]);
    expect(highResResult[0]?.dataUrl.startsWith("data:image/webp;base64,")).toBe(true);
    expect(highResResult[1]?.dataUrl.startsWith("data:image/webp;base64,")).toBe(true);
    expect(highResResult[2]?.dataUrl).toBe(
      "https://cdn.discordapp.com/attachments/1/2/huge-both.png?ex=1"
    );

    const httpFailCalls = requestedUrls.filter((u) => u.includes("http-fail.png"));
    expect(httpFailCalls).toHaveLength(3);
    expect(httpFailCalls[0]).toContain("width=1024");
    expect(httpFailCalls[1]).toContain("width=512");
    expect(httpFailCalls[2]).not.toContain("width=");

    const downscaleCalls = requestedUrls.filter((u) =>
      u.includes("downscale.png")
    );
    expect(downscaleCalls).toHaveLength(2);
    expect(downscaleCalls[0]).toContain("width=1024");
    expect(downscaleCalls[1]).toContain("width=512");

    // Must stop at 512px when oversized instead of wasting a 3rd subrequest on raw original
    const hugeBothCalls = requestedUrls.filter((u) => u.includes("huge-both.png"));
    expect(hugeBothCalls).toHaveLength(2);
    expect(hugeBothCalls[0]).toContain("width=1024");
    expect(hugeBothCalls[1]).toContain("width=512");
  });

  it("follows allowlisted redirects safely, blocks external redirects, and falls back to signed CDN URL on 403", async () => {
    const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const requestedUrls: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      requestedUrls.push(url);

      if (url.includes("redir-ok.png") && url.includes("media.discordapp.net")) {
        return new Response(null, {
          status: 302,
          headers: {
            location:
              "https://cdn.discordapp.com/attachments/1/2/redir-ok.png?ex=1",
          },
        });
      }
      if (url.includes("redir-ok.png") && url.includes("cdn.discordapp.com")) {
        return new Response(tinyJpeg, {
          status: 200,
          headers: { "content-type": "image/jpeg; charset=utf-8" },
        });
      }
      if (url.includes("redir-evil.png")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example.com/steal.png" },
        });
      }
      if (url.includes("blocked-403.png") || url.includes("blocked-gif.gif")) {
        return new Response("Forbidden", { status: 403 });
      }
      if (url.includes("gone-404.png")) {
        return new Response("Not Found", { status: 404 });
      }
      if (url.includes("bad-mime.png")) {
        return new Response("<html>nope</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      return new Response("unexpected", { status: 500 });
    });

    const result = await fetchVisionImages(
      [
        {
          refId: 1,
          authorName: "Alice",
          kind: "image",
          label: "redir-ok.png",
          proxyUrl:
            "https://media.discordapp.net/attachments/1/2/redir-ok.png?ex=1",
        },
        {
          refId: 2,
          authorName: "Bob",
          kind: "image",
          label: "redir-evil.png",
          proxyUrl:
            "https://media.discordapp.net/attachments/1/2/redir-evil.png?ex=1",
        },
        {
          refId: 3,
          authorName: "Carol",
          kind: "image",
          label: "blocked-403.png",
          proxyUrl:
            "https://media.discordapp.net/attachments/1/2/blocked-403.png?ex=1&hm=abc",
          rawUrl:
            "https://cdn.discordapp.com/attachments/1/2/blocked-403.png?ex=1&hm=abc",
          width: 412,
          height: 1024,
          size: 185307,
        },
        {
          refId: 4,
          authorName: "Dave",
          kind: "gif",
          label: "blocked-gif.gif",
          proxyUrl:
            "https://media.discordapp.net/attachments/1/2/blocked-gif.gif?ex=1",
        },
        {
          refId: 5,
          authorName: "Eve",
          kind: "image",
          label: "gone-404.png",
          proxyUrl:
            "https://media.discordapp.net/attachments/1/2/gone-404.png?ex=1",
        },
        {
          refId: 6,
          authorName: "Frank",
          kind: "image",
          label: "bad-mime.png",
          proxyUrl:
            "https://media.discordapp.net/attachments/1/2/bad-mime.png?ex=1",
        },
      ],
      10,
      { highRes: true }
    );

    expect(result.map((r) => r.refId)).toEqual([1, 3, 4]);
    expect(result[0]?.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);
    expect(result[1]?.dataUrl).toBe(
      "https://cdn.discordapp.com/attachments/1/2/blocked-403.png?ex=1&hm=abc"
    );
    expect(result[2]?.dataUrl).toBe(
      "https://media.discordapp.net/attachments/1/2/blocked-gif.gif?ex=1&width=384&format=webp"
    );
    expect(requestedUrls.some((u) => u.includes("evil.example.com"))).toBe(false);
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

  it("extracts rich/article/link embed images and attachment alt-text descriptions", () => {
    const alice = { id: "1", username: "alice", global_name: "Alice" };
    const msg: DiscordMessage = {
      id: "201",
      type: 0,
      author: alice,
      content: "Check the error log and release post",
      attachments: [
        {
          filename: "stacktrace.png",
          content_type: "image/png",
          description: "  TypeError at   line 42 in worker.ts  ",
          proxy_url:
            "https://media.discordapp.net/attachments/1/2/stacktrace.png?ex=1",
        },
        {
          filename: "untrusted.png",
          content_type: "image/png",
          proxy_url: "https://evil.example.com/untrusted.png",
        },
      ],
      embeds: [
        {
          type: "rich",
          title: "Deploy Dashboard",
          image: {
            proxy_url:
              "https://images-ext-1.discordapp.net/external/rich/dashboard.png",
          },
        },
        {
          type: "article",
          title: "Release Notes",
          image: {
            proxy_url:
              "https://images-ext-2.discordapp.net/external/article/banner.png",
          },
        },
        {
          type: "video",
          title: "Trailer",
          image: {
            proxy_url:
              "https://images-ext-1.discordapp.net/external/video/frame.png",
          },
        },
      ],
      timestamp: "2026-01-01T10:05:00Z",
    };

    const extracted = extractMessageMediaCandidates(msg);
    expect(extracted).toHaveLength(3);
    expect(extracted[0]).toEqual({
      kind: "image",
      label: "stacktrace.png (TypeError at line 42 in worker.ts)",
      proxyUrl:
        "https://media.discordapp.net/attachments/1/2/stacktrace.png?ex=1",
    });
    expect(extracted[1]).toEqual({
      kind: "image",
      label: "Deploy Dashboard",
      proxyUrl:
        "https://images-ext-1.discordapp.net/external/rich/dashboard.png",
    });
    expect(extracted[2]).toEqual({
      kind: "image",
      label: "Release Notes",
      proxyUrl:
        "https://images-ext-2.discordapp.net/external/article/banner.png",
    });

    const conv = preprocessMessages([msg], {
      guildId: "77",
      channelId: "88",
    });
    const text = conv.turns.map((t) => t.textLine).join("\n");
    expect(text).toContain(
      "[img: stacktrace.png - alt: TypeError at line 42 in worker.ts]"
    );
    expect(conv.mediaCandidates).toHaveLength(3);
  });

  it("normalizes MIME types, supports .jfif, preserves att.url/dims/size, and falls back to embed thumbnails", () => {
    expect(normalizeMime("image/jpeg; charset=utf-8")).toBe("image/jpeg");
    expect(normalizeMime("image/jpg")).toBe("image/jpeg");
    expect(isStaticImageAttachment("scan.jfif", "")).toBe(true);
    expect(isStaticImageAttachment("scan.bin", "image/jpg; charset=utf-8")).toBe(
      true
    );

    const extracted = extractMessageMediaCandidates({
      id: "301",
      attachments: [
        {
          filename: "long-shot.jfif",
          content_type: "image/jpeg; charset=utf-8",
          proxy_url:
            "https://media.discordapp.net/attachments/1/2/long-shot.jfif?ex=1",
          url: "https://cdn.discordapp.com/attachments/1/2/long-shot.jfif?ex=1",
          width: 412,
          height: 1024,
          size: 185307,
        },
      ],
      embeds: [
        {
          type: "link",
          title: "Preview Card",
          thumbnail: {
            proxy_url:
              "https://images-ext-1.discordapp.net/external/card/thumb.webp",
          },
        },
      ],
    });

    expect(extracted).toHaveLength(2);
    expect(extracted[0]).toEqual({
      kind: "image",
      label: "long-shot.jfif",
      proxyUrl:
        "https://media.discordapp.net/attachments/1/2/long-shot.jfif?ex=1",
      rawUrl: "https://cdn.discordapp.com/attachments/1/2/long-shot.jfif?ex=1",
      width: 412,
      height: 1024,
      size: 185307,
    });
    expect(extracted[1]).toEqual({
      kind: "image",
      label: "Preview Card",
      proxyUrl: "https://images-ext-1.discordapp.net/external/card/thumb.webp",
    });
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
    const stdParts = messages[1]?.content as Array<{
      type: string;
      image_url?: { detail?: string };
    }>;
    expect(
      stdParts.find((p) => p.type === "image_url")?.image_url?.detail
    ).toBe("low");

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
    expect(res.visionFallback).toBe(true);
  });

  it("tracks visionFallback=false on multimodal success and visionFallback=true on empty-body recovery", async () => {
    const creds = {
      providerId: "openai",
      providerName: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      apiKey: "sk-testkey1234567890",
      updatedAtIso: "2026-01-01T00:00:00Z",
    };

    const textOnlyMsgs = buildSingleMessageSummaryMessages({
      channelName: "docs",
      authorName: "Alice",
      messageText: "Long announcement explaining the migration timeline.",
      languageCode: "en",
      focusQuery: "cutover date",
    });
    expect(String(textOnlyMsgs[0]?.content)).toContain(
      "Prompt-Injection Firewall"
    );
    expect(String(textOnlyMsgs[0]?.content)).toContain("cutover date");
    expect(typeof textOnlyMsgs[1]?.content).toBe("string");

    const msgMsgs = buildSingleMessageSummaryMessages({
      channelName: "bugs",
      authorName: "Alice",
      messageText: "Crash screenshot",
      languageCode: "en",
      focusQuery: "root cause",
      visionImages: [
        {
          refId: 1,
          authorName: "Alice",
          kind: "image",
          label: "crash.png",
          dataUrl: "data:image/jpeg;base64,/9j/4AAQ",
        },
        {
          refId: 1,
          authorName: "Alice",
          kind: "gif",
          label: "reaction.gif",
          dataUrl: "data:image/jpeg;base64,/9j/4AAQ",
        },
      ],
    });
    expect(String(msgMsgs[0]?.content)).toContain("Prompt-Injection Firewall");
    expect(String(msgMsgs[0]?.content)).toContain("root cause");
    const msgParts = msgMsgs[1]?.content as Array<{
      type: string;
      image_url?: { detail?: string };
    }>;
    const imgDetails = msgParts
      .filter((p) => p.type === "image_url")
      .map((p) => p.image_url?.detail);
    expect(imgDetails).toEqual(["high", "low"]);

    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    '{"overview":"ok","key_points":[],"action_items":[],"images":[]}',
                },
              },
            ],
            usage: { prompt_tokens: 30, completion_tokens: 12 },
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "" }, finish_reason: "stop" }],
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"overview":"recovered"}' } }],
            usage: { prompt_tokens: 25, completion_tokens: 9 },
          }),
          { status: 200 }
        )
      );

    const client = new UnifiedLLMClient({ requestTimeoutSeconds: 15 });
    const okRes = await client.completeChat(creds, msgMsgs, { jsonMode: true });
    expect(okRes.visionFallback).toBe(false);

    const recoveredRes = await client.completeChat(creds, msgMsgs, {
      jsonMode: true,
    });
    expect(recoveredRes.visionFallback).toBe(true);
    expect(recoveredRes.content).toBe('{"overview":"recovered"}');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keeps image_url intact when HTTP 400 only rejects response_format", async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      sentBodies.push(body);
      if (sentBodies.length === 1) {
        return new Response(
          JSON.stringify({
            error: { message: "response_format json_object is not supported" },
          }),
          { status: 400 }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"overview":"kept vision"}' } }],
          usage: { prompt_tokens: 40, completion_tokens: 15 },
        }),
        { status: 200 }
      );
    });

    const msgMsgs = buildSingleMessageSummaryMessages({
      channelName: "general",
      authorName: "Alice",
      messageText: "",
      languageCode: "en",
      visionImages: [
        {
          refId: 1,
          authorName: "Alice",
          kind: "image",
          label: "long.jpg",
          dataUrl: "https://cdn.discordapp.com/attachments/1/2/long.jpg?ex=1",
        },
      ],
    });

    const client = new UnifiedLLMClient({ requestTimeoutSeconds: 15 });
    const res = await client.completeChat(
      {
        providerId: "custom",
        providerName: "Custom",
        baseUrl: "https://llm.example.com/v1",
        model: "vision-model",
        apiKey: "sk-customkey1234567890",
        updatedAtIso: "2026-01-01T00:00:00Z",
      },
      msgMsgs,
      { jsonMode: true }
    );

    expect(sentBodies).toHaveLength(2);
    expect("response_format" in sentBodies[0]!).toBe(true);
    expect("response_format" in sentBodies[1]!).toBe(false);
    const secondUser = (
      sentBodies[1]?.messages as Array<{ content: unknown }>
    )[1];
    expect(Array.isArray(secondUser?.content)).toBe(true);
    expect(res.visionFallback).toBe(false);
    expect(res.content).toBe('{"overview":"kept vision"}');
  });
});
