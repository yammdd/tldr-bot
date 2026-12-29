export interface GuildLLMConfig {
  readonly providerId: string;
  readonly providerName: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string;
  readonly updatedAtIso: string;
}

export interface GuildConfigStatus {
  readonly configured: boolean;
  readonly storageMode: string;
  readonly providerId: string;
  readonly providerName: string;
  readonly endpointHost: string;
  readonly model: string;
  readonly updatedAtIso: string;
}

export interface EncryptedBlob {
  readonly nonce: string;
  readonly ciphertext: string;
}

const META_SALT_KEY = "kdf_salt_v3";
const META_CHECK_KEY = "key_check_v3";
const HKDF_INFO = "tldr-bot-v3-kek";
const CHECK_AAD = "tldr-bot-v3-key-check";
const CHECK_PLAINTEXT = "tldr-bot-valid-master-key";
const STORAGE_MODE = "encrypted-d1";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function safeHost(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const path = parsed.pathname.replace(/\/+$/, "");
    return path ? `${parsed.host}${path}` : parsed.host;
  } catch {
    return rawUrl;
  }
}

function guildAad(guildId: string): Uint8Array {
  return encoder.encode(`tldr-bot-v3-guild-${guildId}`);
}

function workflowAad(runId: string): Uint8Array {
  return encoder.encode(`tldr-bot-v3-workflow-${runId}`);
}

async function deriveAesKey(
  masterSecret: string,
  salt: Uint8Array
): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(masterSecret),
    { name: "HKDF" },
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info: encoder.encode(HKDF_INFO),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

async function encryptString(
  key: CryptoKey,
  plaintext: string,
  aad: Uint8Array
): Promise<EncryptedBlob> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ctBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: aad },
    key,
    encoder.encode(plaintext)
  );
  return {
    nonce: bytesToBase64(nonce),
    ciphertext: bytesToBase64(new Uint8Array(ctBuf)),
  };
}

async function decryptString(
  key: CryptoKey,
  blob: EncryptedBlob,
  aad: Uint8Array
): Promise<string> {
  const plainBuf = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: base64ToBytes(blob.nonce),
      additionalData: aad,
    },
    key,
    base64ToBytes(blob.ciphertext)
  );
  return decoder.decode(plainBuf);
}

/**
 * Write-only per-guild AES-256-GCM credential vault stored in Cloudflare D1.
 * Uses HKDF-SHA256 for sub-millisecond KEK derivation within Free Tier CPU limits.
 */
export class D1KeyVault {
  readonly storageMode = STORAGE_MODE;
  private readonly db: D1Database;
  private readonly masterSecret: string;
  private kekPromise: Promise<CryptoKey> | null = null;

  constructor(db: D1Database, masterKey: string) {
    const trimmed = (masterKey ?? "").trim();
    if (trimmed.length < 32) {
      throw new Error(
        "VAULT_MASTER_KEY must be at least 32 characters long."
      );
    }
    this.db = db;
    this.masterSecret = trimmed;
  }

  private getKey(): Promise<CryptoKey> {
    if (!this.kekPromise) {
      this.kekPromise = this.initCipher().catch((err: unknown) => {
        this.kekPromise = null;
        throw err;
      });
    }
    return this.kekPromise;
  }

  private async initCipher(): Promise<CryptoKey> {
    const saltRow = await this.db
      .prepare("SELECT value FROM vault_meta WHERE key = ?")
      .bind(META_SALT_KEY)
      .first<{ value: string }>();

    if (!saltRow) {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const key = await deriveAesKey(this.masterSecret, salt);
      const checkBlob = await encryptString(
        key,
        CHECK_PLAINTEXT,
        encoder.encode(CHECK_AAD)
      );
      const packedCheck = `${checkBlob.nonce}.${checkBlob.ciphertext}`;
      await this.db.batch([
        this.db
          .prepare(
            "INSERT OR IGNORE INTO vault_meta (key, value) VALUES (?, ?)"
          )
          .bind(META_SALT_KEY, bytesToBase64(salt)),
        this.db
          .prepare(
            "INSERT OR IGNORE INTO vault_meta (key, value) VALUES (?, ?)"
          )
          .bind(META_CHECK_KEY, packedCheck),
      ]);
      // Re-read in case of concurrent cold-start initialization
      const finalSaltRow = await this.db
        .prepare("SELECT value FROM vault_meta WHERE key = ?")
        .bind(META_SALT_KEY)
        .first<{ value: string }>();
      const finalKey = finalSaltRow
        ? await deriveAesKey(
            this.masterSecret,
            base64ToBytes(finalSaltRow.value)
          )
        : key;
      await this.verifySentinel(finalKey);
      return finalKey;
    }

    const key = await deriveAesKey(
      this.masterSecret,
      base64ToBytes(saltRow.value)
    );
    await this.verifySentinel(key);
    return key;
  }

  private async verifySentinel(key: CryptoKey): Promise<void> {
    const checkRow = await this.db
      .prepare("SELECT value FROM vault_meta WHERE key = ?")
      .bind(META_CHECK_KEY)
      .first<{ value: string }>();
    if (!checkRow) return;

    const sep = checkRow.value.indexOf(".");
    if (sep <= 0) {
      throw new Error("Vault integrity verification failed.");
    }
    const blob: EncryptedBlob = {
      nonce: checkRow.value.slice(0, sep),
      ciphertext: checkRow.value.slice(sep + 1),
    };
    let plain: string;
    try {
      plain = await decryptString(key, blob, encoder.encode(CHECK_AAD));
    } catch {
      throw new Error(
        "Failed to unlock vault. Ensure VAULT_MASTER_KEY matches the key used to create the database."
      );
    }
    if (plain !== CHECK_PLAINTEXT) {
      throw new Error("Vault integrity verification failed.");
    }
  }

