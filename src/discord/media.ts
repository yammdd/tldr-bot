export interface MediaCandidate {
  readonly refId: number;
  readonly authorName: string;
  readonly kind: "image" | "gif";
  readonly label: string;
  readonly proxyUrl: string;
}

export interface VisionImageInput {
  readonly refId: number;
  readonly authorName: string;
  readonly kind: "image" | "gif";
  readonly label: string;
  readonly dataUrl: string;
}

const ALLOWED_MEDIA_HOSTS: ReadonlySet<string> = new Set([
  "media.discordapp.net",
  "cdn.discordapp.com",
  "images-ext-1.discordapp.net",
  "images-ext-2.discordapp.net",
]);

const ALLOWED_IMAGE_MIME: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
]);

export const MAX_SINGLE_IMAGE_BYTES = 350 * 1024; // 350 KB
export const MAX_TOTAL_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const FETCH_BATCH_CONCURRENCY = 4; // Stay under Workers 6-connection limit
const FETCH_TIMEOUT_MS = 6_000;

function cleanSlugText(raw: string): string | null {
  const spaced = raw
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return spaced.length >= 2 ? spaced : null;
}

export function extractGifSlug(rawUrl: string): string | null {
  if (!rawUrl) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname;

  if (host === "tenor.com" || host === "www.tenor.com") {
    const viewMatch = /^\/view\/([^/?#]+)/i.exec(pathname);
    if (!viewMatch?.[1]) return null;
    const stripped = viewMatch[1].replace(/(?:-gif)?-\d+$/i, "");
    return cleanSlugText(stripped);
  }

  if (
    host === "giphy.com" ||
    host === "www.giphy.com" ||
    host === "media.giphy.com"
  ) {
    const gifsMatch = /^\/gifs\/([^/?#]+)/i.exec(pathname);
    if (gifsMatch?.[1]) {
      const stripped = gifsMatch[1].replace(/-[A-Za-z0-9]{8,}$/, "");
      return cleanSlugText(stripped);
    }
    return "giphy animation";
  }

  return null;
}

export function isAllowedDiscordMediaUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  return ALLOWED_MEDIA_HOSTS.has(parsed.hostname.toLowerCase());
}

export function buildResizedMediaUrl(
  proxyUrl: string,
  kind: "image" | "gif"
): string {
  const parsed = new URL(proxyUrl);
  if (parsed.hostname.toLowerCase() === "media.discordapp.net") {
    const size = kind === "gif" ? "384" : "512";
    // Use searchParams.set to preserve Discord signed ex/is/hm query parameters.
    parsed.searchParams.set("width", size);
    parsed.searchParams.set("height", size);
    parsed.searchParams.set("format", "jpeg");
  }
  return parsed.toString();
}

function dedupeKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return rawUrl;
  }
}

export function selectMediaCandidates(
  candidates: readonly MediaCandidate[],
  maxImages: number
): MediaCandidate[] {
  if (maxImages <= 0 || candidates.length === 0) return [];

  const seen = new Set<string>();
  const unique: MediaCandidate[] = [];
  // Iterate from newest to oldest so dedupe retains the most recent reference.
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const item = candidates[i]!;
    if (!isAllowedDiscordMediaUrl(item.proxyUrl)) continue;
    const key = dedupeKey(item.proxyUrl);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }
  unique.reverse();

  const images = unique.filter((c) => c.kind === "image");
  const gifs = unique.filter((c) => c.kind === "gif");

  // Prioritize the most recent static images first, then fill remaining slots with GIF frames.
  const picked: MediaCandidate[] = images.slice(-maxImages);
  const remaining = maxImages - picked.length;
  if (remaining > 0 && gifs.length > 0) {
    picked.push(...gifs.slice(-remaining));
  }

  picked.sort((a, b) => a.refId - b.refId);
  return picked;
}

function encodeBase64(bytes: Uint8Array): string {
  const chunkSize = 8192;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

async function downloadOneMedia(
  candidate: MediaCandidate
): Promise<{ candidate: MediaCandidate; dataUrl: string; byteLength: number } | null> {
  const resizedUrl = buildResizedMediaUrl(candidate.proxyUrl, candidate.kind);
  const urlsToTry =
    resizedUrl !== candidate.proxyUrl
      ? [resizedUrl, candidate.proxyUrl]
      : [candidate.proxyUrl];

  for (const url of urlsToTry) {
    try {
      const response = await fetch(url, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) continue;

      const rawMime = (response.headers.get("content-type") ?? "")
        .split(";")[0]
        ?.trim()
        .toLowerCase();
      if (!rawMime || !ALLOWED_IMAGE_MIME.has(rawMime)) {
        return null;
      }

      const contentLen = Number.parseInt(
        response.headers.get("content-length") ?? "0",
        10
      );
      if (Number.isFinite(contentLen) && contentLen > MAX_SINGLE_IMAGE_BYTES) {
        return null;
      }

      const buffer = await response.arrayBuffer();
      if (buffer.byteLength === 0 || buffer.byteLength > MAX_SINGLE_IMAGE_BYTES) {
        return null;
      }

      const bytes = new Uint8Array(buffer);
      return {
        candidate,
        dataUrl: `data:${rawMime};base64,${encodeBase64(bytes)}`,
        byteLength: buffer.byteLength,
      };
    } catch {
      // Try fallback URL or skip cleanly without failing summarization.
    }
  }
  return null;
}

export async function fetchVisionImages(
  candidates: readonly MediaCandidate[],
  maxImages: number
): Promise<VisionImageInput[]> {
  const selected = selectMediaCandidates(candidates, maxImages);
  if (selected.length === 0) return [];

  const downloaded: Array<{
    candidate: MediaCandidate;
    dataUrl: string;
    byteLength: number;
  }> = [];

  for (let i = 0; i < selected.length; i += FETCH_BATCH_CONCURRENCY) {
    const batch = selected.slice(i, i + FETCH_BATCH_CONCURRENCY);
    const settled = await Promise.all(batch.map((c) => downloadOneMedia(c)));
    for (const item of settled) {
      if (item) downloaded.push(item);
    }
  }

  // Enforce cumulative byte budget by keeping the newest images first.
  const kept: typeof downloaded = [];
  let totalBytes = 0;
  for (let i = downloaded.length - 1; i >= 0; i -= 1) {
    const item = downloaded[i]!;
    if (totalBytes + item.byteLength > MAX_TOTAL_IMAGE_BYTES) continue;
    totalBytes += item.byteLength;
    kept.push(item);
  }
  kept.reverse();

  return kept.map(({ candidate, dataUrl }) => ({
    refId: candidate.refId,
    authorName: candidate.authorName,
    kind: candidate.kind,
    label: candidate.label,
    dataUrl,
  }));
}
