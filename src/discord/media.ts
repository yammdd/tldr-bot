import type { DiscordMessage } from "./types";

export interface ExtractedMediaCandidate {
  readonly kind: "image" | "gif";
  readonly label: string;
  readonly proxyUrl: string;
  readonly rawUrl?: string;
  readonly width?: number;
  readonly height?: number;
  readonly size?: number;
}

export interface MediaCandidate extends ExtractedMediaCandidate {
  readonly refId: number;
  readonly authorName: string;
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

export const MAX_SINGLE_IMAGE_BYTES = 512 * 1024; // 512 KB
export const MAX_HIGH_RES_SINGLE_IMAGE_BYTES = Math.floor(1.5 * 1024 * 1024); // 1.5 MiB
export const MAX_TOTAL_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_HIGH_RES_TOTAL_IMAGE_BYTES = Math.floor(2.5 * 1024 * 1024); // 2.5 MiB
export const FETCH_BATCH_CONCURRENCY = 4; // Stay under Workers 6-connection limit
const FETCH_TIMEOUT_MS = 6_000;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([
  301, 302, 303, 307, 308,
]);

export interface FetchVisionImagesOptions {
  highRes?: boolean;
  allowUrlFallback?: boolean;
}

export function normalizeMime(raw: string | null | undefined): string {
  const base = (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (base === "image/jpg") return "image/jpeg";
  return base;
}

function positiveInt(raw: number | null | undefined): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return undefined;
  }
  return Math.trunc(raw);
}

export function isStaticImageAttachment(
  filename: string,
  contentType: string
): boolean {
  const mime = normalizeMime(contentType);
  if (mime === "image/png" || mime === "image/jpeg" || mime === "image/webp") {
    return true;
  }
  return /\.(png|jpg|jpeg|jfif|webp)$/i.test(filename);
}

export function isGifAttachment(
  filename: string,
  contentType: string
): boolean {
  const mime = normalizeMime(contentType);
  return mime === "image/gif" || /\.gif$/i.test(filename);
}

export function isVideoAttachment(
  filename: string,
  contentType: string
): boolean {
  return (
    contentType.startsWith("video/") || /\.(mp4|mov|webm)$/i.test(filename)
  );
}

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
  kind: "image" | "gif",
  sizeOverride?: number,
  dims?: { width?: number; height?: number }
): string {
  const parsed = new URL(proxyUrl);
  if (parsed.hostname.toLowerCase() === "media.discordapp.net") {
    const maxDim =
      sizeOverride !== undefined &&
      Number.isFinite(sizeOverride) &&
      sizeOverride > 0
        ? Math.trunc(sizeOverride)
        : kind === "gif"
          ? 384
          : 512;
    // Use searchParams.set to preserve Discord signed ex/is/hm query parameters.
    const w = positiveInt(dims?.width);
    const h = positiveInt(dims?.height);
    if (w && h) {
      const longest = Math.max(w, h);
      if (longest > maxDim) {
        const scale = maxDim / longest;
        parsed.searchParams.set(
          "width",
          String(Math.max(1, Math.round(w * scale)))
        );
        parsed.searchParams.set(
          "height",
          String(Math.max(1, Math.round(h * scale)))
        );
      } else {
        parsed.searchParams.set("width", String(w));
        parsed.searchParams.set("height", String(h));
      }
    } else {
      parsed.searchParams.set("width", String(maxDim));
      parsed.searchParams.delete("height");
    }
    parsed.searchParams.set("format", "webp");
  }
  return parsed.toString();
}

