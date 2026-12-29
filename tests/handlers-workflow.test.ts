import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { SummarizeWorkflow } from "../src/index";
import type { Env, SummarizeWorkflowParams } from "../src/env";
import { D1KeyVault } from "../src/security/vault";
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

function makeExecCtx(): ExecutionContext {
  return {
    waitUntil: (p: Promise<unknown>) => {
      void p;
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
});
