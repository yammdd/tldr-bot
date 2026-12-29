import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyDiscordRequest } from "../src/security/discord-verify";
import {
  checkRoleAboveBot,
  hasChannelHistoryPermission,
} from "../src/security/permissions";
import { redactSecrets } from "../src/security/redactor";
import {
  EndpointSecurityError,
  normalizeBaseUrl,
  safeFetch,
  validateEndpointUrl,
} from "../src/security/ssrf";
import { D1KeyVault } from "../src/security/vault";
import { createMockD1 } from "./helpers/mock-d1";

const MASTER_KEY = "test-master-key-with-plenty-of-entropy-123456";

function bytesToHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

describe("Ed25519 Discord signature verification", () => {
  it("accepts valid signature and rejects tampered body or bad headers", async () => {
    const keyPair = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const rawPub = await crypto.subtle.exportKey("raw", keyPair.publicKey);
    const pubHex = bytesToHex(rawPub as ArrayBuffer);

    const timestamp = "1735000000";
    const body = JSON.stringify({ type: 1 });
    const sigBuf = await crypto.subtle.sign(
      "Ed25519",
      keyPair.privateKey,
      new TextEncoder().encode(timestamp + body)
    );
    const sigHex = bytesToHex(sigBuf);

    expect(await verifyDiscordRequest(pubHex, sigHex, timestamp, body)).toBe(
      true
    );
    expect(
      await verifyDiscordRequest(pubHex, sigHex, timestamp, '{"type":2}')
    ).toBe(false);
    expect(await verifyDiscordRequest(pubHex, "zz" + sigHex.slice(2), timestamp, body)).toBe(
      false
    );
    expect(await verifyDiscordRequest(pubHex, null, timestamp, body)).toBe(false);
    expect(await verifyDiscordRequest(pubHex, sigHex, "not-digits", body)).toBe(
      false
    );
  });
});

describe("D1KeyVault AES-256-GCM + HKDF isolation", () => {
  it("rejects master keys shorter than 32 characters", () => {
    const db = createMockD1();
    expect(() => new D1KeyVault(db, "too-short")).toThrow(/32 characters/);
  });

  it("supports write-only set/get/updateModel/delete without leaking api key", async () => {
    const db = createMockD1();
    const vault = new D1KeyVault(db, MASTER_KEY);

    const status = await vault.setConfig("123456789012345678", {
      providerId: "openai",
      providerName: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      apiKey: "sk-proj-supersecretkey1234567890",
    });

    expect(status.configured).toBe(true);
    expect(status.storageMode).toBe("encrypted-d1");
    expect(JSON.stringify(status)).not.toContain("sk-proj");

    const runtime = await vault.getRuntimeCredentials("123456789012345678");
    expect(runtime?.apiKey).toBe("sk-proj-supersecretkey1234567890");
    expect(runtime?.model).toBe("gpt-4o-mini");

    const updated = await vault.updateModel("123456789012345678", "gpt-5-mini");
    expect(updated.model).toBe("gpt-5-mini");

    expect(await vault.deleteConfig("123456789012345678")).toBe(true);
    expect(await vault.deleteConfig("123456789012345678")).toBe(false);
    expect((await vault.getPublicStatus("123456789012345678")).configured).toBe(
      false
    );
  });

  it("rejects wrong master key and cross-guild ciphertext swaps", async () => {
    const db = createMockD1();
    const vault = new D1KeyVault(db, MASTER_KEY);
    await vault.setConfig("111111111111111111", {
      providerId: "gemini",
      providerName: "Google Gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: "gemini-2.5-flash",
      apiKey: "AIzaSySecretKeyValue1234567890",
    });

    const wrongVault = new D1KeyVault(
      db,
      "different-master-key-with-plenty-of-entropy-999"
    );
    await expect(
      wrongVault.getRuntimeCredentials("111111111111111111")
    ).rejects.toThrow(/Failed to unlock vault/);

    // Copy ciphertext from guild 111 into guild 222 to test AAD binding.
    const row = await db
      .prepare("SELECT nonce, ciphertext FROM guild_credentials WHERE guild_id = ?")
      .bind("111111111111111111")
      .first<{ nonce: string; ciphertext: string }>();
    await db
      .prepare(
        `INSERT INTO guild_credentials
         (guild_id, provider_id, provider_name, endpoint_host, model, nonce, ciphertext, updated_at_iso)
         VALUES (?, 'gemini', 'Google Gemini', 'example.com', 'm', ?, ?, '2026-01-01T00:00:00Z')`
      )
      .bind("222222222222222222", row!.nonce, row!.ciphertext)
      .run();

    await expect(
      vault.getRuntimeCredentials("222222222222222222")
    ).rejects.toThrow(/Corrupted or tampered/);
  });

  it("encrypts ephemeral workflow chunks bound to runId AAD", async () => {
    const db = createMockD1();
    const vault = new D1KeyVault(db, MASTER_KEY);
    const blob = await vault.encryptEphemeral("Alice: secret chat", "job-abc");
    expect(blob.ciphertext).not.toContain("secret chat");
    expect(await vault.decryptEphemeral(blob, "job-abc")).toBe(
      "Alice: secret chat"
    );
    await expect(vault.decryptEphemeral(blob, "job-other")).rejects.toThrow();
  });
});

