import { t } from "../i18n";
import type {
  ImageSummaryItem,
  SingleMessageSummaryResult,
  SummaryResult,
} from "../llm/summarizer";
import type { PreprocessedConversation } from "./preprocessor";
import type {
  DiscordActionRow,
  DiscordButtonComponent,
  DiscordEmbed,
  DiscordEmbedField,
} from "./types";

export const COLOR_INK_SLATE = 0x2b3038;
export const COLOR_TERRACOTTA = 0xc86d44;
export const COLOR_SAGE = 0x3d7a5a;
export const COLOR_AMBER = 0xb8823b;

const FIELD_LIMIT = 1000;
const EMBED_TOTAL_LIMIT = 5200;

function renderJumpLinks(
  refIds: readonly number[],
  refToUrl: Readonly<Record<number, string>>,
  linkLabel: string,
  maxLinks = 2
): string {
  const validUrls: string[] = [];
  for (const rid of refIds) {
    const url = refToUrl[rid];
    if (url) {
      validUrls.push(url);
      if (validUrls.length >= maxLinks) break;
    }
  }
  if (validUrls.length === 0) return "";
  if (validUrls.length === 1) {
    return ` ([${linkLabel}](${validUrls[0]}))`;
  }
  const links = validUrls.map(
    (url, idx) => `[${linkLabel} ${idx + 1}](${url})`
  );
  return ` (${links.join(", ")})`;
}

function formatLineWithSuffix(
  prefix: string,
  body: string,
  suffix: string,
  maxLen = FIELD_LIMIT
): string {
  // Always truncate body text BEFORE appending markdown jump links so URLs never break.
  const available = maxLen - prefix.length - suffix.length;
  if (available < 40) {
    if (prefix.length + body.length <= maxLen) return `${prefix}${body}`;
    const trimmed = body.slice(0, Math.max(20, maxLen - prefix.length - 3)).trimEnd();
    return `${prefix}${trimmed}...`;
  }
  if (body.length <= available) {
    return `${prefix}${body}${suffix}`;
  }
  const clipped = body.slice(0, available - 3).trimEnd();
  return `${prefix}${clipped}...${suffix}`;
}

function statusTag(status: string): string {
  if (!status || status === "info") return "";
  const label = t(`topic_status_${status}`);
  return label ? ` \`[${label}]\`` : "";
}

function chunkLinesForFields(
  lines: readonly string[],
  maxLen = FIELD_LIMIT
): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  let curLen = 0;

  for (const line of lines) {
    const safeLine =
      line.length <= maxLen ? line : `${line.slice(0, maxLen - 3)}...`;
    const added = safeLine.length + (current.length > 0 ? 1 : 0);
    if (current.length > 0 && curLen + added > maxLen) {
      blocks.push(current.join("\n"));
      current = [safeLine];
      curLen = safeLine.length;
    } else {
      current.push(safeLine);
      curLen += added;
    }
  }
  if (current.length > 0) {
    blocks.push(current.join("\n"));
  }
  return blocks;
}

function formatParticipantsLine(conv: PreprocessedConversation): string {
  if (conv.participants.length === 0) return "";
  const top = conv.participants.slice(0, 6);
  let list = top
    .map((p) => `**${p.displayName}** (${p.messageCount})`)
    .join(", ");
  if (conv.participants.length > 6) {
    list += `, +${conv.participants.length - 6}`;
  }
  return t("summary_participants", {
    count: conv.participants.length,
    list,
  });
}

