import type { DiscordRestClient } from "./rest";
import type { DiscordMessage } from "./types";

const DURATION_PART_RE = /(\d+)\s*([dhm])/gi;

export interface FetchResult {
  readonly messages: DiscordMessage[]; // Chronological order: oldest -> newest
  readonly fetchedCount: number;
  readonly hitHardCap: boolean;
  readonly latestMessageId: string;
}

export function parseSinceDuration(
  raw: string | null | undefined,
  maxDays = 7
): number | null {
  const cleaned = (raw ?? "").trim().toLowerCase();
  if (!cleaned) return null;

  if (cleaned === "today") {
    const now = new Date();
    const utcMidnight = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      0,
      0,
      0,
      0
    );
    const diffMins = Math.floor((now.getTime() - utcMidnight) / 60_000);
    return Math.max(diffMins, 30);
  }

  const matches = [...cleaned.matchAll(DURATION_PART_RE)];
  if (matches.length === 0) return null;

  const leftover = cleaned.replace(DURATION_PART_RE, "").trim();
  if (leftover.length > 0) return null;

  let totalMinutes = 0;
  for (const m of matches) {
    const amount = Number.parseInt(m[1] ?? "0", 10);
    const unit = (m[2] ?? "").toLowerCase();
    if (!Number.isFinite(amount)) return null;
    if (unit === "d") totalMinutes += amount * 1440;
    else if (unit === "h") totalMinutes += amount * 60;
    else if (unit === "m") totalMinutes += amount;
  }

  if (totalMinutes < 5 || totalMinutes > maxDays * 1440) {
    return null;
  }
  return totalMinutes;
}

function compareSnowflakesAsc(a: string, b: string): number {
  try {
    const ba = BigInt(a);
    const bb = BigInt(b);
    if (ba < bb) return -1;
    if (ba > bb) return 1;
    return 0;
  } catch {
    return a.localeCompare(b);
  }
}

export interface FetchChannelMessagesOptions {
  channelId: string;
  count?: number;
  sinceMinutes?: number;
  afterMessageId?: string;
  hardCap?: number;
  onProgress?: (fetched: number) => Promise<void>;
}

export async function fetchChannelMessages(
  rest: DiscordRestClient,
  options: FetchChannelMessagesOptions
): Promise<FetchResult> {
  const hardCap = options.hardCap ?? 1500;
  const collected: DiscordMessage[] = [];
  let hitHardCap = false;
  let lastProgressCount = 0;

  const maybeProgress = async (): Promise<void> => {
    if (
      options.onProgress &&
      collected.length - lastProgressCount >= 500
    ) {
      lastProgressCount = collected.length;
      await options.onProgress(collected.length);
    }
  };

  if (options.afterMessageId) {
    // Anchor message + subsequent messages moving forward chronologically.
    try {
      const anchor = await rest.getChannelMessage(
        options.channelId,
        options.afterMessageId
      );
      collected.push(anchor);
    } catch {
      // Anchor may have been deleted; proceed with messages after it.
    }

    let cursor = options.afterMessageId;
    while (collected.length < hardCap) {
      const remaining = hardCap - collected.length;
      const batch = await rest.getChannelMessages(options.channelId, {
        limit: Math.min(100, remaining + 1),
        after: cursor,
      });
      if (batch.length === 0) break;

      // Discord REST returns newest-first even with ?after=; sort oldest-first.
      batch.sort((a, b) => compareSnowflakesAsc(a.id, b.id));
      for (const msg of batch) {
        if (collected.length >= hardCap) {
          hitHardCap = true;
          break;
        }
        collected.push(msg);
      }
      cursor = batch[batch.length - 1]?.id ?? cursor;
      if (batch.length < Math.min(100, remaining + 1)) break;
      await maybeProgress();
    }
  } else if (options.sinceMinutes !== undefined) {
    const cutoffMs = Date.now() - options.sinceMinutes * 60_000;
    let cursor: string | undefined;
    let reachedCutoff = false;

    while (!reachedCutoff) {
      const batch = await rest.getChannelMessages(options.channelId, {
        limit: 100,
        before: cursor,
      });
      if (batch.length === 0) break;

      batch.sort((a, b) => -compareSnowflakesAsc(a.id, b.id)); // newest -> oldest
      for (const msg of batch) {
        const tsMs = msg.timestamp ? Date.parse(msg.timestamp) : Number.NaN;
        if (Number.isFinite(tsMs) && tsMs < cutoffMs) {
          reachedCutoff = true;
          break;
        }
        if (collected.length >= hardCap) {
          hitHardCap = true;
          reachedCutoff = true;
          break;
        }
        collected.push(msg);
      }
      cursor = batch[batch.length - 1]?.id;
      if (!cursor || batch.length < 100) break;
      await maybeProgress();
    }
    collected.reverse();
  } else {
    const target = Math.min(Math.max(1, options.count ?? 100), hardCap);
    let cursor: string | undefined;

    while (collected.length < target) {
      const remaining = target - collected.length;
      const batch = await rest.getChannelMessages(options.channelId, {
        limit: Math.min(100, remaining),
        before: cursor,
      });
      if (batch.length === 0) break;

      batch.sort((a, b) => -compareSnowflakesAsc(a.id, b.id)); // newest -> oldest
      for (const msg of batch) {
        collected.push(msg);
        if (collected.length >= target) break;
      }
      cursor = batch[batch.length - 1]?.id;
      if (!cursor || batch.length < Math.min(100, remaining)) break;
      await maybeProgress();
    }
    collected.reverse();
  }

  const latestMessageId = collected[collected.length - 1]?.id ?? "0";
  return {
    messages: collected,
    fetchedCount: collected.length,
    hitHardCap,
    latestMessageId,
  };
}
