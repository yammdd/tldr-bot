import type {
  DiscordChannel,
  DiscordGuild,
  DiscordMember,
  DiscordMessage,
  DiscordWebhookPayload,
} from "./types";

const DISCORD_API_BASE = "https://discord.com/api/v10";

export class DiscordApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "DiscordApiError";
    this.status = status;
  }
}

export class DiscordRestClient {
  private readonly botToken: string;

  constructor(botToken: string) {
    this.botToken = botToken;
  }

  private async request<T>(
    path: string,
    options: {
      method?: string;
      body?: unknown;
      auth?: boolean;
      maxRetries?: number;
    } = {}
  ): Promise<T> {
    const method = options.method ?? "GET";
    const useAuth = options.auth ?? true;
    const maxRetries = options.maxRetries ?? 2;

    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (useAuth) {
      headers.Authorization = `Bot ${this.botToken}`;
    }
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const url = `${DISCORD_API_BASE}${path}`;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const response = await fetch(url, {
        method,
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(15_000),
      });

      if (response.ok) {
        if (response.status === 204) {
          return undefined as T;
        }
        return (await response.json()) as T;
      }

      if (response.status === 429 && attempt < maxRetries) {
        let retryAfterSec = 1;
        const headerVal = response.headers.get("retry-after");
        if (headerVal) {
          const parsed = Number.parseFloat(headerVal);
          if (Number.isFinite(parsed) && parsed > 0) {
            retryAfterSec = Math.min(parsed, 5);
          }
        }
        await new Promise((r) => setTimeout(r, Math.ceil(retryAfterSec * 1000)));
        continue;
      }

      if (response.status >= 500 && attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        continue;
      }

      const raw = await response.text().catch(() => "");
      throw new DiscordApiError(
        response.status,
        raw.slice(0, 200) || `Discord API HTTP ${response.status}`
      );
    }

    throw new DiscordApiError(500, "Discord API request failed after retries.");
  }

  getChannelMessages(
    channelId: string,
    params: { limit?: number; before?: string; after?: string }
  ): Promise<DiscordMessage[]> {
    const query = new URLSearchParams();
    query.set("limit", String(Math.max(1, Math.min(100, params.limit ?? 100))));
    if (params.before) query.set("before", params.before);
    if (params.after) query.set("after", params.after);
    return this.request<DiscordMessage[]>(
      `/channels/${channelId}/messages?${query.toString()}`
    );
  }

  getChannelMessage(
    channelId: string,
    messageId: string
  ): Promise<DiscordMessage> {
    return this.request<DiscordMessage>(
      `/channels/${channelId}/messages/${messageId}`
    );
  }

  getGuild(guildId: string): Promise<DiscordGuild> {
    return this.request<DiscordGuild>(`/guilds/${guildId}`);
  }

  getGuildMember(guildId: string, userId: string): Promise<DiscordMember> {
    return this.request<DiscordMember>(`/guilds/${guildId}/members/${userId}`);
  }

  getGuildChannels(guildId: string): Promise<DiscordChannel[]> {
    return this.request<DiscordChannel[]>(`/guilds/${guildId}/channels`);
  }

  async editOriginalInteractionResponse(
    applicationId: string,
    interactionToken: string,
    payload: DiscordWebhookPayload
  ): Promise<void> {
    await this.request(
      `/webhooks/${applicationId}/${interactionToken}/messages/@original`,
      {
        method: "PATCH",
        body: payload,
        auth: false,
        maxRetries: 2,
      }
    );
  }
}
