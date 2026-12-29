import type { TranscriptTurn } from "../llm/token-budget";
import {
  extractGifSlug,
  isAllowedDiscordMediaUrl,
  type MediaCandidate,
} from "./media";
import type { DiscordMessage, DiscordUser } from "./types";

export interface ParticipantStat {
  readonly userId: string;
  readonly displayName: string;
  readonly messageCount: number;
}

export interface MentionHit {
  readonly refId: number;
  readonly messageId: string;
  readonly authorName: string;
  readonly timestampHhmm: string;
  readonly snippet: string;
  readonly jumpUrl: string;
}

export interface PreprocessedConversation {
  readonly turns: readonly TranscriptTurn[];
  readonly refToJumpUrl: Record<number, string>;
  readonly validRefIds: number[];
  readonly participants: readonly ParticipantStat[];
  readonly participantsSummary: string;
  readonly requesterMentions: readonly MentionHit[];
  readonly mediaCandidates: readonly MediaCandidate[];
  readonly rawMessageCount: number;
  readonly keptMessageCount: number;
  readonly timeRangeLabel: string;
}

const CUSTOM_EMOJI_RE = /<a?:([a-zA-Z0-9_]+):\d+>/g;
const USER_MENTION_RE = /<@!?(\d+)>/g;
const CHANNEL_MENTION_RE = /<#(\d+)>/g;
const ROLE_MENTION_RE = /<@&(\d+)>/g;
const WHITESPACE_RE = /[ \t]+/g;
const NEWLINES_RE = /\n{2,}/g;
const WORD_CHAR_RE =
  /[0-9A-Za-z\u00c0-\u1ef9\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
const SHORTCODE_RE = /:[a-zA-Z0-9_]+:/g;

const MEANINGFUL_SHORT_WORDS: ReadonlySet<string> = new Set([
  "ok",
  "oke",
  "okie",
  "okay",
  "k",
  "kk",
  "yes",
  "no",
  "yep",
  "nope",
  "nah",
  "pass",
  "skip",
  "done",
  "+1",
  "-1",
]);

// Keep normal messages (0), replies (19), slash commands (20), and thread starters (21).
const ALLOWED_MESSAGE_TYPES: ReadonlySet<number> = new Set([0, 19, 20, 21]);

function getAuthorInfo(user: DiscordUser): {
  id: string;
  display: string;
  username: string;
} {
  const id = user.id || "0";
  const display = (user.global_name || user.username || `User${id}`).trim();
  const username = (user.username || display).trim();
  return { id, display, username };
}

function buildUniqueSpeakerMap(
  messages: readonly DiscordMessage[]
): Map<string, string> {
  const infoMap = new Map<string, { display: string; username: string }>();

  const register = (user: DiscordUser | undefined | null): void => {
    if (!user || !user.id) return;
    if (!infoMap.has(user.id)) {
      const info = getAuthorInfo(user);
      infoMap.set(info.id, { display: info.display, username: info.username });
    }
  };

  for (const msg of messages) {
    register(msg.author);
    for (const mentioned of msg.mentions ?? []) {
      register(mentioned);
    }
    if (msg.referenced_message?.author) {
      register(msg.referenced_message.author);
    }
  }

  const displayCounts = new Map<string, number>();
  for (const info of infoMap.values()) {
    const low = info.display.toLowerCase();
    displayCounts.set(low, (displayCounts.get(low) ?? 0) + 1);
  }

  const resolved = new Map<string, string>();
  for (const [uid, info] of infoMap.entries()) {
    const count = displayCounts.get(info.display.toLowerCase()) ?? 0;
    if (count > 1 && info.username.toLowerCase() !== info.display.toLowerCase()) {
      resolved.set(uid, `${info.display} (@${info.username})`);
    } else {
      resolved.set(uid, info.display);
    }
  }
  return resolved;
}

const GIF_HOST_URL_RE =
  /https?:\/\/(?:www\.)?(?:tenor\.com\/view\/|giphy\.com\/gifs\/|media\.giphy\.com\/media\/)\S+/gi;
const BARE_URL_ONLY_RE = /^\s*https?:\/\/\S+\s*$/i;

function isStaticImageAttachment(filename: string, contentType: string): boolean {
  if (
    contentType === "image/png" ||
    contentType === "image/jpeg" ||
    contentType === "image/webp"
  ) {
    return true;
  }
  return /\.(png|jpg|jpeg|webp)$/i.test(filename);
}

function isGifAttachment(filename: string, contentType: string): boolean {
  return contentType === "image/gif" || /\.gif$/i.test(filename);
}

function isVideoAttachment(filename: string, contentType: string): boolean {
  return (
    contentType.startsWith("video/") || /\.(mp4|mov|webm)$/i.test(filename)
  );
}

function extractMessageMediaCandidates(
  msg: DiscordMessage
): Array<Pick<MediaCandidate, "kind" | "label" | "proxyUrl">> {
  const out: Array<Pick<MediaCandidate, "kind" | "label" | "proxyUrl">> = [];

  for (const att of msg.attachments ?? []) {
    const filename = att.filename || "file";
    const ctype = (att.content_type ?? "").toLowerCase();
    if (isVideoAttachment(filename, ctype)) continue;

    const candidateUrl = att.proxy_url || att.url || "";
    if (!isAllowedDiscordMediaUrl(candidateUrl)) continue;

    if (isStaticImageAttachment(filename, ctype)) {
      out.push({ kind: "image", label: filename.slice(0, 48), proxyUrl: candidateUrl });
    } else if (isGifAttachment(filename, ctype)) {
      out.push({ kind: "gif", label: filename.slice(0, 48), proxyUrl: candidateUrl });
    }
  }

  for (const embed of (msg.embeds ?? []).slice(0, 2)) {
    const embedType = (embed.type ?? "").toLowerCase();
    if (embedType === "video") continue;

    if (embedType === "gifv") {
      const thumbUrl = embed.thumbnail?.proxy_url || "";
      if (isAllowedDiscordMediaUrl(thumbUrl)) {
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
      const imgUrl = embed.image?.proxy_url || embed.thumbnail?.proxy_url || "";
      if (isAllowedDiscordMediaUrl(imgUrl)) {
        out.push({
          kind: "image",
          label: (embed.title ?? "image").slice(0, 48),
          proxyUrl: imgUrl,
        });
      }
    }
  }

  return out;
}

function formatAttachmentsAndEmbeds(
  msg: DiscordMessage,
  seenGifSlugs: Set<string>
): string {
  const tags: string[] = [];
  for (const att of msg.attachments ?? []) {
    const filename = att.filename || "file";
    const ctype = (att.content_type ?? "").toLowerCase();
    if (isGifAttachment(filename, ctype)) {
      tags.push(`[gif: ${filename}]`);
    } else if (isStaticImageAttachment(filename, ctype)) {
      tags.push(`[img: ${filename}]`);
    } else if (isVideoAttachment(filename, ctype)) {
      tags.push(`[video: ${filename}]`);
    } else {
      tags.push(`[file: ${filename}]`);
    }
  }

  for (const sticker of msg.sticker_items ?? []) {
    const stickerName = (sticker.name ?? "").trim();
    if (stickerName) {
      tags.push(`[sticker: ${stickerName.slice(0, 48)}]`);
    }
  }

  for (const embed of (msg.embeds ?? []).slice(0, 2)) {
    const embedType = (embed.type ?? "").toLowerCase();
    if (embedType === "gifv" && embed.url) {
      const slug = extractGifSlug(embed.url);
      if (slug && !seenGifSlugs.has(slug.toLowerCase())) {
        seenGifSlugs.add(slug.toLowerCase());
        tags.push(`[gif: ${slug}]`);
      }
      continue;
    }

    const title = (embed.title ?? "").trim();
    const desc = (embed.description ?? "").trim();
    if (title) {
      const shortDesc = desc ? ` - ${desc.slice(0, 90)}` : "";
      tags.push(`[embed: ${title.slice(0, 80)}${shortDesc}]`);
    } else if (desc) {
      tags.push(`[embed: ${desc.slice(0, 110)}]`);
    }
  }

  return tags.join(" ");
}

function cleanMessageText(
  msg: DiscordMessage,
  speakerMap: Map<string, string>,
  channelNameMap: Readonly<Record<string, string>>,
  roleNameMap: Readonly<Record<string, string>>,
  maxChars: number
): string {
  let content = msg.content ?? "";
  const seenGifSlugs = new Set<string>();

  const gifMatches = [...content.matchAll(GIF_HOST_URL_RE)];
  if (gifMatches.length > 0) {
    const isBareGifUrl = BARE_URL_ONLY_RE.test(content);
    const extractedTags: string[] = [];
    for (const match of gifMatches) {
      const slug = extractGifSlug(match[0]);
      if (slug && !seenGifSlugs.has(slug.toLowerCase())) {
        seenGifSlugs.add(slug.toLowerCase());
        extractedTags.push(`[gif: ${slug}]`);
      }
    }
    if (isBareGifUrl && extractedTags.length > 0) {
      content = extractedTags.join(" ");
    } else if (extractedTags.length > 0) {
      content = `${content} ${extractedTags.join(" ")}`;
    }
  }

  content = content.replace(USER_MENTION_RE, (_m, uid: string) => {
    const name = speakerMap.get(uid);
    return name ? `@${name}` : "@user";
  });
  content = content.replace(CHANNEL_MENTION_RE, (_m, cid: string) => {
    const name = channelNameMap[cid];
    return name ? `#${name}` : "#channel";
  });
  content = content.replace(ROLE_MENTION_RE, (_m, rid: string) => {
    const name = roleNameMap[rid];
    return name ? `@${name}` : "@role";
  });

  content = content.replace(CUSTOM_EMOJI_RE, ":$1:");
  content = content.replace(NEWLINES_RE, "\n");
  content = content.replace(WHITESPACE_RE, " ").trim();

  const extra = formatAttachmentsAndEmbeds(msg, seenGifSlugs);
  let combined = extra ? `${content} ${extra}`.trim() : content;

  if (combined.length > maxChars) {
    const omitted = combined.length - maxChars;
    combined = `${combined.slice(0, maxChars).trimEnd()}... [+${omitted} chars truncated]`;
  }
  return combined;
}

function isMeaningfulContent(text: string): boolean {
  if (!text) return false;
  if (MEANINGFUL_SHORT_WORDS.has(text.trim().toLowerCase())) return true;
  if (text.includes("[") && text.includes("]")) return true;
  const withoutShortcodes = text.replace(SHORTCODE_RE, "").trim();
  if (!withoutShortcodes) return false;
  return WORD_CHAR_RE.test(withoutShortcodes);
}

function isSystemNoise(msg: DiscordMessage): boolean {
  if (msg.type === undefined) return false;
  return !ALLOWED_MESSAGE_TYPES.has(msg.type);
}

function parseTimestamp(msg: DiscordMessage): Date {
  if (msg.timestamp) {
    const ms = Date.parse(msg.timestamp);
    if (Number.isFinite(ms)) return new Date(ms);
  }
  return new Date();
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatHhmm(d: Date): string {
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

function formatGapLabel(deltaSeconds: number, ts: Date): string {
  const mins = Math.floor(deltaSeconds / 60);
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  let gapStr: string;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    gapStr = `${days}d ${remHours}h`;
  } else if (hours > 0) {
    gapStr = remMins > 0 ? `${hours}h${pad2(remMins)}m` : `${hours}h`;
  } else {
    gapStr = `${mins}m`;
  }
  const stamp = `${pad2(ts.getUTCMonth() + 1)}-${pad2(ts.getUTCDate())} ${formatHhmm(ts)}`;
  return `=== [Gap ${gapStr} | ${stamp}] ===`;
}

function formatTimeRange(messages: readonly DiscordMessage[]): string {
  if (messages.length === 0) return "";
  const first = parseTimestamp(messages[0]!);
  const last = parseTimestamp(messages[messages.length - 1]!);
  const sameDay =
    first.getUTCFullYear() === last.getUTCFullYear() &&
    first.getUTCMonth() === last.getUTCMonth() &&
    first.getUTCDate() === last.getUTCDate();
  if (sameDay) {
    return `${formatHhmm(first)} - ${formatHhmm(last)} UTC`;
  }
  const fmtDate = (d: Date) =>
    `${pad2(d.getUTCDate())}/${pad2(d.getUTCMonth() + 1)} ${formatHhmm(d)}`;
  return `${fmtDate(first)} - ${fmtDate(last)} UTC`;
}

function buildJumpUrl(
  guildId: string,
  channelId: string,
  messageId: string
): string {
  if (!guildId || !channelId || !messageId) return "";
  return `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
}

export interface PreprocessOptions {
  guildId: string;
  channelId: string;
  requesterId?: string;
  channelNameMap?: Readonly<Record<string, string>>;
  roleNameMap?: Readonly<Record<string, string>>;
  maxSingleMessageChars?: number;
  coalesceWindowSeconds?: number;
  sessionGapMinutes?: number;
  skipBots?: boolean;
}

interface CleanedItem {
  msgId: string;
  authorId: string;
  authorName: string;
  ts: Date;
  text: string;
  jumpUrl: string;
  replyToMsgId: string;
  referencedMessage: DiscordMessage | null;
  media: Array<Pick<MediaCandidate, "kind" | "label" | "proxyUrl">>;
}

interface ActiveTurn {
  refId: number;
  authorId: string;
  authorName: string;
  ts: Date;
  lastTs: Date;
  replyTag: string;
  text: string;
  rawCount: number;
}

export function preprocessMessages(
  messages: readonly DiscordMessage[],
  options: PreprocessOptions
): PreprocessedConversation {
  if (messages.length === 0) {
    return {
      turns: [],
      refToJumpUrl: {},
      validRefIds: [],
      participants: [],
      participantsSummary: "",
      requesterMentions: [],
      mediaCandidates: [],
      rawMessageCount: 0,
      keptMessageCount: 0,
      timeRangeLabel: "",
    };
  }

  const maxChars = options.maxSingleMessageChars ?? 800;
  const coalesceWindowSeconds = options.coalesceWindowSeconds ?? 120;
  const sessionGapMinutes = options.sessionGapMinutes ?? 30;
  const skipBots = options.skipBots ?? true;
  const channelNameMap = options.channelNameMap ?? {};
  const roleNameMap = options.roleNameMap ?? {};

  const speakerMap = buildUniqueSpeakerMap(messages);
  const timeRangeLabel = formatTimeRange(messages);

  const cleanedItems: CleanedItem[] = [];
  const participantCounts = new Map<string, number>();

  for (const msg of messages) {
    if (!msg.author) continue;
    if (skipBots && msg.author.bot) continue;
    if (isSystemNoise(msg)) continue;

    const text = cleanMessageText(
      msg,
      speakerMap,
      channelNameMap,
      roleNameMap,
      maxChars
    );
    if (!isMeaningfulContent(text)) continue;

    const authorId = msg.author.id || "0";
    const authorName =
      speakerMap.get(authorId) ?? getAuthorInfo(msg.author).display;
    participantCounts.set(
      authorId,
      (participantCounts.get(authorId) ?? 0) + 1
    );

    cleanedItems.push({
      msgId: msg.id,
      authorId,
      authorName,
      ts: parseTimestamp(msg),
      text,
      jumpUrl: buildJumpUrl(
        options.guildId,
        msg.channel_id || options.channelId,
        msg.id
      ),
      replyToMsgId: msg.message_reference?.message_id ?? "",
      referencedMessage: msg.referenced_message ?? null,
      media: extractMessageMediaCandidates(msg),
    });
  }

  const turns: TranscriptTurn[] = [];
  const refToJumpUrl: Record<number, string> = {};
  const mediaCandidates: MediaCandidate[] = [];
  const msgIdToMeta = new Map<
    string,
    { refId: number; authorName: string; snippet: string }
  >();
  const msgIdToRef = new Map<string, number>();

  let nextRefId = 1;
  let prevTs: Date | null = null;
  let active: ActiveTurn | null = null;

  const flushActive = (): void => {
    if (!active) return;
    const header = `[#${active.refId} ${formatHhmm(active.ts)}] ${active.authorName}${active.replyTag}:`;
    turns.push({
      refId: active.refId,
      textLine: `${header} ${active.text}`,
      rawMsgCount: active.rawCount,
      isSessionBreak: false,
    });
    active = null;
  };

  for (const item of cleanedItems) {
    if (prevTs !== null) {
      const gapSec = (item.ts.getTime() - prevTs.getTime()) / 1000;
      if (gapSec >= sessionGapMinutes * 60) {
        flushActive();
        turns.push({
          refId: 0,
          textLine: formatGapLabel(gapSec, item.ts),
          rawMsgCount: 0,
          isSessionBreak: true,
        });
      }
    }

    let replyTag = "";
    if (item.replyToMsgId) {
      const parentMeta = msgIdToMeta.get(item.replyToMsgId);
      if (parentMeta) {
        replyTag = ` ->(${parentMeta.authorName} #${parentMeta.refId}: "${parentMeta.snippet}")`;
      } else if (item.referencedMessage?.author) {
        const pAuth = item.referencedMessage.author;
        const pName =
          speakerMap.get(pAuth.id) ?? getAuthorInfo(pAuth).display;
        const pSnip = cleanMessageText(
          item.referencedMessage,
          speakerMap,
          channelNameMap,
          roleNameMap,
          45
        );
        replyTag = ` ->(${pName}: "${pSnip}")`;
      }
    }

    const canCoalesce =
      active !== null &&
      active.authorId === item.authorId &&
      !replyTag &&
      (item.ts.getTime() - active.lastTs.getTime()) / 1000 <=
        coalesceWindowSeconds &&
      active.text.length + item.text.length + 3 <= maxChars;

    if (canCoalesce && active !== null) {
      const endsPunct = /[.!?;,]$/.test(active.text);
      active.text = `${active.text}${endsPunct ? " " : " | "}${item.text}`;
      active.lastTs = item.ts;
      active.rawCount += 1;
      msgIdToRef.set(item.msgId, active.refId);
      msgIdToMeta.set(item.msgId, {
        refId: active.refId,
        authorName: item.authorName,
        snippet: item.text.slice(0, 45),
      });
      for (const m of item.media) {
        mediaCandidates.push({
          refId: active.refId,
          authorName: item.authorName,
          kind: m.kind,
          label: m.label,
          proxyUrl: m.proxyUrl,
        });
      }
    } else {
      flushActive();
      const refId = nextRefId;
      nextRefId += 1;
      refToJumpUrl[refId] = item.jumpUrl;
      msgIdToRef.set(item.msgId, refId);
      msgIdToMeta.set(item.msgId, {
        refId,
        authorName: item.authorName,
        snippet: item.text.slice(0, 45),
      });
      for (const m of item.media) {
        mediaCandidates.push({
          refId,
          authorName: item.authorName,
          kind: m.kind,
          label: m.label,
          proxyUrl: m.proxyUrl,
        });
      }
      active = {
        refId,
        authorId: item.authorId,
        authorName: item.authorName,
        ts: item.ts,
        lastTs: item.ts,
        replyTag,
        text: item.text,
        rawCount: 1,
      };
    }

    prevTs = item.ts;
  }

  flushActive();

  const participants: ParticipantStat[] = [...participantCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([userId, messageCount]) => ({
      userId,
      displayName: speakerMap.get(userId) ?? `User${userId}`,
      messageCount,
    }));

  let participantsSummary = participants
    .slice(0, 25)
    .map((p) => `${p.displayName} (${p.messageCount} msgs)`)
    .join(", ");
  if (participants.length > 25) {
    participantsSummary += `, +${participants.length - 25} others`;
  }

  const requesterMentions = extractRequesterMentions(messages, {
    guildId: options.guildId,
    channelId: options.channelId,
    requesterId: options.requesterId,
    speakerMap,
    channelNameMap,
    roleNameMap,
    msgIdToRef,
  });

  const validRefIds = turns
    .filter((turn) => turn.refId > 0)
    .map((turn) => turn.refId);

  return {
    turns,
    refToJumpUrl,
    validRefIds,
    participants,
    participantsSummary,
    requesterMentions,
    mediaCandidates,
    rawMessageCount: messages.length,
    keptMessageCount: cleanedItems.length,
    timeRangeLabel,
  };
}

function extractRequesterMentions(
  messages: readonly DiscordMessage[],
  params: {
    guildId: string;
    channelId: string;
    requesterId?: string;
    speakerMap: Map<string, string>;
    channelNameMap: Readonly<Record<string, string>>;
    roleNameMap: Readonly<Record<string, string>>;
    msgIdToRef: Map<string, number>;
    maxHits?: number;
  }
): MentionHit[] {
  if (!params.requesterId) return [];
  const maxHits = params.maxHits ?? 8;
  const hits: MentionHit[] = [];

  for (const msg of messages) {
    const author = msg.author;
    if (!author || author.bot || author.id === params.requesterId) continue;

    const isMentioned = (msg.mentions ?? []).some(
      (u) => u.id === params.requesterId
    );
    const isReplyToRequester =
      msg.referenced_message?.author?.id === params.requesterId;

    if (!isMentioned && !isReplyToRequester) continue;

    const snippet = cleanMessageText(
      msg,
      params.speakerMap,
      params.channelNameMap,
      params.roleNameMap,
      120
    );
    if (!snippet) continue;

    const ts = parseTimestamp(msg);
    hits.push({
      refId: params.msgIdToRef.get(msg.id) ?? 0,
      messageId: msg.id,
      authorName:
        params.speakerMap.get(author.id) ?? getAuthorInfo(author).display,
      timestampHhmm: formatHhmm(ts),
      snippet,
      jumpUrl: buildJumpUrl(
        params.guildId,
        msg.channel_id || params.channelId,
        msg.id
      ),
    });
  }

  return hits.slice(-maxHits);
}
