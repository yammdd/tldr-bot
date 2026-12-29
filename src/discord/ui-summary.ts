import { t } from "../i18n";
import type { SummaryResult } from "../llm/summarizer";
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
  if (result.overview) {
    parts.push(`\n${result.overview}`);
  }
  if (result.rawFallbackMarkdown) {
    parts.push(`\n${result.rawFallbackMarkdown.slice(0, 3200)}`);
  }
  return parts.join("\n").slice(0, 3900);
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
