import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { SummarizeWorkflow } from "../src/index";
import type { Env, SummarizeWorkflowParams } from "../src/env";
import { D1KeyVault } from "../src/security/vault";
import { makeSummaryCacheKey } from "../src/storage/d1-store";
import { parseMessageTarget } from "../src/discord/handlers";
import { extractSingleMessageContent } from "../src/workflows/summarize";
import { createMockD1 } from "./helpers/mock-d1";

const MASTER_KEY = "test-master-key-for-worker-handlers-1234567890";

function bytesToHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function makeSignedRequest(
  keyPair: CryptoKeyPair,
  bodyObj: unknown
): Promise<Request> {
  const body = JSON.stringify(bodyObj);
  const timestamp = "1735000000";
  const sig = await crypto.subtle.sign(
    "Ed25519",
    keyPair.privateKey,
    new TextEncoder().encode(timestamp + body)
  );
  return new Request("https://tldr.example.workers.dev/interactions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Signature-Ed25519": bytesToHex(sig),
      "X-Signature-Timestamp": timestamp,
    },
    body,
  });
}

function makeExecCtx(pending: Promise<unknown>[] = []): ExecutionContext {
  return {
    waitUntil: (p: Promise<unknown>) => {
      pending.push(p);
    },
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
}

describe("Worker entrypoint & SummarizeWorkflow", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("handles /healthz, signature rejection, PING, /help, /status privacy, and /tldr defer", async () => {
    const keyPair = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const pubHex = bytesToHex(
      (await crypto.subtle.exportKey("raw", keyPair.publicKey)) as ArrayBuffer
    );

    const db = createMockD1();
    const vault = new D1KeyVault(db, MASTER_KEY);
    await vault.setConfig("100", {
      providerId: "custom",
      providerName: "Custom Endpoint",
      baseUrl: "https://secret-proxy.example.com/v1",
      model: "gpt-4o-mini",
      apiKey: "sk-secretvalue9999999999",
    });

    const createdWorkflows: SummarizeWorkflowParams[] = [];
    const env: Env = {
      DB: db,
      SUMMARIZE_WORKFLOW: {
        create: async (opts: { id: string; params: SummarizeWorkflowParams }) => {
          createdWorkflows.push(opts.params);
          return { id: opts.id };
        },
      } as unknown as Env["SUMMARIZE_WORKFLOW"],
      DISCORD_PUBLIC_KEY: pubHex,
      DISCORD_BOT_TOKEN: "bot-token",
      DISCORD_APPLICATION_ID: "999999",
      VAULT_MASTER_KEY: MASTER_KEY,
    };

    const ctx = makeExecCtx();

    const health = await worker.fetch(
      new Request("https://tldr.example.workers.dev/healthz"),
      env,
      ctx
    );
    expect(health.status).toBe(200);

    const badSig = await worker.fetch(
      new Request("https://tldr.example.workers.dev/interactions", {
        method: "POST",
        body: "{}",
      }),
      env,
      ctx
    );
    expect(badSig.status).toBe(401);

    const ping = await worker.fetch(
      await makeSignedRequest(keyPair, { type: 1 }),
      env,
      ctx
    );
    expect(await ping.json()).toEqual({ type: 1 });

    const statusRes = await worker.fetch(
      await makeSignedRequest(keyPair, {
        id: "1",
        application_id: "999999",
        token: "tok",
        type: 2,
        guild_id: "100",
        member: { user: { id: "42", username: "bob" }, roles: [] },
        data: { name: "status" },
      }),
      env,
      ctx
    );
    const statusText = await statusRes.text();
    expect(statusText).toContain("Custom Endpoint");
    expect(statusText).not.toContain("secret-proxy.example.com");
    expect(statusText).not.toContain("sk-secretvalue");

    const tldrRes = await worker.fetch(
      await makeSignedRequest(keyPair, {
        id: "2",
        application_id: "999999",
        token: "tok-tldr",
        type: 2,
        guild_id: "100",
        channel_id: "200",
        channel: { id: "200", name: "general" },
        app_permissions: String((1n << 10n) | (1n << 16n)),
        member: { user: { id: "42", username: "bob" }, roles: [] },
        data: { name: "tldr", options: [{ name: "count", type: 4, value: 50 }] },
      }),
      env,
      ctx
    );
    const tldrBody = (await tldrRes.json()) as { type: number };
    expect(tldrBody.type).toBe(5);
    expect(createdWorkflows).toHaveLength(1);
    expect(createdWorkflows[0]?.guildId).toBe("100");
    expect(createdWorkflows[0]?.count).toBe(50);
  });

  it("runs SummarizeWorkflow single-pass end-to-end and releases job lease", async () => {
    const db = createMockD1();
    const vault = new D1KeyVault(db, MASTER_KEY);
    await vault.setConfig("100", {
      providerId: "gemini",
      providerName: "Google Gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: "gemini-2.5-flash",
      apiKey: "AIzaSyMockedKey123456789012345",
    });

    const patches: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/channels/200/messages")) {
        return Response.json([
          {
            id: "5001",
            type: 0,
            author: { id: "42", username: "alice" },
            content: "Let us deploy v2 tonight",
            timestamp: "2026-01-01T10:00:00Z",
          },
        ]);
      }
      if (url.includes("/guilds/100/channels")) {
        return Response.json([{ id: "200", name: "general" }]);
      }
      if (url.includes("/chat/completions")) {
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  overview: "Team agreed to ship v2 tonight.",
                  topics: [
                    {
                      title: "Release timing",
                      speakers: ["alice"],
                      summary: "**alice** suggested deploying v2 tonight.",
                      status: "decided",
                      ref_ids: [1],
                    },
                  ],
                  decisions: ["Deploy v2 tonight"],
                  action_items: [],
                  open_questions: [],
                  highlights: [],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 80, completion_tokens: 50 },
        });
      }
      if (url.includes("/webhooks/999999/tok-wf/messages/@original")) {
        patches.push(JSON.parse(String(init?.body ?? "{}")));
        return Response.json({});
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const env: Env = {
      DB: db,
      SUMMARIZE_WORKFLOW: {} as Env["SUMMARIZE_WORKFLOW"],
      DISCORD_PUBLIC_KEY: "0".repeat(64),
      DISCORD_BOT_TOKEN: "bot-token",
      DISCORD_APPLICATION_ID: "999999",
      VAULT_MASTER_KEY: MASTER_KEY,
    };

    const wf = new SummarizeWorkflow(makeExecCtx(), env);
    const stepResults: unknown[] = [];
    const fakeStep = {
      do: async (_name: string, _cfg: unknown, fn: () => Promise<unknown>) => {
        const res = await fn();
        stepResults.push(res);
        return res;
      },
    };

    await db
      .prepare("INSERT INTO active_jobs (job_id, guild_id, expires_at_ms) VALUES (?, ?, ?)")
      .bind("job-1", "100", Date.now() + 60_000)
      .run();

    await wf.run(
      {
        payload: {
          jobId: "job-1",
          guildId: "100",
          channelId: "200",
          channelName: "general",
          requesterId: "42",
          requesterDisplay: "alice",
          applicationId: "999999",
          interactionToken: "tok-wf",
          count: 50,
          scopeTag: "count:50",
          isPrivate: false,
          bypassCache: false,
        },
      } as unknown as Parameters<typeof wf.run>[0],
      fakeStep as unknown as Parameters<typeof wf.run>[1]
    );

    expect(stepResults).toEqual([{ done: true }]);
    const finalPatch = patches[patches.length - 1] as {
      embeds?: Array<{ title?: string }>;
      components?: unknown[];
    };
    expect(finalPatch.embeds?.[0]?.title).toBe("TL;DR | #general");
    expect(finalPatch.components?.length).toBe(1);

    const remaining = await db
      .prepare("SELECT COUNT(*) AS cnt FROM active_jobs WHERE job_id = ?")
      .bind("job-1")
      .first<{ cnt: number }>();
    expect(remaining?.cnt).toBe(0);
  });

  it("runs SummarizeWorkflow map-reduce with encrypted intermediate chunks", async () => {
    const db = createMockD1();
    const vault = new D1KeyVault(db, MASTER_KEY);
    await vault.setConfig("100", {
      providerId: "openai",
      providerName: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      apiKey: "sk-mockedmapkey1234567890",
    });

    const patches: unknown[] = [];
    let chatCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/channels/200/messages")) {
        return Response.json(
          Array.from({ length: 120 }, (_, i) => ({
            id: String(6000 + i),
            type: 0,
            author: { id: i % 2 === 0 ? "1" : "2", username: i % 2 === 0 ? "alice" : "bob" },
            content: `Detailed architecture message ${i} ` + "topic ".repeat(18),
            timestamp: new Date(Date.UTC(2026, 0, 1, 10, Math.floor(i / 2), 0)).toISOString(),
          }))
        );
      }
      if (url.includes("/guilds/100/channels")) {
        return Response.json([{ id: "200", name: "dev" }]);
      }
      if (url.includes("/chat/completions")) {
        chatCalls += 1;
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  overview: "Long discussion merged via map-reduce.",
                  topics: [
                    {
                      title: "Architecture",
                      speakers: ["alice", "bob"],
                      summary: "**alice** and **bob** aligned on Workers.",
                      status: "decided",
                      ref_ids: [1, 2],
                    },
                  ],
                  decisions: ["Move to Workers"],
                  action_items: [],
                  open_questions: [],
                  highlights: [],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 40 },
        });
      }
      if (url.includes("/webhooks/999999/tok-mr/messages/@original")) {
        patches.push(JSON.parse(String(init?.body ?? "{}")));
        return Response.json({});
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const env: Env = {
      DB: db,
      SUMMARIZE_WORKFLOW: {} as Env["SUMMARIZE_WORKFLOW"],
      DISCORD_PUBLIC_KEY: "0".repeat(64),
      DISCORD_BOT_TOKEN: "bot-token",
      DISCORD_APPLICATION_ID: "999999",
      VAULT_MASTER_KEY: MASTER_KEY,
      SINGLE_PASS_TOKEN_THRESHOLD: "4000",
      MAP_CHUNK_TARGET_TOKENS: "4000",
      MAX_TOTAL_INPUT_TOKENS: "20000",
    };

    const wf = new SummarizeWorkflow(makeExecCtx(), env);
    const stepOutputs = new Map<string, unknown>();
    const fakeStep = {
      do: async (name: string, _cfg: unknown, fn: () => Promise<unknown>) => {
        const res = await fn();
        stepOutputs.set(name, res);
        return res;
      },
    };

    await wf.run(
      {
        payload: {
          jobId: "job-mr",
          guildId: "100",
          channelId: "200",
          channelName: "dev",
          requesterId: "1",
          requesterDisplay: "alice",
          applicationId: "999999",
          interactionToken: "tok-mr",
          count: 120,
          scopeTag: "count:120",
          isPrivate: false,
          bypassCache: false,
        },
      } as unknown as Parameters<typeof wf.run>[0],
      fakeStep as unknown as Parameters<typeof wf.run>[1]
    );

    const prepSerialized = JSON.stringify(stepOutputs.get("prepare-or-single-pass"));
    expect(prepSerialized).not.toContain("Detailed architecture message");
    expect(chatCalls).toBeGreaterThanOrEqual(3); // >=2 map calls + 1 reduce call
    const finalPatch = patches[patches.length - 1] as {
      embeds?: Array<{ description?: string }>;
    };
    expect(finalPatch.embeds?.[0]?.description).toContain("map-reduce");
  });

  it("propagates multimodal images and visionFallback in channel /tldr Single-Pass and Map-Reduce", async () => {
    const keyPair = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const pubHex = bytesToHex(
      (await crypto.subtle.exportKey("raw", keyPair.publicKey)) as ArrayBuffer
    );

    const db = createMockD1();
    const vault = new D1KeyVault(db, MASTER_KEY);
    await vault.setConfig("100", {
      providerId: "deepseek",
      providerName: "DeepSeek",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiKey: "sk-channelviskey1234567890",
    });

    const createdWorkflows: SummarizeWorkflowParams[] = [];
    const env: Env = {
      DB: db,
      SUMMARIZE_WORKFLOW: {
        create: async (opts: { id: string; params: SummarizeWorkflowParams }) => {
          createdWorkflows.push(opts.params);
          return { id: opts.id };
        },
      } as unknown as Env["SUMMARIZE_WORKFLOW"],
      DISCORD_PUBLIC_KEY: pubHex,
      DISCORD_BOT_TOKEN: "bot-token",
      DISCORD_APPLICATION_ID: "999999",
      VAULT_MASTER_KEY: MASTER_KEY,
    };

    const tldrRes = await worker.fetch(
      await makeSignedRequest(keyPair, {
        id: "10",
        application_id: "999999",
        token: "tok-ch-vis",
        type: 2,
        guild_id: "100",
        channel_id: "200",
        channel: { id: "200", name: "design" },
        app_permissions: String((1n << 10n) | (1n << 16n)),
        member: { user: { id: "55", username: "bob" }, roles: [] },
        data: {
          name: "tldr",
          options: [{ name: "count", type: 4, value: 50 }],
        },
      }),
      env,
      makeExecCtx()
    );
    expect(((await tldrRes.json()) as { type: number }).type).toBe(5);
    expect(createdWorkflows).toHaveLength(1);
    expect(createdWorkflows[0]?.scopeTag).toBe("count:50");
    expect(createdWorkflows[0]?.mode).toBeUndefined();

    // Single-Pass propagates imagesAnalyzed, visionFallback, imageSummaries, and uses low detail
    const spPatches: Array<{
      embeds?: Array<{
        description?: string;
        fields?: Array<{ name: string; value: string }>;
      }>;
    }> = [];
    const sentDetails: string[] = [];
    const tinyPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/channels/200/messages")) {
        return Response.json([
          {
            id: "7501",
            type: 0,
            author: { id: "42", username: "alice" },
            content: "Check this error screenshot",
            attachments: [
              {
                filename: "err.png",
                content_type: "image/png",
                description: "D1 error",
                proxy_url:
                  "https://media.discordapp.net/attachments/1/2/err.png?ex=1",
              },
            ],
            timestamp: "2026-01-01T10:00:00Z",
          },
        ]);
      }
      if (url.includes("/guilds/100/channels")) {
        return Response.json([{ id: "200", name: "design" }]);
      }
      if (url.includes("media.discordapp.net")) {
        return new Response(tinyPng, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      if (url.includes("/chat/completions")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: Array<{ content: unknown }>;
        };
        const userContent = body.messages?.[1]?.content;
        if (Array.isArray(userContent)) {
          for (const part of userContent as Array<{
            type: string;
            image_url?: { detail?: string };
          }>) {
            if (part.type === "image_url" && part.image_url?.detail) {
              sentDetails.push(part.image_url.detail);
            }
          }
        }
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  overview: "Error screenshot reviewed.",
                  topics: [],
                  decisions: [],
                  action_items: [],
                  open_questions: [],
                  highlights: [],
                  image_summaries: [
                    {
                      label: "err.png",
                      shared_by: "alice",
                      summary: "Shows a D1 query failure.",
                      extracted_text: "SQLITE_ERROR",
                      ref_id: 1,
                    },
                  ],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 60, completion_tokens: 30 },
        });
      }
      if (url.includes("/webhooks/999999/tok-sp-img/messages/@original")) {
        spPatches.push(JSON.parse(String(init?.body ?? "{}")));
        return Response.json({});
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const wf = new SummarizeWorkflow(makeExecCtx(), env);
    const fakeStep = {
      do: async (_name: string, _cfg: unknown, fn: () => Promise<unknown>) =>
        fn(),
    };

    await wf.run(
      {
        payload: {
          jobId: "job-sp-img",
          guildId: "100",
          channelId: "200",
          channelName: "design",
          requesterId: "55",
          requesterDisplay: "bob",
          applicationId: "999999",
          interactionToken: "tok-sp-img",
          count: 50,
          scopeTag: "count:50",
          isPrivate: false,
          bypassCache: true,
        },
      } as unknown as Parameters<typeof wf.run>[0],
      fakeStep as unknown as Parameters<typeof wf.run>[1]
    );

    expect(sentDetails).toEqual(["low"]);
    const spFinal = spPatches[spPatches.length - 1]?.embeds?.[0];
    expect(spFinal?.fields?.some((f) => f.name === "Images & screenshots")).toBe(
      true
    );
    expect(spFinal?.description).not.toContain("does not accept image input");

    const cachedRow = await db
      .prepare(
        "SELECT result_json FROM summary_cache ORDER BY expires_at_ms DESC LIMIT 1"
      )
      .first<{ result_json: string }>();
    const cachedSummary = JSON.parse(cachedRow?.result_json ?? "{}") as {
      imagesAnalyzed?: number;
      visionFallback?: boolean;
      imageSummaries?: unknown[];
    };
    expect(cachedSummary.imagesAnalyzed).toBe(1);
    expect(cachedSummary.visionFallback).toBe(false);
    expect(cachedSummary.imageSummaries).toHaveLength(1);

    // Map-Reduce propagates visionFallback note to final embed
    vi.restoreAllMocks();
    const mrPatches: Array<{
      content?: string;
      embeds?: Array<{ description?: string }>;
    }> = [];
    const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    let mapVisionRejected = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/channels/200/messages")) {
        return Response.json(
          Array.from({ length: 120 }, (_, i) => ({
            id: String(8000 + i),
            type: 0,
            author: { id: "1", username: "alice" },
            content: `Visual review message ${i} ` + "detail ".repeat(18),
            attachments:
              i === 10
                ? [
                    {
                      filename: "mock.png",
                      content_type: "image/png",
                      proxy_url:
                        "https://media.discordapp.net/attachments/1/2/mock.png?ex=1",
                    },
                  ]
                : [],
            timestamp: new Date(
              Date.UTC(2026, 0, 1, 10, Math.floor(i / 2), 0)
            ).toISOString(),
          }))
        );
      }
      if (url.includes("/guilds/100/channels")) {
        return Response.json([{ id: "200", name: "design" }]);
      }
      if (url.includes("media.discordapp.net")) {
        return new Response(tinyJpeg, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      if (url.includes("/chat/completions")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: Array<{ content: unknown }>;
        };
        const hasMultimodal = (body.messages ?? []).some((m) =>
          Array.isArray(m.content)
        );
        if (hasMultimodal) {
          mapVisionRejected = true;
          return new Response(
            JSON.stringify({ error: { message: "image_url unsupported" } }),
            { status: 422 }
          );
        }
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  overview: "Merged review summary.",
                  topics: [],
                  decisions: [],
                  action_items: [],
                  open_questions: [],
                  highlights: [],
                  image_summaries: [],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 50, completion_tokens: 20 },
        });
      }
      if (url.includes("/webhooks/999999/tok-mr-vis/messages/@original")) {
        mrPatches.push(JSON.parse(String(init?.body ?? "{}")));
        return Response.json({});
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const mrEnv: Env = {
      ...env,
      SINGLE_PASS_TOKEN_THRESHOLD: "4000",
      MAP_CHUNK_TARGET_TOKENS: "4000",
      MAX_TOTAL_INPUT_TOKENS: "20000",
    };
    const mrWf = new SummarizeWorkflow(makeExecCtx(), mrEnv);
    await mrWf.run(
      {
        payload: {
          jobId: "job-mr-vis",
          guildId: "100",
          channelId: "200",
          channelName: "design",
          requesterId: "55",
          requesterDisplay: "bob",
          applicationId: "999999",
          interactionToken: "tok-mr-vis",
          count: 120,
          scopeTag: "count:120",
          isPrivate: false,
          bypassCache: true,
        },
      } as unknown as Parameters<typeof mrWf.run>[0],
      fakeStep as unknown as Parameters<typeof mrWf.run>[1]
    );

    expect(mapVisionRejected).toBe(true);
    expect(mrPatches[mrPatches.length - 1]?.embeds?.[0]?.description).toContain(
      "Note: the active model (deepseek-chat) does not accept image input, so attached images were skipped."
    );
    const mrCachedRow = await db
      .prepare("SELECT result_json FROM summary_cache WHERE cache_key = ?")
      .bind(
        makeSummaryCacheKey({
          guildId: "100",
          channelId: "200",
          latestMessageId: "8119",
          scopeTag: "count:120",
          languageCode: "en",
          modelId: "deepseek-chat",
        })
      )
      .first<{ result_json: string }>();
    const mrCachedSummary = JSON.parse(mrCachedRow?.result_json ?? "{}") as {
      imagesAnalyzed?: number;
      visionFallback?: boolean;
    };
    expect(mrCachedSummary.imagesAnalyzed).toBe(1);
    expect(mrCachedSummary.visionFallback).toBe(true);
  });

  it("handles /tldr message:<link or ID> validation, IDOR guard, long text/embed/snapshots, cache bust, vision fallbacks, and Regenerate", async () => {
    const guildId = "100000000000000001";
    const channelId = "200000000000000002";
    const otherChannelId = "200000000000000099";
    const otherGuildId = "100000000000000099";
    const targetMsgId = "300000000000000003";

    // Direct unit checks on parseMessageTarget and extractSingleMessageContent
    expect(parseMessageTarget("not-a-link", guildId, channelId)).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(
      parseMessageTarget(
        `https://discord.com/channels/${guildId}/${otherChannelId}/${targetMsgId}`,
        guildId,
        channelId
      )
    ).toEqual({ ok: false, reason: "wrong_channel" });
    expect(
      parseMessageTarget(
        `https://discord.com/channels/${otherGuildId}/${channelId}/${targetMsgId}`,
        guildId,
        channelId
      )
    ).toEqual({ ok: false, reason: "wrong_channel" });
    expect(
      parseMessageTarget(
        `<https://ptb.discord.com/channels/${guildId}/${channelId}/${targetMsgId}?foo=bar>`,
        guildId,
        channelId
      )
    ).toEqual({ ok: true, messageId: targetMsgId });
    expect(parseMessageTarget(targetMsgId, guildId, channelId)).toEqual({
      ok: true,
      messageId: targetMsgId,
    });

    const videoOnlyExtracted = extractSingleMessageContent({
      id: targetMsgId,
      attachments: [
        {
          filename: "clip.mp4",
          content_type: "video/mp4",
          proxy_url: "https://media.discordapp.net/attachments/1/2/clip.mp4?ex=1",
        },
      ],
    });
    expect(videoOnlyExtracted.hasText).toBe(false);
    expect(videoOnlyExtracted.mediaCandidates).toEqual([]);

    const keyPair = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const pubHex = bytesToHex(
      (await crypto.subtle.exportKey("raw", keyPair.publicKey)) as ArrayBuffer
    );

    const db = createMockD1();
    const vault = new D1KeyVault(db, MASTER_KEY);
    await vault.setConfig(guildId, {
      providerId: "openai",
      providerName: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      apiKey: "sk-singlemsgkey1234567890",
    });

    const createdWorkflows: SummarizeWorkflowParams[] = [];
    const env: Env = {
      DB: db,
      SUMMARIZE_WORKFLOW: {
        create: async (opts: { id: string; params: SummarizeWorkflowParams }) => {
          createdWorkflows.push(opts.params);
          return { id: opts.id };
        },
      } as unknown as Env["SUMMARIZE_WORKFLOW"],
      DISCORD_PUBLIC_KEY: pubHex,
      DISCORD_BOT_TOKEN: "bot-token",
      DISCORD_APPLICATION_ID: "999999",
      VAULT_MASTER_KEY: MASTER_KEY,
    };

    const callTldr = async (
      id: string,
      userId: string,
      options: Array<{ name: string; type: number; value: string | number | boolean }>
    ) =>
      worker.fetch(
        await makeSignedRequest(keyPair, {
          id,
          application_id: "999999",
          token: `tok-${id}`,
          type: 2,
          guild_id: guildId,
          channel_id: channelId,
          channel: { id: channelId, name: "general" },
          app_permissions: String((1n << 10n) | (1n << 16n)),
          member: { user: { id: userId, username: `u${userId}` }, roles: [] },
          data: { name: "tldr", options },
        }),
        env,
        makeExecCtx()
      );

    // 1. Invalid target rejected ephemerally
    const invalidRes = (await (
      await callTldr("31", "101", [
        { name: "message", type: 3, value: "hello world" },
      ])
    ).json()) as { type: number; data?: { content?: string; flags?: number } };
    expect(invalidRes.type).toBe(4);
    expect(invalidRes.data?.flags).toBe(64);
    expect(invalidRes.data?.content).toContain("Invalid message link or ID");
    expect(createdWorkflows).toHaveLength(0);

    // 2. Cross-channel and cross-guild links rejected (IDOR guard)
    const wrongChRes = (await (
      await callTldr("32", "102", [
        {
          name: "message",
          type: 3,
          value: `https://discord.com/channels/${guildId}/${otherChannelId}/${targetMsgId}`,
        },
      ])
    ).json()) as { type: number; data?: { content?: string; flags?: number } };
    expect(wrongChRes.type).toBe(4);
    expect(wrongChRes.data?.flags).toBe(64);
    expect(wrongChRes.data?.content).toContain("different channel or server");

    const wrongGuildRes = (await (
      await callTldr("33", "103", [
        {
          name: "message",
          type: 3,
          value: `https://discord.com/channels/${otherGuildId}/${channelId}/${targetMsgId}`,
        },
      ])
    ).json()) as { type: number; data?: { content?: string; flags?: number } };
    expect(wrongGuildRes.type).toBe(4);
    expect(wrongGuildRes.data?.flags).toBe(64);
    expect(wrongGuildRes.data?.content).toContain("different channel or server");
    expect(createdWorkflows).toHaveLength(0);

    // 3. Valid raw ID enqueues private single_message workflow
    const rawRes = (await (
      await callTldr("34", "104", [
        { name: "message", type: 3, value: targetMsgId },
        { name: "focus", type: 3, value: "deadlines" },
        { name: "private", type: 5, value: true },
      ])
    ).json()) as { type: number; data?: { flags?: number } };
    expect(rawRes.type).toBe(5);
    expect(rawRes.data?.flags).toBe(64);
    expect(createdWorkflows[0]?.mode).toBe("single_message");
    expect(createdWorkflows[0]?.targetMessageId).toBe(targetMsgId);
    expect(createdWorkflows[0]?.scopeTag).toBe(`msg:${targetMsgId}`);
    expect(createdWorkflows[0]?.focusQuery).toBe("deadlines");
    expect(createdWorkflows[0]?.isPrivate).toBe(true);

    // 4. Valid ptb.discord.com link enqueues public single_message workflow
    const ptbRes = (await (
      await callTldr("35", "105", [
        {
          name: "message",
          type: 3,
          value: `https://ptb.discord.com/channels/${guildId}/${channelId}/${targetMsgId}`,
        },
      ])
    ).json()) as { type: number };
    expect(ptbRes.type).toBe(5);
    expect(createdWorkflows[1]?.mode).toBe("single_message");
    expect(createdWorkflows[1]?.targetMessageId).toBe(targetMsgId);
    expect(createdWorkflows[1]?.isPrivate).toBe(false);

    // Workflow test harness
    const patches = new Map<
      string,
      {
        content?: string | null;
        embeds?: Array<{
          title?: string;
          description?: string;
          color?: number;
          fields?: Array<{ name: string; value: string }>;
          footer?: { text: string };
        }>;
        components?: Array<{
          components?: Array<{ custom_id?: string; label?: string }>;
        }>;
        allowed_mentions?: { parse: string[] };
      }
    >();
    const capturedPrompts: string[] = [];
    let llmCalls = 0;
    const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);

    let scenario:
      | "not_found"
      | "video_only"
      | "img_404"
      | "tall_403_fallback"
      | "long_text"
      | "image_only_reject"
      | "mixed_fallback"
      | "mixed_happy" = "not_found";
    let currentEditedTimestamp: string | null = null;
    const longParagraph = "DETAILED_CLAUSE ".repeat(80); // > 1200 chars
    const capturedImageUrls: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/webhooks/999999/")) {
        const tok = url.split("/webhooks/999999/")[1]?.split("/")[0] ?? "";
        patches.set(tok, JSON.parse(String(init?.body ?? "{}")));
        return Response.json({});
      }
      if (url.includes(`/channels/${channelId}/messages/${targetMsgId}`)) {
        if (scenario === "not_found") {
          return new Response("Unknown Message", { status: 404 });
        }
        if (scenario === "video_only") {
          return Response.json({
            id: targetMsgId,
            channel_id: channelId,
            author: { id: "7", username: "alice" },
            content: "",
            attachments: [
              {
                filename: "clip.mp4",
                content_type: "video/mp4",
                proxy_url:
                  "https://media.discordapp.net/attachments/1/2/clip.mp4?ex=1",
              },
            ],
          });
        }
        if (scenario === "long_text") {
          return Response.json({
            id: targetMsgId,
            channel_id: channelId,
            edited_timestamp: currentEditedTimestamp,
            author: { id: "7", username: "alice", global_name: "Alice" },
            content: `Rollout note: ${longParagraph} END_MARKER`,
            embeds: [
              {
                type: "rich",
                title: "Release Checklist",
                description: "Verify D1 schema before switching traffic.",
                fields: [
                  { name: "Owner", value: "Bob", inline: true },
                  { name: "Deadline", value: "Friday 17:00 UTC", inline: true },
                ],
                footer: { text: "v2.1 staging" },
              },
            ],
            message_snapshots: [
              {
                message: {
                  content: "Forwarded context from ops: latency < 35ms.",
                },
              },
            ],
          });
        }
        if (scenario === "img_404") {
          return Response.json({
            id: targetMsgId,
            channel_id: channelId,
            author: { id: "7", username: "alice", global_name: "Alice" },
            content: "",
            attachments: [
              {
                filename: "missing.png",
                content_type: "image/png",
                proxy_url:
                  "https://media.discordapp.net/attachments/1/2/missing.png?ex=1",
                url: "https://cdn.discordapp.com/attachments/1/2/missing.png?ex=1",
              },
            ],
          });
        }
        if (scenario === "tall_403_fallback") {
          return Response.json({
            id: targetMsgId,
            channel_id: channelId,
            author: { id: "7", username: "alice", global_name: "Alice" },
            content: "",
            attachments: [
              {
                filename: "tall-text.jpg",
                content_type: "image/jpeg; charset=utf-8",
                proxy_url:
                  "https://media.discordapp.net/attachments/1/2/tall-text.jpg?ex=1&hm=xyz",
                url: "https://cdn.discordapp.com/attachments/1/2/tall-text.jpg?ex=1&hm=xyz",
                width: 412,
                height: 1024,
                size: 185307,
              },
            ],
          });
        }
        if (scenario === "image_only_reject") {
          return Response.json({
            id: targetMsgId,
            channel_id: channelId,
            author: { id: "7", username: "alice", global_name: "Alice" },
            content: "",
            attachments: [
              {
                filename: "only.png",
                content_type: "image/png",
                proxy_url:
                  "https://media.discordapp.net/attachments/1/2/only.png?ex=1",
              },
            ],
          });
        }
        return Response.json({
          id: targetMsgId,
          channel_id: channelId,
          author: { id: "7", username: "alice", global_name: "Alice" },
          content: "Hey <@88> check this <:alert:12345> stack trace",
          mentions: [{ id: "88", username: "bob_dev", global_name: "Bob" }],
          attachments: [
            {
              filename: "trace.png",
              content_type: "image/png",
              description: "Worker error trace",
              proxy_url:
                "https://media.discordapp.net/attachments/1/2/trace.png?ex=1",
            },
          ],
        });
      }
      if (
        url.includes("media.discordapp.net") ||
        url.includes("cdn.discordapp.com")
      ) {
        if (scenario === "img_404") {
          return new Response("Not Found", { status: 404 });
        }
        if (scenario === "tall_403_fallback") {
          return new Response("Forbidden", { status: 403 });
        }
        return new Response(tinyJpeg, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      if (url.includes("/chat/completions")) {
        llmCalls += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: Array<{ content: unknown }>;
        };
        const userContent = body.messages?.[1]?.content;
        if (typeof userContent === "string") {
          capturedPrompts.push(userContent);
        } else if (Array.isArray(userContent)) {
          capturedPrompts.push(
            (userContent[0] as { text?: string })?.text ?? ""
          );
          for (const part of userContent as Array<{
            type: string;
            image_url?: { url?: string };
          }>) {
            if (part.type === "image_url" && part.image_url?.url) {
              capturedImageUrls.push(part.image_url.url);
            }
          }
        }
        const hasMultimodal = (body.messages ?? []).some((m) =>
          Array.isArray(m.content)
        );
        if (
          (scenario === "image_only_reject" || scenario === "mixed_fallback") &&
          hasMultimodal
        ) {
          return new Response(
            JSON.stringify({ error: { message: "image_url not supported" } }),
            { status: 422 }
          );
        }
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  overview:
                    scenario === "long_text"
                      ? `Release note summary (${currentEditedTimestamp ?? "v1"}).`
                      : "Error trace from staging deployment.",
                  key_points:
                    scenario === "long_text"
                      ? [
                          "D1 schema must be verified before cutover",
                          "Deadline is Friday 17:00 UTC",
                        ]
                      : ["Staging worker raised a DB binding error"],
                  action_items:
                    scenario === "long_text"
                      ? ["Bob validates staging before Friday"]
                      : [],
                  images:
                    scenario === "mixed_happy"
                      ? [
                          {
                            label: "trace.png",
                            summary: "Shows a D1 binding error.",
                            extracted_text: "Error: DB undefined @everyone",
                          },
                        ]
                      : [],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 45, completion_tokens: 30 },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const wf = new SummarizeWorkflow(makeExecCtx(), env);
    const fakeStep = {
      do: async (_name: string, _cfg: unknown, fn: () => Promise<unknown>) =>
        fn(),
    };

    const runMsgJob = async (
      jobId: string,
      token: string,
      extra: Partial<SummarizeWorkflowParams> = {}
    ) =>
      wf.run(
        {
          payload: {
            ...createdWorkflows[1]!,
            jobId,
            interactionToken: token,
            ...extra,
          },
        } as unknown as Parameters<typeof wf.run>[0],
        fakeStep as unknown as Parameters<typeof wf.run>[1]
      );

    // 5. 404 returns friendly not found message
    scenario = "not_found";
    await runMsgJob("msg-404", "tok-404");
    expect(patches.get("tok-404")?.content).toContain(
      "Could not find that message in this channel"
    );
    expect(llmCalls).toBe(0);

    // 6. Video-only exits early with 0 LLM calls
    scenario = "video_only";
    await runMsgJob("msg-vid", "tok-vid");
    expect(patches.get("tok-vid")?.content).toContain(
      "no readable text or supported images"
    );
    expect(llmCalls).toBe(0);

    // 6b. Image-only attachment returning 404 reports single_msg_media_failed (not single_msg_empty)
    scenario = "img_404";
    await runMsgJob("msg-img-404", "tok-img-404", {
      scopeTag: `msg:${targetMsgId}:img404`,
      bypassCache: true,
    });
    expect(patches.get("tok-img-404")?.content).toContain(
      "could not load them from Discord CDN"
    );
    expect(llmCalls).toBe(0);

    // 6c. Tall 412x1024 attachment blocked with HTTP 403 falls back to signed cdn.discordapp.com URL
    scenario = "tall_403_fallback";
    await runMsgJob("msg-tall-403", "tok-tall-403", {
      scopeTag: `msg:${targetMsgId}:tall403`,
      bypassCache: true,
    });
    expect(llmCalls).toBe(1);
    expect(capturedImageUrls[capturedImageUrls.length - 1]).toBe(
      "https://cdn.discordapp.com/attachments/1/2/tall-text.jpg?ex=1&hm=xyz"
    );
    expect(patches.get("tok-tall-403")?.embeds?.[0]?.title).toBe(
      "Message Summary | #general"
    );
    expect(patches.get("tok-tall-403")?.embeds?.[0]?.footer?.text).toContain(
      "1 image(s) |"
    );
    llmCalls = 0;

    // 7. Long text + embed + forwarded snapshot preserves >800 chars, saves Regenerate session, hits cache, busts on edited_timestamp
    scenario = "long_text";
    currentEditedTimestamp = null;
    await runMsgJob("msg-long-1", "tok-long-1");
    expect(llmCalls).toBe(1);
    const sentLongPrompt = capturedPrompts[capturedPrompts.length - 1] ?? "";
    expect(sentLongPrompt.length).toBeGreaterThan(1200);
    expect(sentLongPrompt).toContain("END_MARKER");
    expect(sentLongPrompt).toContain("Release Checklist");
    expect(sentLongPrompt).toContain("Deadline: Friday 17:00 UTC");
    expect(sentLongPrompt).toContain(
      "[Forwarded message]\nForwarded context from ops: latency < 35ms."
    );
    const longPatch = patches.get("tok-long-1");
    expect(longPatch?.embeds?.[0]?.title).toBe("Message Summary | #general");
    expect(longPatch?.embeds?.[0]?.fields?.[0]?.name).toBe("Key points");
    expect(longPatch?.embeds?.[0]?.fields?.[1]?.name).toBe("Action items");
    const regenCustomId =
      longPatch?.components?.[0]?.components?.[0]?.custom_id ?? "";
    expect(regenCustomId.startsWith("sum:regen:")).toBe(true);

    // Cache hit (same edited_timestamp) -> 0 new LLM calls
    await runMsgJob("msg-long-cache", "tok-long-cache");
    expect(llmCalls).toBe(1);
    expect(patches.get("tok-long-cache")?.embeds?.[0]?.footer?.text).toContain(
      "| cache"
    );

    // Cache bust when message is edited
    currentEditedTimestamp = "2026-01-02T12:00:00Z";
    await runMsgJob("msg-long-edited", "tok-long-edited");
    expect(llmCalls).toBe(2);
    expect(patches.get("tok-long-edited")?.embeds?.[0]?.description).toContain(
      "2026-01-02T12:00:00Z"
    );

    // 8. Regenerate button re-enqueues mode="single_message" with bypassCache=true
    // Release the earlier unused enqueue lease so guild concurrency slot (max 2) allows Regenerate.
    await db
      .prepare("DELETE FROM active_jobs WHERE job_id = ?")
      .bind(createdWorkflows[0]!.jobId)
      .run();
    const regenRes = await worker.fetch(
      await makeSignedRequest(keyPair, {
        id: "36",
        application_id: "999999",
        token: "tok-regen-btn",
        type: 3,
        guild_id: guildId,
        channel_id: channelId,
        app_permissions: String((1n << 10n) | (1n << 16n)),
        member: { user: { id: "106", username: "u106" }, roles: [] },
        data: { custom_id: regenCustomId, component_type: 2 },
      }),
      env,
      makeExecCtx()
    );
    expect(((await regenRes.json()) as { type: number }).type).toBe(7);
    const regenWf = createdWorkflows[createdWorkflows.length - 1];
    expect(regenWf?.mode).toBe("single_message");
    expect(regenWf?.targetMessageId).toBe(targetMsgId);
    expect(regenWf?.bypassCache).toBe(true);

    // 9. Image-only rejected by text-only model -> single_msg_vision_unsupported, NOT cached
    scenario = "image_only_reject";
    await runMsgJob("msg-img-rej", "tok-img-rej", {
      scopeTag: `msg:${targetMsgId}:rej`,
      bypassCache: true,
    });
    expect(patches.get("tok-img-rej")?.content).toContain(
      "The active model (`gpt-4o-mini`) does not support image input."
    );
    const rejCacheRow = await db
      .prepare("SELECT result_json FROM summary_cache WHERE cache_key = ?")
      .bind(
        makeSummaryCacheKey({
          guildId,
          channelId,
          latestMessageId: `${targetMsgId}:`,
          scopeTag: `msg:${targetMsgId}:rej`,
          languageCode: "en",
          modelId: "gpt-4o-mini",
        })
      )
      .first<{ result_json: string }>();
    expect(rejCacheRow).toBeNull();

    // 10. Mixed text+image vision fallback still summarizes text with fallback note and caches
    scenario = "mixed_fallback";
    await runMsgJob("msg-mix-fb", "tok-mix-fb", {
      scopeTag: `msg:${targetMsgId}:fb`,
      bypassCache: true,
    });
    expect(patches.get("tok-mix-fb")?.embeds?.[0]?.description).toContain(
      "does not accept image input, so attached images were skipped."
    );
    const fbCacheRow = await db
      .prepare("SELECT result_json FROM summary_cache WHERE cache_key = ?")
      .bind(
        makeSummaryCacheKey({
          guildId,
          channelId,
          latestMessageId: `${targetMsgId}:`,
          scopeTag: `msg:${targetMsgId}:fb`,
          languageCode: "en",
          modelId: "gpt-4o-mini",
        })
      )
      .first<{ result_json: string }>();
    expect(
      (JSON.parse(fbCacheRow?.result_json ?? "{}") as { visionFallback?: boolean })
        .visionFallback
    ).toBe(true);

    // 11. Mixed text+image happy path + caption cleanup + active_jobs lease release
    scenario = "mixed_happy";
    const firstJobId = createdWorkflows[1]!.jobId;
    await runMsgJob(firstJobId, "tok-mix-happy", {
      scopeTag: `msg:${targetMsgId}:happy`,
      bypassCache: true,
    });

    expect(capturedPrompts[capturedPrompts.length - 1]).toContain(
      "Hey @Bob check this :alert: stack trace"
    );
    const happyPatch = patches.get("tok-mix-happy");
    expect(happyPatch?.content).toBeNull();
    expect(happyPatch?.allowed_mentions).toEqual({ parse: [] });
    expect(happyPatch?.embeds?.[0]?.title).toBe("Message Summary | #general");
    expect(happyPatch?.embeds?.[0]?.description).toContain(
      `https://discord.com/channels/${guildId}/${channelId}/${targetMsgId}`
    );
    const traceField = happyPatch?.embeds?.[0]?.fields?.find(
      (f) => f.name === "trace.png"
    );
    expect(traceField?.value).toContain("Error: DB undefined @\u200beveryone");
    expect(happyPatch?.embeds?.[0]?.footer?.text).toContain("1 image(s) |");

    const remainingLease = await db
      .prepare("SELECT COUNT(*) AS cnt FROM active_jobs WHERE job_id = ?")
      .bind(firstJobId)
      .first<{ cnt: number }>();
    expect(remainingLease?.cnt).toBe(0);
  });
});