  async setConfig(
    guildId: string,
    input: {
      providerId: string;
      providerName: string;
      baseUrl: string;
      model: string;
      apiKey: string;
    }
  ): Promise<GuildConfigStatus> {
    const cleanKey = input.apiKey.trim();
    if (!cleanKey) {
      throw new Error("API key must not be empty.");
    }
    const key = await this.getKey();
    const cleanBaseUrl = input.baseUrl.trim();
    const cleanProviderId = input.providerId.trim();
    const cleanProviderName = input.providerName.trim();
    const cleanModel = input.model.trim();
    const host = safeHost(cleanBaseUrl);
    const updatedAtIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

    const secretPayload = JSON.stringify({
      baseUrl: cleanBaseUrl,
      apiKey: cleanKey,
    });
    const encrypted = await encryptString(
      key,
      secretPayload,
      guildAad(guildId)
    );

    await this.db
      .prepare(
        `INSERT INTO guild_credentials (
          guild_id, provider_id, provider_name, endpoint_host,
          model, nonce, ciphertext, updated_at_iso
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(guild_id) DO UPDATE SET
          provider_id = excluded.provider_id,
          provider_name = excluded.provider_name,
          endpoint_host = excluded.endpoint_host,
          model = excluded.model,
          nonce = excluded.nonce,
          ciphertext = excluded.ciphertext,
          updated_at_iso = excluded.updated_at_iso`
      )
      .bind(
        guildId,
        cleanProviderId,
        cleanProviderName,
        host,
        cleanModel,
        encrypted.nonce,
        encrypted.ciphertext,
        updatedAtIso
      )
      .run();

    return this.getPublicStatus(guildId);
  }

  async updateModel(
    guildId: string,
    newModel: string
  ): Promise<GuildConfigStatus> {
    const cleanModel = newModel.trim();
    if (!cleanModel) {
      throw new Error("Model ID must not be empty.");
    }
    const updatedAtIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const res = await this.db
      .prepare(
        "UPDATE guild_credentials SET model = ?, updated_at_iso = ? WHERE guild_id = ?"
      )
      .bind(cleanModel, updatedAtIso, guildId)
      .run();
    if ((res.meta.changes ?? 0) === 0) {
      throw new Error(`Guild ${guildId} is not configured.`);
    }
    return this.getPublicStatus(guildId);
  }

  async deleteConfig(guildId: string): Promise<boolean> {
    const res = await this.db
      .prepare("DELETE FROM guild_credentials WHERE guild_id = ?")
      .bind(guildId)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async getPublicStatus(guildId: string): Promise<GuildConfigStatus> {
    const row = await this.db
      .prepare(
        `SELECT provider_id, provider_name, endpoint_host, model, updated_at_iso
         FROM guild_credentials WHERE guild_id = ?`
      )
      .bind(guildId)
      .first<{
        provider_id: string;
        provider_name: string;
        endpoint_host: string;
        model: string;
        updated_at_iso: string;
      }>();

    if (!row) {
      return {
        configured: false,
        storageMode: this.storageMode,
        providerId: "",
        providerName: "",
        endpointHost: "",
        model: "",
        updatedAtIso: "",
      };
    }

    return {
      configured: true,
      storageMode: this.storageMode,
      providerId: row.provider_id,
      providerName: row.provider_name,
      endpointHost: row.endpoint_host,
      model: row.model,
      updatedAtIso: row.updated_at_iso,
    };
  }

  async getRuntimeCredentials(guildId: string): Promise<GuildLLMConfig | null> {
    const row = await this.db
      .prepare(
        `SELECT provider_id, provider_name, model, nonce, ciphertext, updated_at_iso
         FROM guild_credentials WHERE guild_id = ?`
      )
      .bind(guildId)
      .first<{
        provider_id: string;
        provider_name: string;
        model: string;
        nonce: string;
        ciphertext: string;
        updated_at_iso: string;
      }>();

    if (!row) return null;
    const key = await this.getKey();

    let plaintext: string;
    try {
      plaintext = await decryptString(
        key,
        { nonce: row.nonce, ciphertext: row.ciphertext },
        guildAad(guildId)
      );
    } catch {
      throw new Error(`Corrupted or tampered credentials for guild ${guildId}.`);
    }

    const payload = JSON.parse(plaintext) as { baseUrl: string; apiKey: string };
    return {
      providerId: row.provider_id,
      providerName: row.provider_name,
      baseUrl: payload.baseUrl,
      model: row.model,
      apiKey: payload.apiKey,
      updatedAtIso: row.updated_at_iso,
    };
  }

  async encryptEphemeral(
    plaintext: string,
    runId: string
  ): Promise<EncryptedBlob> {
    const key = await this.getKey();
    return encryptString(key, plaintext, workflowAad(runId));
  }

  async decryptEphemeral(blob: EncryptedBlob, runId: string): Promise<string> {
    const key = await this.getKey();
    return decryptString(key, blob, workflowAad(runId));
  }
}