export function extractMessageMediaCandidates(
  msg: DiscordMessage
): ExtractedMediaCandidate[] {
  const out: ExtractedMediaCandidate[] = [];

  for (const att of msg.attachments ?? []) {
    const filename = att.filename || "file";
    const ctype = normalizeMime(att.content_type);
    if (isVideoAttachment(filename, ctype)) continue;

    const proxyCandidate =
      att.proxy_url && isAllowedDiscordMediaUrl(att.proxy_url)
        ? att.proxy_url
        : "";
    const rawCandidate =
      att.url && isAllowedDiscordMediaUrl(att.url) ? att.url : "";
    const candidateUrl = proxyCandidate || rawCandidate;
    if (!candidateUrl) continue;

    const alt = (att.description ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60);
    const baseName = filename.slice(0, 48);
    const label = alt ? `${baseName} (${alt})` : baseName;
    const width = positiveInt(att.width);
    const height = positiveInt(att.height);
    const size = positiveInt(att.size);
    const meta: Partial<ExtractedMediaCandidate> = {
      ...(rawCandidate && rawCandidate !== candidateUrl
        ? { rawUrl: rawCandidate }
        : {}),
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      ...(size ? { size } : {}),
    };

    if (isStaticImageAttachment(filename, ctype)) {
      out.push({ kind: "image", label, proxyUrl: candidateUrl, ...meta });
    } else if (isGifAttachment(filename, ctype)) {
      out.push({ kind: "gif", label, proxyUrl: candidateUrl, ...meta });
    }
  }

  for (const embed of msg.embeds ?? []) {
    const embedType = (embed.type ?? "").toLowerCase();
    if (embedType === "video") continue;

    if (embedType === "gifv") {
      const thumbUrl =
        [embed.thumbnail?.proxy_url, embed.thumbnail?.url].find(
          (u) => u && isAllowedDiscordMediaUrl(u)
        ) ?? "";
      if (thumbUrl) {
        const slug = embed.url ? extractGifSlug(embed.url) : null;
        out.push({
          kind: "gif",
          label: slug ?? "gif",
          proxyUrl: thumbUrl,
        });
      }
      continue;
    }

    if (embedType === "image") {
      const imgUrl =
        [
          embed.image?.proxy_url,
          embed.thumbnail?.proxy_url,
          embed.image?.url,
          embed.thumbnail?.url,
        ].find((u) => u && isAllowedDiscordMediaUrl(u)) ?? "";
      if (imgUrl) {
        const rawUrl =
          embed.image?.url &&
          isAllowedDiscordMediaUrl(embed.image.url) &&
          embed.image.url !== imgUrl
            ? embed.image.url
            : undefined;
        const title = (embed.title ?? "").replace(/\s+/g, " ").trim();
        out.push({
          kind: "image",
          label: title ? title.slice(0, 60) : "image",
          proxyUrl: imgUrl,
          ...(rawUrl ? { rawUrl } : {}),
        });
      }
      continue;
    }

    if (
      embedType === "rich" ||
      embedType === "article" ||
      embedType === "link" ||
      embedType === ""
    ) {
      const richImgUrl =
        [
          embed.image?.proxy_url,
          embed.image?.url,
          embed.thumbnail?.proxy_url,
          embed.thumbnail?.url,
        ].find((u) => u && isAllowedDiscordMediaUrl(u)) ?? "";
      if (richImgUrl) {
        const rawUrl =
          embed.image?.url &&
          isAllowedDiscordMediaUrl(embed.image.url) &&
          embed.image.url !== richImgUrl
            ? embed.image.url
            : undefined;
        const title = (embed.title ?? "").replace(/\s+/g, " ").trim();
        out.push({
          kind: "image",
          label: title ? title.slice(0, 60) : "embed image",
          proxyUrl: richImgUrl,
          ...(rawUrl ? { rawUrl } : {}),
        });
      }
    }
  }

  return out;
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

function deriveCdnDirectUrl(candidate: MediaCandidate): string | null {
  if (candidate.rawUrl && isAllowedDiscordMediaUrl(candidate.rawUrl)) {
    return candidate.rawUrl;
  }
  try {
    const parsed = new URL(candidate.proxyUrl);
    if (
      parsed.hostname.toLowerCase() === "media.discordapp.net" &&
      parsed.pathname.startsWith("/attachments/")
    ) {
      parsed.hostname = "cdn.discordapp.com";
      parsed.searchParams.delete("width");
      parsed.searchParams.delete("height");
      parsed.searchParams.delete("format");
      const direct = parsed.toString();
      return isAllowedDiscordMediaUrl(direct) ? direct : null;
    }
  } catch {
    return null;
  }
  return null;
}

async function fetchDiscordMedia(
  url: string
): Promise<
  { ok: true; response: Response } | { ok: false; blockedRedirect: boolean }
> {
  let currentUrl = url;
  for (let hop = 0; hop <= 2; hop += 1) {
    const response = await fetch(currentUrl, {
      method: "GET",
      redirect: "manual",
      headers: { Accept: "image/webp,image/png,image/jpeg,*/*" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get("location");
      if (!location) {
        return { ok: false, blockedRedirect: true };
      }
      let resolved: string;
      try {
        resolved = new URL(location, currentUrl).toString();
      } catch {
        return { ok: false, blockedRedirect: true };
      }
      if (!isAllowedDiscordMediaUrl(resolved) || hop === 2) {
        return { ok: false, blockedRedirect: true };
      }
      currentUrl = resolved;
      continue;
    }

    return { ok: true, response };
  }
  return { ok: false, blockedRedirect: true };
}

async function downloadOneMedia(
  candidate: MediaCandidate,
  highRes: boolean,
  allowUrlFallback: boolean
): Promise<{ candidate: MediaCandidate; dataUrl: string; byteLength: number } | null> {
  const singleByteLimit = highRes
    ? MAX_HIGH_RES_SINGLE_IMAGE_BYTES
    : MAX_SINGLE_IMAGE_BYTES;
  const dims =
    candidate.width && candidate.height
      ? { width: candidate.width, height: candidate.height }
      : undefined;
  const cdnDirectUrl = deriveCdnDirectUrl(candidate);

  const preferDirectFirst = Boolean(
    candidate.kind === "image" &&
      highRes &&
      cdnDirectUrl &&
      candidate.size &&
      candidate.size > 0 &&
      candidate.size <= singleByteLimit &&
      (!candidate.width ||
        !candidate.height ||
        Math.max(candidate.width, candidate.height) <= 1536)
  );

  const rawUrls =
    candidate.kind === "image"
      ? highRes
        ? preferDirectFirst
          ? [
              cdnDirectUrl!,
              buildResizedMediaUrl(candidate.proxyUrl, "image", 1024, dims),
              buildResizedMediaUrl(candidate.proxyUrl, "image", 512, dims),
              candidate.proxyUrl,
            ]
          : [
              buildResizedMediaUrl(candidate.proxyUrl, "image", 1024, dims),
              buildResizedMediaUrl(candidate.proxyUrl, "image", 512, dims),
              ...(cdnDirectUrl ? [cdnDirectUrl] : []),
              candidate.proxyUrl,
            ]
        : [
            buildResizedMediaUrl(candidate.proxyUrl, "image", 512, dims),
            ...(cdnDirectUrl ? [cdnDirectUrl] : []),
            candidate.proxyUrl,
          ]
      : [
          buildResizedMediaUrl(candidate.proxyUrl, "gif", 384, dims),
          candidate.proxyUrl,
        ];

  const urlsToTry: string[] = [];
  for (const url of rawUrls) {
    if (!urlsToTry.includes(url)) {
      urlsToTry.push(url);
    }
  }

  const isRawUrl = (u: string): boolean =>
    u === candidate.proxyUrl || (cdnDirectUrl !== null && u === cdnDirectUrl);

  let invalidMime = false;
  let notFound = false;
  let oversized = false;
  let blockedRedirect = false;
  let transportOrAccessBlocked = false;

  for (let i = 0; i < urlsToTry.length; i += 1) {
    const url = urlsToTry[i]!;
    const nextUrl = urlsToTry[i + 1];
    try {
      const result = await fetchDiscordMedia(url);
      if (!result.ok) {
        blockedRedirect = true;
        return null;
      }

      const { response } = result;
      if (!response.ok) {
        if (response.status === 404 || response.status === 410) {
          notFound = true;
        } else {
          transportOrAccessBlocked = true;
        }
        continue;
      }

      const rawMime = normalizeMime(response.headers.get("content-type"));
      if (!rawMime || !ALLOWED_IMAGE_MIME.has(rawMime)) {
        invalidMime = true;
        return null;
      }

      const skipIfNextIsRaw = (): boolean =>
        Boolean(nextUrl && isRawUrl(nextUrl) && !isRawUrl(url));

      const contentLen = Number.parseInt(
        response.headers.get("content-length") ?? "0",
        10
      );
      if (Number.isFinite(contentLen) && contentLen > singleByteLimit) {
        oversized = true;
        // Never waste an extra subrequest fetching the even-larger original file.
        if (skipIfNextIsRaw()) break;
        continue;
      }

      const buffer = await response.arrayBuffer();
      if (buffer.byteLength === 0) {
        continue;
      }
      if (buffer.byteLength > singleByteLimit) {
        oversized = true;
        if (skipIfNextIsRaw()) break;
        continue;
      }

      const bytes = new Uint8Array(buffer);
      return {
        candidate,
        dataUrl: `data:${rawMime};base64,${encodeBase64(bytes)}`,
        byteLength: buffer.byteLength,
      };
    } catch {
      transportOrAccessBlocked = true;
    }
  }

  if (
    allowUrlFallback &&
    !invalidMime &&
    !blockedRedirect &&
    ((transportOrAccessBlocked && !notFound) || (highRes && oversized))
  ) {
    const directUrl =
      candidate.kind === "image"
        ? cdnDirectUrl ??
          (isAllowedDiscordMediaUrl(candidate.proxyUrl)
            ? candidate.proxyUrl
            : null)
        : buildResizedMediaUrl(candidate.proxyUrl, "gif", 384, dims);
    if (directUrl && isAllowedDiscordMediaUrl(directUrl)) {
      return {
        candidate,
        dataUrl: directUrl,
        byteLength: 0,
      };
    }
  }

  return null;
}

export async function fetchVisionImages(
  candidates: readonly MediaCandidate[],
  maxImages: number,
  options: FetchVisionImagesOptions = {}
): Promise<VisionImageInput[]> {
  const highRes = options.highRes ?? false;
  const allowUrlFallback = options.allowUrlFallback ?? true;
  const maxTotalBytes = highRes
    ? MAX_HIGH_RES_TOTAL_IMAGE_BYTES
    : MAX_TOTAL_IMAGE_BYTES;
  const selected = selectMediaCandidates(candidates, maxImages);
  if (selected.length === 0) return [];

  const downloaded: Array<{
    candidate: MediaCandidate;
    dataUrl: string;
    byteLength: number;
  }> = [];

  for (let i = 0; i < selected.length; i += FETCH_BATCH_CONCURRENCY) {
    const batch = selected.slice(i, i + FETCH_BATCH_CONCURRENCY);
    const settled = await Promise.all(
      batch.map((c) => downloadOneMedia(c, highRes, allowUrlFallback))
    );
    for (const item of settled) {
      if (item) downloaded.push(item);
    }
  }

  // Enforce cumulative byte budget by keeping the newest images first.
  const kept: typeof downloaded = [];
  let totalBytes = 0;
  for (let i = downloaded.length - 1; i >= 0; i -= 1) {
    const item = downloaded[i]!;
    if (totalBytes + item.byteLength > maxTotalBytes) continue;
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