function buildHeaderDescription(
  result: SummaryResult,
  conv: PreprocessedConversation,
  hitFetchCap: boolean
): string {
  const parts: string[] = [];
  if (conv.timeRangeLabel) {
    parts.push(`\`${conv.timeRangeLabel}\``);
  }
  const participantsLine = formatParticipantsLine(conv);
  if (participantsLine) {
    parts.push(participantsLine);
  }
  if (hitFetchCap || result.wasTokenCapped) {
    parts.push(
      t("summary_capped_note", {
        used: result.keptRawMessages || conv.keptMessageCount,
        fetched: conv.rawMessageCount,
      })
    );
  }
  if (result.visionFallback) {
    parts.push(
      t("summary_vision_fallback_note", {
        model: result.modelUsed,
      })
    );
  }
  if (result.overview) {
    parts.push(`\n${result.overview}`);
  }
  if (result.rawFallbackMarkdown) {
    parts.push(`\n${result.rawFallbackMarkdown.slice(0, 3200)}`);
  }
  return parts.join("\n").slice(0, 3900);
}

function sanitizeInlineOcrSnippet(raw: string, maxLen = 180): string {
  const cleaned = raw.replace(/`/g, "'").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 3)).trimEnd()}...`;
}

function formatImageSummaryLine(
  item: ImageSummaryItem,
  refToJumpUrl: Readonly<Record<number, string>>,
  jumpLabel: string
): string {
  const jump = item.refId
    ? renderJumpLinks([item.refId], refToJumpUrl, jumpLabel, 1)
    : "";
  const byPart = item.sharedBy ? ` (**${item.sharedBy}**)` : "";
  const textLabel = t("ocr_text_label");
  const ocrSnippet = sanitizeInlineOcrSnippet(item.extractedText, 180);
  const summaryText = item.summary.trim();
  const hasDetail = Boolean(summaryText || ocrSnippet);
  const prefix = `- **${item.label || "Image"}**${byPart}${hasDetail ? ": " : ""}`;

  if (!ocrSnippet) {
    return formatLineWithSuffix(prefix, summaryText, jump);
  }

  const ocrPart = summaryText
    ? ` | ${textLabel}: \`${ocrSnippet}\``
    : `${textLabel}: \`${ocrSnippet}\``;
  const maxBody = FIELD_LIMIT - prefix.length - jump.length;
  if (summaryText.length + ocrPart.length <= maxBody) {
    return formatLineWithSuffix(prefix, `${summaryText}${ocrPart}`, jump);
  }

  // Fit summary and shortened OCR snippet with balanced backticks before the jump link.
  const summaryCap = Math.min(
    summaryText.length,
    Math.max(80, Math.floor(maxBody * 0.6))
  );
  const clippedSummary =
    summaryText.length > summaryCap
      ? `${summaryText.slice(0, Math.max(1, summaryCap - 3)).trimEnd()}...`
      : summaryText;
  const wrapperOverhead =
    (clippedSummary ? ` | ${textLabel}: \`` : `${textLabel}: \``).length + 1;
  const ocrBudget = maxBody - clippedSummary.length - wrapperOverhead;
  if (ocrBudget >= 24) {
    const shortOcr = sanitizeInlineOcrSnippet(item.extractedText, ocrBudget);
    const body = clippedSummary
      ? `${clippedSummary} | ${textLabel}: \`${shortOcr}\``
      : `${textLabel}: \`${shortOcr}\``;
    return formatLineWithSuffix(prefix, body, jump);
  }

  return formatLineWithSuffix(prefix, summaryText || ocrSnippet, jump);
}

function collectSections(
  result: SummaryResult,
  conv: PreprocessedConversation,
  publicShare: boolean
): Array<[string, string]> {
  const jumpLabel = t("summary_jump_link");
  const jumpFull = t("summary_jump_full");
  const sections: Array<[string, string]> = [];

  const addSection = (header: string, lines: readonly string[]): void => {
    if (lines.length === 0) return;
    chunkLinesForFields(lines).forEach((chunk, idx) => {
      sections.push([idx === 0 ? header : `${header} (${idx + 1})`, chunk]);
    });
  };

  addSection(
    t("summary_topics_header"),
    result.topics.map((topic) =>
      formatLineWithSuffix(
        `- **${topic.title}**${statusTag(topic.status)}: `,
        topic.summary,
        renderJumpLinks(topic.refIds, conv.refToJumpUrl, jumpLabel, 2)
      )
    )
  );

  const decisionLines = result.decisions.map((d) => `- ${d}`);
  for (const act of result.actionItems) {
    const jump = act.refId
      ? renderJumpLinks([act.refId], conv.refToJumpUrl, jumpLabel, 1)
      : "";
    const owner = act.owner ? `**${act.owner}:** ` : "";
    decisionLines.push(formatLineWithSuffix(`- ${owner}`, act.task, jump));
  }
  addSection(t("summary_decisions_header"), decisionLines);

  addSection(
    t("summary_open_header"),
    result.openQuestions.map((q) => `- ${q}`)
  );

  addSection(
    t("summary_highlights_header"),
    result.highlights.map((hl) => {
      const jump = hl.refId
        ? renderJumpLinks([hl.refId], conv.refToJumpUrl, jumpLabel, 1)
        : "";
      const byPart = hl.sharedBy ? ` (**${hl.sharedBy}**)` : "";
      return formatLineWithSuffix("- ", `${hl.label}${byPart}`, jump);
    })
  );

  if ((result.imageSummaries?.length ?? 0) > 0) {
    addSection(
      t("summary_images_header"),
      (result.imageSummaries ?? []).map((item) =>
        formatImageSummaryLine(item, conv.refToJumpUrl, jumpLabel)
      )
    );
  }

  // Privacy invariant: personal mention radar is strictly isolated to private:True views.
  if (!publicShare && conv.requesterMentions.length > 0) {
    addSection(
      t("summary_mentions_header"),
      conv.requesterMentions.slice(0, 5).map((hit) =>
        formatLineWithSuffix(
          `- **${hit.authorName}** \`${hit.timestampHhmm}\`: "`,
          hit.snippet,
          hit.jumpUrl ? `" ([${jumpFull}](${hit.jumpUrl}))` : '"'
        )
      )
    );
  }

  return sections;
}

export interface BuildSummaryEmbedsOptions {
  result: SummaryResult;
  conv: PreprocessedConversation;
  channelName: string;
  hitFetchCap?: boolean;
  fromCache?: boolean;
  publicShare?: boolean;
  requesterDisplay?: string;
}

export function buildSummaryEmbeds(
  options: BuildSummaryEmbedsOptions
): DiscordEmbed[] {
  const hitFetchCap = options.hitFetchCap ?? false;
  const fromCache = options.fromCache ?? false;
  const publicShare = options.publicShare ?? true;

  const title = t("summary_title", { channel: options.channelName }).slice(
    0,
    250
  );
  const headerDesc = buildHeaderDescription(
    options.result,
    options.conv,
    hitFetchCap
  );
  const sections = collectSections(options.result, options.conv, publicShare);

  const hasPersonalMentions =
    !publicShare && options.conv.requesterMentions.length > 0;
  const color = hasPersonalMentions ? COLOR_TERRACOTTA : COLOR_INK_SLATE;

  const cacheBadge = fromCache ? t("summary_cache_badge") : "";
  const nonBreakLines = options.conv.turns.filter(
    (turn) => !turn.isSessionBreak
  ).length;
  const footerText = publicShare
    ? t("summary_public_footer", {
        requester: options.requesterDisplay || "Member",
        fetched: options.conv.rawMessageCount,
        lines: nonBreakLines,
        tokens: options.result.inputTokensEstimated,
        elapsed: options.result.elapsedSeconds,
        model: options.result.modelUsed,
        cache_badge: cacheBadge,
      })
    : t("summary_footer", {
        fetched: options.conv.rawMessageCount,
        lines: nonBreakLines,
        tokens: options.result.inputTokensEstimated,
        elapsed: options.result.elapsedSeconds,
        model: options.result.modelUsed,
        cache_badge: cacheBadge,
      });

  const pages: Array<{ fields: DiscordEmbedField[]; description?: string }> = [];
  let currentFields: DiscordEmbedField[] = [];
  let currentDesc: string | undefined = headerDesc;
  let currentSize = title.length + headerDesc.length + footerText.length;

  for (const [fname, fval] of sections) {
    const addedSize = fname.length + fval.length;
    if (
      (currentSize + addedSize > EMBED_TOTAL_LIMIT ||
        currentFields.length >= 20) &&
      currentFields.length > 0
    ) {
      pages.push({ fields: currentFields, description: currentDesc });
      currentFields = [];
      currentDesc = undefined;
      currentSize = title.length + footerText.length;
    }
    currentFields.push({
      name: fname.slice(0, 256),
      value: fval.slice(0, 1024),
      inline: false,
    });
    currentSize += addedSize;
  }
  pages.push({ fields: currentFields, description: currentDesc });

  const totalPages = pages.length;
  return pages.map((page, idx) => {
    const pageSuffix = totalPages > 1 ? ` | ${idx + 1}/${totalPages}` : "";
    const embed: DiscordEmbed = {
      title,
      color,
      fields: page.fields,
      footer: { text: `${footerText}${pageSuffix}`.slice(0, 2048) },
    };
    if (page.description !== undefined) {
      embed.description = page.description;
    }
    return embed;
  });
}

export function buildSummaryComponents(
  sessionId: string,
  pageIdx: number,
  totalPages: number
): DiscordActionRow[] {
  const buttons: DiscordButtonComponent[] = [];
  if (totalPages > 1) {
    buttons.push(
      {
        type: 2,
        style: 2,
        label: t("btn_prev"),
        custom_id: `sum:prev:${sessionId}:${pageIdx}`,
        disabled: pageIdx <= 0,
      },
      {
        type: 2,
        style: 2,
        label: t("btn_next"),
        custom_id: `sum:next:${sessionId}:${pageIdx}`,
        disabled: pageIdx >= totalPages - 1,
      }
    );
  }
  buttons.push({
    type: 2,
    style: 2,
    label: t("btn_refresh"),
    custom_id: `sum:regen:${sessionId}`,
  });
  return [{ type: 1, components: buttons }];
}

export interface BuildSingleMessageEmbedOptions {
  result: SingleMessageSummaryResult;
  channelName: string;
  authorName: string;
  messageJumpUrl: string;
  requesterDisplay: string;
  publicShare?: boolean;
  fromCache?: boolean;
}

function formatOcrFieldValue(
  summary: string,
  extractedText: string,
  maxLen = FIELD_LIMIT
): string {
  const safeMax = Math.max(40, Math.min(maxLen, 1024));
  const cleanSummary = summary.trim();
  const cleanText = extractedText.replace(/```/g, "'''").trim();

  if (!cleanText) {
    if (!cleanSummary) return "No details extracted.";
    return cleanSummary.length <= safeMax
      ? cleanSummary
      : `${cleanSummary.slice(0, safeMax - 3).trimEnd()}...`;
  }

  const textHeader = `**${t("ocr_text_label")}:**\n\`\`\`\n`;
  const textFooter = "\n```";
  const prefix = cleanSummary ? "\n\n" : "";
  const fullBlock = `${cleanSummary}${prefix}${textHeader}${cleanText}${textFooter}`;
  if (fullBlock.length <= safeMax) {
    return fullBlock;
  }

  const summaryBudget = cleanSummary
    ? Math.min(cleanSummary.length, Math.max(80, Math.floor(safeMax * 0.4)))
    : 0;
  const clippedSummary =
    cleanSummary.length > summaryBudget
      ? `${cleanSummary.slice(0, Math.max(1, summaryBudget - 3)).trimEnd()}...`
      : cleanSummary;
  const joiner = clippedSummary ? "\n\n" : "";
  const ocrBudget =
    safeMax -
    clippedSummary.length -
    joiner.length -
    textHeader.length -
    textFooter.length;

  if (ocrBudget >= 20) {
    const clippedText =
      cleanText.length > ocrBudget
        ? `${cleanText.slice(0, Math.max(1, ocrBudget - 3)).trimEnd()}...`
        : cleanText;
    return `${clippedSummary}${joiner}${textHeader}${clippedText}${textFooter}`;
  }

  const fallback = clippedSummary || cleanText;
  return fallback.length <= safeMax
    ? fallback
    : `${fallback.slice(0, safeMax - 3).trimEnd()}...`;
}

export function buildSingleMessageEmbed(
  options: BuildSingleMessageEmbedOptions
): DiscordEmbed {
  const isPublic = options.publicShare !== false;
  const title = t("single_msg_title", { channel: options.channelName }).slice(
    0,
    250
  );
  const mediaBadge =
    options.result.imagesAnalyzed > 0
      ? `${options.result.imagesAnalyzed} image(s) | `
      : "";
  const cacheBadge = options.fromCache ? t("summary_cache_badge") : "";
  const footerText = t(
    isPublic ? "single_msg_public_footer" : "single_msg_footer",
    {
      requester: options.requesterDisplay || "Member",
      media_badge: mediaBadge,
      elapsed: options.result.elapsedSeconds,
      model: options.result.modelUsed,
      cache_badge: cacheBadge,
    }
  ).slice(0, 2048);

  const authorDisplay = options.authorName.trim() || "Member";
  const jumpPart = options.messageJumpUrl
    ? ` ([${t("summary_jump_link")}](${options.messageJumpUrl}))`
    : "";

  const descParts: string[] = [`**${authorDisplay}**${jumpPart}`];
  if (options.result.overview) {
    descParts.push(options.result.overview);
  }
  if (options.result.visionFallback) {
    descParts.push(
      `*${t("summary_vision_fallback_note", { model: options.result.modelUsed })}*`
    );
  }
  if (options.result.rawFallbackMarkdown) {
    descParts.push(options.result.rawFallbackMarkdown.slice(0, 3200));
  }
  const description = descParts.join("\n\n").slice(0, 3600);

  const fields: DiscordEmbedField[] = [];
  let currentSize = title.length + description.length + footerText.length;

  const pushBulletSection = (header: string, items: readonly string[]): void => {
    if (items.length === 0 || fields.length >= 25) return;
    const remainingForSection = EMBED_TOTAL_LIMIT - currentSize - header.length;
    if (remainingForSection < 40) return;
    const blocks = chunkLinesForFields(
      items.map((item) => `- ${item}`),
      Math.min(FIELD_LIMIT, remainingForSection)
    );
    for (let i = 0; i < blocks.length; i += 1) {
      if (fields.length >= 25) break;
      const value = blocks[i]!;
      const name = i === 0 ? header : "\u200b";
      if (currentSize + name.length + value.length > EMBED_TOTAL_LIMIT) break;
      fields.push({ name, value, inline: false });
      currentSize += name.length + value.length;
    }
  };

  pushBulletSection(t("single_msg_points_header"), options.result.keyPoints);
  pushBulletSection(
    t("single_msg_actions_header"),
    options.result.actionItems
  );

  const totalImages = options.result.images.length;
  for (let idx = 0; idx < totalImages; idx += 1) {
    if (fields.length >= 25) break;
    const img = options.result.images[idx];
    if (!img) continue;

    const baseLabel = img.label.trim() || `Image ${idx + 1}`;
    const fieldName = (
      totalImages > 1 ? `${idx + 1}. ${baseLabel}` : baseLabel
    ).slice(0, 256);

    const remaining = EMBED_TOTAL_LIMIT - currentSize - fieldName.length;
    if (remaining < 60) break;

    const fieldValue = formatOcrFieldValue(
      img.summary,
      img.extractedText,
      Math.min(FIELD_LIMIT, remaining)
    );
    fields.push({
      name: fieldName,
      value: fieldValue.slice(0, 1024),
      inline: false,
    });
    currentSize += fieldName.length + fieldValue.length;
  }

  return {
    title,
    description,
    color: isPublic ? COLOR_INK_SLATE : COLOR_TERRACOTTA,
    fields,
    footer: { text: footerText },
  };
}