describe("SSRF guard and safeFetch", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("strips /chat/completions suffix cleanly", () => {
    expect(
      normalizeBaseUrl("https://api.openai.com/v1/chat/completions/")
    ).toBe("https://api.openai.com/v1");
  });

  it.each([
    ["http://api.openai.com/v1", "err_ssrf_scheme"],
    ["https://user:pass@api.openai.com/v1", "err_ssrf_invalid"],
    ["https://api.openai.com/v1?key=123", "err_ssrf_invalid"],
    ["https://localhost/v1", "err_ssrf_private"],
    ["https://router.local/v1", "err_ssrf_private"],
    ["https://service.internal/v1", "err_ssrf_private"],
    ["https://127.0.0.1/v1", "err_ssrf_private"],
    ["https://10.0.0.5/v1", "err_ssrf_private"],
    ["https://172.16.0.1/v1", "err_ssrf_private"],
    ["https://192.168.1.1/v1", "err_ssrf_private"],
    ["https://169.254.169.254/latest/meta-data", "err_ssrf_private"],
    ["https://100.64.0.1/v1", "err_ssrf_private"],
    ["https://[::1]/v1", "err_ssrf_private"],
    ["https://[fc00::1]/v1", "err_ssrf_private"],
    ["https://[::ffff:127.0.0.1]/v1", "err_ssrf_private"],
    ["https://2130706433/v1", "err_ssrf_private"],
  ])("blocks %s with %s", (url, expectedCode) => {
    try {
      validateEndpointUrl(url);
      expect.unreachable(`Expected ${url} to throw`);
    } catch (err) {
      expect(err).toBeInstanceOf(EndpointSecurityError);
      expect((err as EndpointSecurityError).code).toBe(expectedCode);
    }
  });

  it("blocks redirect to private IP inside safeFetch", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "https://169.254.169.254/latest/meta-data" },
      })
    );
    await expect(
      safeFetch("https://public.example.com/v1/models", { method: "GET" })
    ).rejects.toThrow(EndpointSecurityError);
  });
});

describe("Permissions and secret redaction", () => {
  it("enforces owner and role strictly above bot", () => {
    const base = {
      guildOwnerId: "999",
      botTopRolePos: 5,
      botTopRoleName: "TL;DR Bot",
      rolePositions: { r1: 3, r2: 5, r3: 7 },
    };
    expect(
      checkRoleAboveBot({ ...base, memberId: "999", memberRoleIds: [] }).allowed
    ).toBe(true);
    expect(
      checkRoleAboveBot({ ...base, memberId: "1", memberRoleIds: ["r1"] })
        .allowed
    ).toBe(false);
    expect(
      checkRoleAboveBot({ ...base, memberId: "2", memberRoleIds: ["r2"] })
        .allowed
    ).toBe(false);
    expect(
      checkRoleAboveBot({ ...base, memberId: "3", memberRoleIds: ["r3"] })
        .allowed
    ).toBe(true);
  });

  it("checks VIEW_CHANNEL and READ_MESSAGE_HISTORY permission bits", () => {
    const both = String((1n << 10n) | (1n << 16n));
    const onlyView = String(1n << 10n);
    expect(hasChannelHistoryPermission(both)).toBe(true);
    expect(hasChannelHistoryPermission(onlyView)).toBe(false);
    expect(hasChannelHistoryPermission(undefined)).toBe(true);
  });

  it("redacts raw, URL-encoded, and provider-pattern secrets", () => {
    const secret = "custom+key/value==1234";
    const text = `Err key=${secret} enc=${encodeURIComponent(secret)} Bearer sk-proj-abcdefghijklmnop12345 AIzaSyABCDEFGHIJKLMNOPQRSTUV`;
    const clean = redactSecrets(text, [secret]);
    expect(clean).not.toContain(secret);
    expect(clean).not.toContain(encodeURIComponent(secret));
    expect(clean).not.toContain("sk-proj-");
    expect(clean).not.toContain("AIzaSy");
  });
});
