import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { SummarizeWorkflow } from "../src/index";
import type { Env, SummarizeWorkflowParams } from "../src/env";
import { D1KeyVault } from "../src/security/vault";
import { makeSummaryCacheKey } from "../src/storage/d1-store";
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

  it("handles /tldr images_only:True scopeTag separation, no-images early exit, and visionFallback propagation", async () => {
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
      apiKey: "sk-imagesonlykey1234567890",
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

    const tldrImgRes = await worker.fetch(
      await makeSignedRequest(keyPair, {
        id: "10",
        application_id: "999999",
        token: "tok-img-only",
        type: 2,
        guild_id: "100",
        channel_id: "200",
        channel: { id: "200", name: "design" },
        app_permissions: String((1n << 10n) | (1n << 16n)),
        member: { user: { id: "55", username: "bob" }, roles: [] },
        data: {
          name: "tldr",
          options: [
            { name: "count", type: 4, value: 50 },
            { name: "images_only", type: 5, value: true },
          ],
        },
      }),
      env,
      makeExecCtx()
    );
    expect(((await tldrImgRes.json()) as { type: number }).type).toBe(5);
    expect(createdWorkflows).toHaveLength(1);
    expect(createdWorkflows[0]?.imagesOnly).toBe(true);
    expect(createdWorkflows[0]?.scopeTag).toBe("count:50:images");

    const textCacheKey = makeSummaryCacheKey({
      guildId: "100",
      channelId: "200",
      latestMessageId: "5001",
      scopeTag: "count:50",
      languageCode: "en",
      modelId: "deepseek-chat",
    });
    const imgCacheKey = makeSummaryCacheKey({
      guildId: "100",
      channelId: "200",
      latestMessageId: "5001",
      scopeTag: "count:50:images",
      languageCode: "en",
      modelId: "deepseek-chat",
    });
    expect(imgCacheKey).not.toBe(textCacheKey);

    // Workflow early exit when imagesOnly=true and no media candidates exist
    const earlyPatches: Array<{ content?: string }> = [];
    let llmCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/channels/200/messages")) {
        return Response.json([
          {
            id: "7001",
            type: 0,
            author: { id: "42", username: "alice" },
            content: "Plain text only discussion",
            timestamp: "2026-01-01T10:00:00Z",
          },
        ]);
      }
      if (url.includes("/guilds/100/channels")) {
        return Response.json([{ id: "200", name: "design" }]);
      }
      if (url.includes("/chat/completions")) {
        llmCalls += 1;
        return Response.json({});
      }
      if (url.includes("/webhooks/999999/tok-early/messages/@original")) {
        earlyPatches.push(JSON.parse(String(init?.body ?? "{}")));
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
          jobId: "job-img-early",
          guildId: "100",
          channelId: "200",
          channelName: "design",
          requesterId: "55",
          requesterDisplay: "bob",
          applicationId: "999999",
          interactionToken: "tok-early",
          count: 50,
          imagesOnly: true,
          scopeTag: "count:50:images",
          isPrivate: false,
          bypassCache: false,
        },
      } as unknown as Parameters<typeof wf.run>[0],
      fakeStep as unknown as Parameters<typeof wf.run>[1]
    );

    expect(llmCalls).toBe(0);
    expect(earlyPatches[earlyPatches.length - 1]?.content).toContain(
      "No supported images or screenshots were found in the selected range"
    );

    // Single-Pass propagates imagesAnalyzed, visionFallback, imageSummaries, and persists imagesOnly in session meta
    vi.restoreAllMocks();
    const spPatches: Array<{
      embeds?: Array<{
        description?: string;
        fields?: Array<{ name: string; value: string }>;
      }>;
    }> = [];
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
          imagesOnly: true,
          scopeTag: "count:50:images",
          isPrivate: false,
          bypassCache: true,
        },
      } as unknown as Parameters<typeof wf.run>[0],
      fakeStep as unknown as Parameters<typeof wf.run>[1]
    );

    const spFinal = spPatches[spPatches.length - 1]?.embeds?.[0];
    expect(spFinal?.fields?.some((f) => f.name === "Images & screenshots")).toBe(
      true
    );
    expect(spFinal?.description).not.toContain("does not accept image input");

    const cachedRow = await db
      .prepare("SELECT result_json FROM summary_cache ORDER BY expires_at_ms DESC LIMIT 1")
      .first<{ result_json: string }>();
    const cachedSummary = JSON.parse(cachedRow?.result_json ?? "{}") as {
      imagesAnalyzed?: number;
      visionFallback?: boolean;
      imageSummaries?: unknown[];
    };
    expect(cachedSummary.imagesAnalyzed).toBe(1);
    expect(cachedSummary.visionFallback).toBe(false);
    expect(cachedSummary.imageSummaries).toHaveLength(1);

    const sessionRow = await db
      .prepare("SELECT meta_json FROM summary_sessions ORDER BY expires_at_ms DESC LIMIT 1")
      .first<{ meta_json: string }>();
    const sessionMeta = JSON.parse(sessionRow?.meta_json ?? "{}") as {
      imagesOnly?: boolean;
      scopeTag?: string;
    };
    expect(sessionMeta.imagesOnly).toBe(true);
    expect(sessionMeta.scopeTag).toBe("count:50:images");

    // Map-Reduce (standard /tldr) propagates visionFallback note to final embed
    vi.restoreAllMocks();
    const mrPatches: Array<{ content?: string; embeds?: Array<{ description?: string }> }> = [];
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
          imagesOnly: false,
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

    // Single-Pass imagesOnly=true when all image downloads fail exits early without calling LLM
    vi.restoreAllMocks();
    const dlFailPatches: Array<{ content?: string }> = [];
    let dlFailLlmCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/channels/200/messages")) {
        return Response.json([
          {
            id: "8501",
            type: 0,
            author: { id: "42", username: "alice" },
            content: "Broken image link",
            attachments: [
              {
                filename: "dead.png",
                content_type: "image/png",
                proxy_url:
                  "https://media.discordapp.net/attachments/1/2/dead.png?ex=1",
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
        return new Response("not found", { status: 404 });
      }
      if (url.includes("/chat/completions")) {
        dlFailLlmCalls += 1;
        return Response.json({});
      }
      if (url.includes("/webhooks/999999/tok-dl-fail/messages/@original")) {
        dlFailPatches.push(JSON.parse(String(init?.body ?? "{}")));
        return Response.json({});
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await wf.run(
      {
        payload: {
          jobId: "job-dl-fail",
          guildId: "100",
          channelId: "200",
          channelName: "design",
          requesterId: "55",
          requesterDisplay: "bob",
          applicationId: "999999",
          interactionToken: "tok-dl-fail",
          count: 50,
          imagesOnly: true,
          scopeTag: "count:50:images",
          isPrivate: false,
          bypassCache: true,
        },
      } as unknown as Parameters<typeof wf.run>[0],
      fakeStep as unknown as Parameters<typeof wf.run>[1]
    );
    expect(dlFailLlmCalls).toBe(0);
    expect(dlFailPatches[dlFailPatches.length - 1]?.content).toContain(
      "No supported images or screenshots were found"
    );

    // Single-Pass imagesOnly=true when model rejects vision returns ocr_vision_unsupported and skips cache
    vi.restoreAllMocks();
    const rejPatches: Array<{ content?: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/channels/200/messages")) {
        return Response.json([
          {
            id: "8601",
            type: 0,
            author: { id: "42", username: "alice" },
            content: "Screenshot",
            attachments: [
              {
                filename: "cap.png",
                content_type: "image/png",
                proxy_url:
                  "https://media.discordapp.net/attachments/1/2/cap.png?ex=1",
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
        return new Response(tinyJpeg, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      if (url.includes("/chat/completions")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: Array<{ content: unknown }>;
        };
        if ((body.messages ?? []).some((m) => Array.isArray(m.content))) {
          return new Response(
            JSON.stringify({ error: { message: "image_url not supported" } }),
            { status: 422 }
          );
        }
        return Response.json({
          choices: [{ message: { content: '{"overview":"text fallback"}' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
      }
      if (url.includes("/webhooks/999999/tok-rej-img/messages/@original")) {
        rejPatches.push(JSON.parse(String(init?.body ?? "{}")));
        return Response.json({});
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await wf.run(
      {
        payload: {
          jobId: "job-rej-img",
          guildId: "100",
          channelId: "200",
          channelName: "design",
          requesterId: "55",
          requesterDisplay: "bob",
          applicationId: "999999",
          interactionToken: "tok-rej-img",
          count: 50,
          imagesOnly: true,
          scopeTag: "count:50:images-rej",
          isPrivate: false,
          bypassCache: true,
        },
      } as unknown as Parameters<typeof wf.run>[0],
      fakeStep as unknown as Parameters<typeof wf.run>[1]
    );
    expect(rejPatches[rejPatches.length - 1]?.content).toContain(
      "The active model (`deepseek-chat`) does not support image input."
    );
    const rejCacheRow = await db
      .prepare("SELECT result_json FROM summary_cache WHERE cache_key = ?")
      .bind(
        makeSummaryCacheKey({
          guildId: "100",
          channelId: "200",
          latestMessageId: "8601",
          scopeTag: "count:50:images-rej",
          languageCode: "en",
          modelId: "deepseek-chat",
        })
      )
      .first<{ result_json: string }>();
    expect(rejCacheRow).toBeNull();
  });

  it("enqueues Summarize images via workflow with fast pre-check, concurrency guard, and caption cleanup", async () => {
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
      providerId: "openai",
      providerName: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      apiKey: "sk-ocrcontextkey1234567890",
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

    // 1. Fast pre-check rejects video-only resolved message ephemerally with 0 workflow created
    const res1 = await worker.fetch(
      await makeSignedRequest(keyPair, {
        id: "21",
        application_id: "999999",
        token: "tok-ocr-none",
        type: 2,
        guild_id: "100",
        channel_id: "200",
        channel: { id: "200", name: "general" },
        app_permissions: String((1n << 10n) | (1n << 16n)),
        member: { user: { id: "101", username: "u1" }, roles: [] },
        data: {
          name: "Summarize images",
          type: 3,
          target_id: "9001",
          resolved: {
            messages: {
              "9001": {
                id: "9001",
                author: { id: "7", username: "alice" },
                content: "Just a clip",
                attachments: [
                  {
                    filename: "clip.mp4",
                    content_type: "video/mp4",
                    proxy_url:
                      "https://media.discordapp.net/attachments/1/2/clip.mp4?ex=1",
                  },
                ],
              },
            },
          },
        },
      }),
      env,
      makeExecCtx()
    );
    const body1 = (await res1.json()) as {
      type: number;
      data?: { content?: string; flags?: number };
    };
    expect(body1.type).toBe(4);
    expect(body1.data?.flags).toBe(64);
    expect(body1.data?.content).toBe(
      "That message has no supported static images or GIFs to summarize"
    );
    expect(createdWorkflows).toHaveLength(0);

    // 2. Valid image message enqueues workflow with mode="image_ocr" and defers
    const res2 = await worker.fetch(
      await makeSignedRequest(keyPair, {
        id: "22",
        application_id: "999999",
        token: "tok-ocr-enqueue",
        type: 2,
        guild_id: "100",
        channel_id: "200",
        channel: { id: "200", name: "general" },
        app_permissions: String((1n << 10n) | (1n << 16n)),
        member: { user: { id: "102", username: "u2" }, roles: [] },
        data: {
          name: "Summarize images",
          type: 3,
          target_id: "9003",
          resolved: {
            messages: {
              "9003": {
                id: "9003",
                author: { id: "7", username: "alice" },
                content: "Screenshot",
                attachments: [
                  {
                    filename: "trace.png",
                    content_type: "image/png",
                    proxy_url:
                      "https://media.discordapp.net/attachments/1/2/trace.png?ex=1",
                  },
                ],
              },
            },
          },
        },
      }),
      env,
      makeExecCtx()
    );
    expect(((await res2.json()) as { type: number }).type).toBe(5);
    expect(createdWorkflows).toHaveLength(1);
    expect(createdWorkflows[0]?.mode).toBe("image_ocr");
    expect(createdWorkflows[0]?.targetMessageId).toBe("9003");
    const firstJobId = createdWorkflows[0]!.jobId;

    // 3. Guild concurrency limit blocks excess OCR jobs
    await db
      .prepare(
        "INSERT INTO active_jobs (job_id, guild_id, expires_at_ms) VALUES (?, ?, ?)"
      )
      .bind("ocr-other-busy", "100", Date.now() + 60_000)
      .run();
    const resBusy = await worker.fetch(
      await makeSignedRequest(keyPair, {
        id: "23",
        application_id: "999999",
        token: "tok-ocr-busy",
        type: 2,
        guild_id: "100",
        channel_id: "200",
        channel: { id: "200", name: "general" },
        app_permissions: String((1n << 10n) | (1n << 16n)),
        member: { user: { id: "103", username: "u3" }, roles: [] },
        data: { name: "Summarize images", type: 3, target_id: "9004" },
      }),
      env,
      makeExecCtx()
    );
    const bodyBusy = (await resBusy.json()) as {
      type: number;
      data?: { content?: string; flags?: number };
    };
    expect(bodyBusy.type).toBe(4);
    expect(bodyBusy.data?.flags).toBe(64);
    expect(bodyBusy.data?.content).toContain("concurrent summary limit");
    expect(createdWorkflows).toHaveLength(1);

    // 4. Execute SummarizeWorkflow mode="image_ocr" (vision unsupported + happy path with caption cleanup)
    const patches = new Map<string, Record<string, unknown>>();
    const capturedUserTexts: string[] = [];
    const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    let llmMode: "reject_vision" | "happy" = "reject_vision";

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/webhooks/999999/")) {
        const tok = url.split("/webhooks/999999/")[1]?.split("/")[0] ?? "";
        patches.set(tok, JSON.parse(String(init?.body ?? "{}")));
        return Response.json({});
      }
      if (url.includes("/channels/200/messages/9003")) {
        return Response.json({
          id: "9003",
          channel_id: "200",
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
        const userContent = body.messages?.[1]?.content;
        if (Array.isArray(userContent)) {
          const firstText = (userContent[0] as { text?: string })?.text ?? "";
          capturedUserTexts.push(firstText);
        }
        const hasMultimodal = (body.messages ?? []).some((m) =>
          Array.isArray(m.content)
        );
        if (llmMode === "reject_vision" && hasMultimodal) {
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
                  overview: "Error trace from staging deployment.",
                  images: [
                    {
                      label: "trace.png",
                      summary: "Shows a D1 binding error.",
                      extracted_text: "Error: DB undefined @everyone",
                    },
                  ],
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

    // Vision rejected
    llmMode = "reject_vision";
    await wf.run(
      {
        payload: {
          ...createdWorkflows[0]!,
          jobId: "ocr-rej",
          interactionToken: "tok-ocr-novision",
        },
      } as unknown as Parameters<typeof wf.run>[0],
      fakeStep as unknown as Parameters<typeof wf.run>[1]
    );
    expect(patches.get("tok-ocr-novision")?.content).toContain(
      "The active model (`gpt-4o-mini`) does not support image input."
    );

    // Happy path + release active_jobs lease
    llmMode = "happy";
    await wf.run(
      {
        payload: {
          ...createdWorkflows[0]!,
          interactionToken: "tok-ocr-happy",
        },
      } as unknown as Parameters<typeof wf.run>[0],
      fakeStep as unknown as Parameters<typeof wf.run>[1]
    );

    expect(capturedUserTexts[capturedUserTexts.length - 1]).toContain(
      "Hey @Bob check this :alert: stack trace"
    );
    const happyPatch = patches.get("tok-ocr-happy") as {
      content?: string | null;
      embeds?: Array<{
        title?: string;
        description?: string;
        fields?: Array<{ name: string; value: string }>;
        footer?: { text: string };
      }>;
      allowed_mentions?: { parse: string[] };
    };
    expect(happyPatch.content).toBeNull();
    expect(happyPatch.allowed_mentions).toEqual({ parse: [] });
    expect(happyPatch.embeds?.[0]?.title).toBe("Image Summary | #general");
    expect(happyPatch.embeds?.[0]?.description).toContain(
      "https://discord.com/channels/100/200/9003"
    );
    expect(happyPatch.embeds?.[0]?.fields?.[0]?.name).toBe("trace.png");
    expect(happyPatch.embeds?.[0]?.fields?.[0]?.value).toContain(
      "Error: DB undefined @\u200beveryone"
    );
    expect(happyPatch.embeds?.[0]?.footer?.text).toContain("1 image(s)");

    const remainingLease = await db
      .prepare("SELECT COUNT(*) AS cnt FROM active_jobs WHERE job_id = ?")
      .bind(firstJobId)
      .first<{ cnt: number }>();
    expect(remainingLease?.cnt).toBe(0);
  });
});
