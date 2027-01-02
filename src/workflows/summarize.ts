import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { loadSettings, type Env, type SummarizeWorkflowParams } from "../env";
import { t } from "../i18n";
import { LLMError, UnifiedLLMClient } from "../llm/client";
import { computeContextThresholds } from "../llm/presets";
import {
  buildMapChunkMessages,
  buildReduceMessages,
  buildSingleMessageSummaryMessages,
  buildSinglePassMessages,
  DEFAULT_SUMMARY_TEMPERATURE,
} from "../llm/prompts";
import {
  extractJsonObject,
  parseAndValidateSingleMessageSummary,
  parseAndValidateSummary,
  stripThinkTags,
  type SingleMessageSummaryResult,
  type SummaryResult,
} from "../llm/summarizer";
import { planContextBudget, renderChunkText } from "../llm/token-budget";
import { D1KeyVault, type EncryptedBlob } from "../security/vault";
import { D1Store, makeSummaryCacheKey } from "../storage/d1-store";
import { fetchChannelMessages } from "../discord/fetcher";
import {
  extractMessageMediaCandidates,
  fetchVisionImages,
  selectMediaCandidates,
  type MediaCandidate,
} from "../discord/media";
import {
  preprocessMessages,
  type MentionHit,
  type ParticipantStat,
} from "../discord/preprocessor";
import { DiscordApiError, DiscordRestClient } from "../discord/rest";
import type { DiscordMessage } from "../discord/types";
import { formatLlmError } from "../discord/ui-config";
import {
  buildSingleMessageEmbed,
  buildSummaryComponents,
  buildSummaryEmbeds,
} from "../discord/ui-summary";
import type { SummarySessionMeta } from "../discord/handlers";

const NO_MENTIONS = { parse: [] as string[] };
const MAX_STEP_PAYLOAD_BYTES = 900_000; // Safe margin below Workflows 1 MiB step limit

const NON_RETRYABLE_LLM_CODES: ReadonlySet<string> = new Set([
  "err_auth",
  "err_forbidden",
  "err_bad_request",
  "err_not_found",
  "err_ssrf_scheme",
  "err_ssrf_private",
  "err_ssrf_invalid",
  "err_ssrf_dns",
]);

interface PrepareDoneOutput {
  done: true;
}

interface PrepareMapReduceOutput {
  done: false;
  encryptedChunks: EncryptedBlob[];
  langCode: string;
  model: string;
  timeRangeLabel: string;
  participants: ParticipantStat[];
  participantsSummary: string;
  requesterMentions: MentionHit[];
  refToJumpUrl: Record<number, string>;
  validRefIds: number[];
  nonBreakTurnCount: number;
  rawMessageCount: number;
  keptRawMessages: number;
  totalEstimatedTokens: number;
  wasTokenCapped: boolean;
  hitHardCap: boolean;
  latestMessageId: string;
  startedAtMs: number;
}

type PrepareOutput = PrepareDoneOutput | PrepareMapReduceOutput;

interface MapStepOutput {
  segmentJsonStr: string;
  promptTokens: number;
  completionTokens: number;
  imagesAnalyzed: number;
  visionFallback: boolean;
}

function classifyError(err: unknown): Error {
  if (err instanceof NonRetryableError) return err;
  if (err instanceof LLMError) {
    if (NON_RETRYABLE_LLM_CODES.has(err.code)) {
      return new NonRetryableError(formatLlmError(err));
    }
    return new Error(formatLlmError(err));
  }
  if (err instanceof DiscordApiError) {
    if (err.status === 403) {
      return new NonRetryableError(t("perm_no_channel_history"));
    }
    if (err.status === 404 || err.status === 401) {
      return new NonRetryableError(
        t("err_unknown", { detail: `Discord HTTP ${err.status}` })
      );
    }
    return new Error(`Discord HTTP ${err.status}`);
  }
  return new Error(
    t("err_unknown", { detail: err instanceof Error ? err.name : "Error" })
  );
}

function makeSessionId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}

export interface ExtractedSingleMessage {
  readonly text: string;
  readonly hasText: boolean;
  readonly mediaCandidates: Array<
    Pick<MediaCandidate, "kind" | "label" | "proxyUrl">
  >;
}

function mediaDedupeKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return rawUrl;
  }
}

export function extractSingleMessageContent(
  msg: DiscordMessage,
  maxChars = 12_000
): ExtractedSingleMessage {
  const sources: Array<{ msg: Partial<DiscordMessage>; forwarded: boolean }> = [
    { msg, forwarded: false },
  ];
  for (const snap of msg.message_snapshots ?? []) {
    if (snap?.message && typeof snap.message === "object") {
      sources.push({ msg: snap.message, forwarded: true });
    }
  }

  const mentionMap = new Map<string, string>();
  for (const { msg: src } of sources) {
    for (const user of src.mentions ?? []) {
      if (user?.id) {
        mentionMap.set(
          user.id,
          (user.global_name || user.username || "user").trim()
        );
      }
    }
  }

  const cleanText = (raw: string): string =>
    raw
      .replace(/<@!?(\d+)>/g, (_m, uid: string) => {
        const name = mentionMap.get(uid);
        return name ? `@${name}` : "@user";
      })
      .replace(/<a?:([a-zA-Z0-9_]+):\d+>/g, ":$1:")
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

  const textParts: string[] = [];
  const mediaCandidates: Array<
    Pick<MediaCandidate, "kind" | "label" | "proxyUrl">
  > = [];
  const seenMedia = new Set<string>();
  let hasText = false;

  for (const { msg: src, forwarded } of sources) {
    const body = cleanText(src.content ?? "");
    const embedLines: string[] = [];

    for (const embed of (src.embeds ?? []).slice(0, 5)) {
      const embedType = (embed.type ?? "").toLowerCase();
      if (embedType === "gifv" || embedType === "video") continue;

      const lines: string[] = [];
      const title = embed.title ? cleanText(embed.title) : "";
      const desc = embed.description ? cleanText(embed.description) : "";
      if (title) lines.push(`Title: ${title}`);
      if (desc) lines.push(desc);
      for (const field of (embed.fields ?? []).slice(0, 15)) {
        const fname = field.name ? cleanText(field.name) : "";
        const fval = field.value ? cleanText(field.value) : "";
        if (fname && fval) {
          lines.push(`${fname}: ${fval}`);
        } else if (fval) {
          lines.push(fval);
        } else if (fname) {
          lines.push(fname);
        }
      }
      const footer = embed.footer?.text ? cleanText(embed.footer.text) : "";
      if (footer) lines.push(`Footer: ${footer}`);
      if (lines.length > 0) {
        embedLines.push(`[Embed]\n${lines.join("\n")}`);
      }
    }

    if (body || embedLines.length > 0) {
      hasText = true;
      const chunkParts: string[] = [];
      if (body) chunkParts.push(body);
      if (embedLines.length > 0) chunkParts.push(embedLines.join("\n\n"));
      const joined = chunkParts.join("\n\n");
      textParts.push(forwarded ? `[Forwarded message]\n${joined}` : joined);
    }

    for (const item of extractMessageMediaCandidates(src as DiscordMessage)) {
      const key = mediaDedupeKey(item.proxyUrl);
      if (seenMedia.has(key)) continue;
      seenMedia.add(key);
      mediaCandidates.push(item);
    }
  }

  let text = textParts.join("\n\n").trim();
  if (text.length > maxChars) {
    const omitted = text.length - maxChars;
    text = `${text.slice(0, maxChars).trimEnd()}... [+${omitted} chars truncated]`;
  }

  return { text, hasText, mediaCandidates };
}

async function deliverSingleMessage(params: {
  store: D1Store;
  rest: DiscordRestClient;
  wf: SummarizeWorkflowParams;
  result: SingleMessageSummaryResult;
  authorName: string;
  messageJumpUrl: string;
  fromCache: boolean;
}): Promise<void> {
  const embed = buildSingleMessageEmbed({
    result: params.result,
    channelName: params.wf.channelName,
    authorName: params.authorName,
    messageJumpUrl: params.messageJumpUrl,
    requesterDisplay: params.wf.requesterDisplay,
    publicShare: !params.wf.isPrivate,
    fromCache: params.fromCache,
  });

  const sessionId = makeSessionId();
  const meta: SummarySessionMeta = {
    guildId: params.wf.guildId,
    channelId: params.wf.channelId,
    channelName: params.wf.channelName,
    requesterId: params.wf.requesterId,
    requesterDisplay: params.wf.requesterDisplay,
    focusQuery: params.wf.focusQuery,
    mode: "single_message",
    targetMessageId: params.wf.targetMessageId,
    scopeTag: params.wf.scopeTag,
    isPrivate: params.wf.isPrivate,
  };

  await params.store.saveSummarySession(
    sessionId,
    params.wf.guildId,
    [embed],
    meta,
    900
  );

  await params.rest.editOriginalInteractionResponse(
    params.wf.applicationId,
    params.wf.interactionToken,
    {
      content: null,
      embeds: [embed],
      components: buildSummaryComponents(sessionId, 0, 1),
      allowed_mentions: NO_MENTIONS,
    }
  );
}

async function deliverSummary(params: {
  store: D1Store;
  rest: DiscordRestClient;
  wf: SummarizeWorkflowParams;
  result: SummaryResult;
  convShape: {
    timeRangeLabel: string;
    participants: readonly ParticipantStat[];
    participantsSummary: string;
    requesterMentions: readonly MentionHit[];
    refToJumpUrl: Record<number, string>;
    validRefIds: number[];
    nonBreakTurnCount: number;
    rawMessageCount: number;
    keptMessageCount: number;
  };
  hitFetchCap: boolean;
  fromCache: boolean;
}): Promise<void> {
  // Reconstruct lightweight PreprocessedConversation view for buildSummaryEmbeds.
  const dummyTurns = Array.from(
    { length: params.convShape.nonBreakTurnCount },
    (_, i) => ({
      refId: i + 1,
      textLine: "",
      rawMsgCount: 1,
      isSessionBreak: false,
    })
  );

  const embeds = buildSummaryEmbeds({
    result: params.result,
    conv: {
      turns: dummyTurns,
      refToJumpUrl: params.convShape.refToJumpUrl,
      validRefIds: params.convShape.validRefIds,
      participants: params.convShape.participants,
      participantsSummary: params.convShape.participantsSummary,
      requesterMentions: params.convShape.requesterMentions,
      mediaCandidates: [],
      rawMessageCount: params.convShape.rawMessageCount,
      keptMessageCount: params.convShape.keptMessageCount,
      timeRangeLabel: params.convShape.timeRangeLabel,
    },
    channelName: params.wf.channelName,
    hitFetchCap: params.hitFetchCap,
    fromCache: params.fromCache,
    publicShare: !params.wf.isPrivate,
    requesterDisplay: params.wf.requesterDisplay,
  });

  const sessionId = makeSessionId();
  const meta: SummarySessionMeta = {
    guildId: params.wf.guildId,
    channelId: params.wf.channelId,
    channelName: params.wf.channelName,
    requesterId: params.wf.requesterId,
    requesterDisplay: params.wf.requesterDisplay,
    count: params.wf.count,
    sinceMinutes: params.wf.sinceMinutes,
    afterMessageId: params.wf.afterMessageId,
    focusQuery: params.wf.focusQuery,
    mode: params.wf.mode,
    targetMessageId: params.wf.targetMessageId,
    scopeTag: params.wf.scopeTag,
    isPrivate: params.wf.isPrivate,
  };

  await params.store.saveSummarySession(
    sessionId,
    params.wf.guildId,
    embeds,
    meta,
    900
  );

  await params.rest.editOriginalInteractionResponse(
    params.wf.applicationId,
    params.wf.interactionToken,
    {
      content: null,
      embeds: embeds[0] ? [embeds[0]] : [],
      components: buildSummaryComponents(sessionId, 0, embeds.length),
      allowed_mentions: NO_MENTIONS,
    }
  );
}

/**
 * Durable Cloudflare Workflow for /tldr and "TL;DR from here".
 * - Single-Pass finishes in 1 step with zero chat text written to Workflow state.
 * - Map-Reduce encrypts transient chunks with AES-256-GCM + run-bound AAD.
 */
export class SummarizeWorkflow extends WorkflowEntrypoint<
  Env,
  SummarizeWorkflowParams
> {
  override async run(
    event: WorkflowEvent<SummarizeWorkflowParams>,
    step: WorkflowStep
  ): Promise<void> {
    const wf = event.payload;
    const settings = loadSettings(this.env);
    const store = new D1Store(this.env.DB);
    const vault = new D1KeyVault(this.env.DB, this.env.VAULT_MASTER_KEY);
    const llm = new UnifiedLLMClient({
      allowLocalEndpoints: settings.allowLocalEndpoints,
      requestTimeoutSeconds: settings.llmRequestTimeoutSeconds,
      smokeTestTimeoutSeconds: settings.smokeTestTimeoutSeconds,
    });
    const rest = new DiscordRestClient(this.env.DISCORD_BOT_TOKEN);

    const safePatch = async (content: string): Promise<void> => {
      try {
        await rest.editOriginalInteractionResponse(
          wf.applicationId,
          wf.interactionToken,
          { content, embeds: [], components: [], allowed_mentions: NO_MENTIONS }
        );
      } catch {
        // Token expired or message deleted.
      }
    };

    try {
      if (wf.mode === "single_message") {
        await step.do(
          "summarize-single-message",
          {
            retries: { limit: 1, delay: "2 seconds", backoff: "constant" },
            timeout: "4 minutes",
          },
          async () => {
            const startedAtMs = Date.now();
            const targetMsgId = wf.targetMessageId;
            if (!targetMsgId) {
              await safePatch(t("single_msg_not_found"));
              return;
            }

            const [creds, langCode] = await Promise.all([
              vault.getRuntimeCredentials(wf.guildId),
              store.getLanguage(wf.guildId, settings.defaultLanguage),
            ]);
            if (!creds) {
              await safePatch(t("not_configured"));
              return;
            }

            let targetMsg: DiscordMessage;
            try {
              targetMsg = await rest.getChannelMessage(
                wf.channelId,
                targetMsgId
              );
            } catch (err) {
              if (err instanceof DiscordApiError && err.status === 404) {
                await safePatch(t("single_msg_not_found"));
                return;
              }
              throw classifyError(err);
            }

            const authorName = (
              targetMsg.author?.global_name ||
              targetMsg.author?.username ||
              "Member"
            ).trim();
            const msgChannelId = targetMsg.channel_id || wf.channelId;
            const messageJumpUrl = `https://discord.com/channels/${wf.guildId}/${msgChannelId}/${targetMsgId}`;

            const extracted = extractSingleMessageContent(targetMsg);
            if (!extracted.hasText && extracted.mediaCandidates.length === 0) {
              await safePatch(t("single_msg_empty"));
              return;
            }

            const cacheKey = makeSummaryCacheKey({
              guildId: wf.guildId,
              channelId: wf.channelId,
              latestMessageId: `${targetMsgId}:${targetMsg.edited_timestamp ?? ""}`,
              scopeTag: wf.scopeTag,
              languageCode: langCode,
              focusQuery: wf.focusQuery,
              modelId: creds.model,
            });

            if (!wf.bypassCache) {
              const cached =
                await store.getCachedSummary<SingleMessageSummaryResult>(
                  cacheKey
                );
              if (cached) {
                await deliverSingleMessage({
                  store,
                  rest,
                  wf,
                  result: cached,
                  authorName,
                  messageJumpUrl,
                  fromCache: true,
                });
                return;
              }
            }

            const candidates: MediaCandidate[] = extracted.mediaCandidates.map(
              (item) => ({
                refId: 1,
                authorName,
                kind: item.kind,
                label: item.label,
                proxyUrl: item.proxyUrl,
              })
            );
            const visionImages =
              candidates.length > 0
                ? await fetchVisionImages(candidates, settings.maxVisionImages, {
                    highRes: true,
                  })
                : [];

            if (!extracted.hasText && visionImages.length === 0) {
              await safePatch(t("single_msg_empty"));
              return;
            }

            const msgs = buildSingleMessageSummaryMessages({
              channelName: wf.channelName,
              authorName,
              messageText: extracted.text,
              languageCode: langCode,
              focusQuery: wf.focusQuery,
              visionImages,
            });

            let resp;
            try {
              resp = await llm.completeChat(creds, msgs, {
                maxTokens: 2048,
                temperature: 0.25,
                jsonMode: true,
              });
            } catch (err) {
              throw classifyError(err);
            }

            if (!extracted.hasText && resp.visionFallback) {
              await safePatch(
                t("single_msg_vision_unsupported", { model: creds.model })
              );
              return;
            }

            const result = parseAndValidateSingleMessageSummary(resp.content, {
              imagesAnalyzed: visionImages.length,
              visionFallback: Boolean(resp.visionFallback),
              elapsedSeconds: (Date.now() - startedAtMs) / 1000,
              modelUsed: creds.model,
            });

            await store.setCachedSummary(
              cacheKey,
              wf.guildId,
              result,
              settings.cacheTtlSeconds
            );

            await deliverSingleMessage({
              store,
              rest,
              wf,
              result,
              authorName,
              messageJumpUrl,
              fromCache: false,
            });
          }
        );
        return;
      }

      const prepared = await step.do<PrepareOutput>(
        "prepare-or-single-pass",
        {
          retries: { limit: 1, delay: "2 seconds", backoff: "constant" },
          timeout: "4 minutes",
        },
        async () => {
          const startedAtMs = Date.now();
          const [creds, langCode] = await Promise.all([
            vault.getRuntimeCredentials(wf.guildId),
            store.getLanguage(wf.guildId, settings.defaultLanguage),
          ]);
          if (!creds) {
            await safePatch(t("not_configured"));
            return { done: true };
          }

          let fetchRes;
          let channelNameMap: Record<string, string> = {};
          try {
            const [fetched, channels] = await Promise.all([
              fetchChannelMessages(rest, {
                channelId: wf.channelId,
                count: wf.count,
                sinceMinutes: wf.sinceMinutes,
                afterMessageId: wf.afterMessageId,
                hardCap: settings.maxMessagesHardCap,
                onProgress: async (count) => {
                  await safePatch(
                    t("progress_fetching", {
                      channel: wf.channelName,
                      fetched: count,
                    })
                  );
                },
              }),
              rest.getGuildChannels(wf.guildId).catch(() => []),
            ]);
            fetchRes = fetched;
            for (const ch of channels) {
              if (ch.id && ch.name) channelNameMap[ch.id] = ch.name;
            }
          } catch (err) {
            throw classifyError(err);
          }

          const conv = preprocessMessages(fetchRes.messages, {
            guildId: wf.guildId,
            channelId: wf.channelId,
            requesterId: wf.requesterId,
            channelNameMap,
            maxSingleMessageChars: settings.maxSingleMessageChars,
          });

          const nonBreakTurnCount = conv.turns.filter(
            (turn) => !turn.isSessionBreak
          ).length;
          if (nonBreakTurnCount === 0) {
            await safePatch(t("no_messages_found"));
            return { done: true };
          }

          const cacheKey = makeSummaryCacheKey({
            guildId: wf.guildId,
            channelId: wf.channelId,
            latestMessageId: fetchRes.latestMessageId,
            scopeTag: wf.scopeTag,
            languageCode: langCode,
            focusQuery: wf.focusQuery,
            modelId: creds.model,
          });

          if (!wf.bypassCache) {
            const cached = await store.getCachedSummary<SummaryResult>(cacheKey);
            if (cached) {
              await deliverSummary({
                store,
                rest,
                wf,
                result: cached,
                convShape: {
                  timeRangeLabel: conv.timeRangeLabel,
                  participants: conv.participants,
                  participantsSummary: conv.participantsSummary,
                  requesterMentions: conv.requesterMentions,
                  refToJumpUrl: conv.refToJumpUrl,
                  validRefIds: conv.validRefIds,
                  nonBreakTurnCount,
                  rawMessageCount: conv.rawMessageCount,
                  keptMessageCount: conv.keptMessageCount,
                },
                hitFetchCap: fetchRes.hitHardCap,
                fromCache: true,
              });
              return { done: true };
            }
          }

          const thresholds = computeContextThresholds(creds.model, settings);
          const plan = planContextBudget(conv.turns, {
            singlePassLimit: thresholds.singlePassLimit,
            chunkTargetTokens: thresholds.chunkTargetTokens,
            maxTotalInputTokens: thresholds.maxTotalInputTokens,
            overlapTurns: 5,
          });

          if (plan.chunks.length === 0) {
            await safePatch(t("no_messages_found"));
            return { done: true };
          }

          if (plan.mode === "single_pass") {
            await safePatch(
              t("progress_analyzing", {
                fetched: conv.rawMessageCount,
                lines: nonBreakTurnCount,
                tokens: plan.totalEstimatedTokens,
                model: creds.model,
              })
            );

            const visionImages = await fetchVisionImages(
              conv.mediaCandidates,
              settings.maxVisionImages
            );

            const messages = buildSinglePassMessages({
              channelName: wf.channelName,
              timeRange: conv.timeRangeLabel,
              participantsSummary: conv.participantsSummary,
              transcriptText: renderChunkText(plan.chunks[0]!),
              languageCode: langCode,
              focusQuery: wf.focusQuery,
              visionImages,
            });

            let resp;
            try {
              resp = await llm.completeChat(creds, messages, {
                maxTokens: 4096,
                temperature: DEFAULT_SUMMARY_TEMPERATURE,
                jsonMode: true,
              });
            } catch (err) {
              throw classifyError(err);
            }

            const result = parseAndValidateSummary(resp.content, {
              validRefIds: new Set(conv.validRefIds),
              strategy: "single_pass",
              chunksUsed: 1,
              inputTokensEstimated: plan.totalEstimatedTokens,
              apiPromptTokens: resp.promptTokens,
              apiCompletionTokens: resp.completionTokens,
              elapsedSeconds: (Date.now() - startedAtMs) / 1000,
              wasTokenCapped: plan.wasTokenCapped,
              keptRawMessages: plan.keptRawMessages,
              totalRawMessages: plan.totalRawMessages,
              modelUsed: creds.model,
              imagesAnalyzed: visionImages.length,
              visionFallback: Boolean(resp.visionFallback),
            });

            await store.setCachedSummary(
              cacheKey,
              wf.guildId,
              result,
              settings.cacheTtlSeconds
            );

            await deliverSummary({
              store,
              rest,
              wf,
              result,
              convShape: {
                timeRangeLabel: conv.timeRangeLabel,
                participants: conv.participants,
                participantsSummary: conv.participantsSummary,
                requesterMentions: conv.requesterMentions,
                refToJumpUrl: conv.refToJumpUrl,
                validRefIds: conv.validRefIds,
                nonBreakTurnCount,
                rawMessageCount: conv.rawMessageCount,
                keptMessageCount: conv.keptMessageCount,
              },
              hitFetchCap: fetchRes.hitHardCap,
              fromCache: false,
            });

            return { done: true };
          }

          // Map-Reduce mode: encrypt chunks before returning into Workflow step state.
          await safePatch(
            t("progress_map_reduce", {
              fetched: conv.rawMessageCount,
              tokens: plan.totalEstimatedTokens,
              chunks: plan.chunks.length,
              model: creds.model,
            })
          );

          let encryptedChunks: EncryptedBlob[] = [];
          const perChunkMediaCap = Math.min(4, settings.maxVisionImages);
          for (const chunk of plan.chunks) {
            const chunkRefIds = new Set(chunk.turns.map((turn) => turn.refId));
            const chunkMedia = selectMediaCandidates(
              conv.mediaCandidates.filter((m) => chunkRefIds.has(m.refId)),
              perChunkMediaCap
            );
            const serialized = JSON.stringify({
              chunkText: renderChunkText(chunk),
              media: chunkMedia,
            });
            encryptedChunks.push(
              await vault.encryptEphemeral(serialized, wf.jobId)
            );
          }

          let wasTokenCapped = plan.wasTokenCapped;
          const makeState = (): PrepareMapReduceOutput => ({
            done: false,
            encryptedChunks,
            langCode,
            model: creds.model,
            timeRangeLabel: conv.timeRangeLabel,
            participants: [...conv.participants],
            participantsSummary: conv.participantsSummary,
            requesterMentions: [...conv.requesterMentions],
            refToJumpUrl: conv.refToJumpUrl,
            validRefIds: conv.validRefIds,
            nonBreakTurnCount,
            rawMessageCount: conv.rawMessageCount,
            keptRawMessages: plan.keptRawMessages,
            totalEstimatedTokens: plan.totalEstimatedTokens,
            wasTokenCapped,
            hitHardCap: fetchRes.hitHardCap,
            latestMessageId: fetchRes.latestMessageId,
            startedAtMs,
          });

          // Guard against exceeding Cloudflare Workflows 1 MiB step state limit.
          const textEnc = new TextEncoder();
          while (
            encryptedChunks.length > 1 &&
            textEnc.encode(JSON.stringify(makeState())).byteLength >
              MAX_STEP_PAYLOAD_BYTES
          ) {
            encryptedChunks = encryptedChunks.slice(1);
            wasTokenCapped = true;
          }

          return makeState();
        }
      );

      if (prepared.done) {
        return;
      }

      // Parallel Map stage in bounded batches (respects MAX_PARALLEL_MAP_CALLS).
      const totalChunks = prepared.encryptedChunks.length;
      const mapOutputs: MapStepOutput[] = [];
      const batchSize = settings.maxParallelMapCalls;

      for (let start = 0; start < totalChunks; start += batchSize) {
        const end = Math.min(totalChunks, start + batchSize);
        const batchPromises: Promise<MapStepOutput>[] = [];

        for (let idx = start; idx < end; idx += 1) {
          const blob = prepared.encryptedChunks[idx]!;
          batchPromises.push(
            step.do<MapStepOutput>(
              `map-chunk-${idx}`,
              {
                retries: { limit: 2, delay: "3 seconds", backoff: "exponential" },
                timeout: "4 minutes",
              },
              async () => {
                const creds = await vault.getRuntimeCredentials(wf.guildId);
                if (!creds) {
                  throw new NonRetryableError(t("not_configured"));
                }
                const decrypted = await vault.decryptEphemeral(blob, wf.jobId);
                let chunkText = decrypted;
                let chunkMedia: MediaCandidate[] = [];
                try {
                  const parsedPayload = JSON.parse(decrypted) as {
                    chunkText?: string;
                    media?: MediaCandidate[];
                  };
                  if (typeof parsedPayload.chunkText === "string") {
                    chunkText = parsedPayload.chunkText;
                    chunkMedia = Array.isArray(parsedPayload.media)
                      ? parsedPayload.media
                      : [];
                  }
                } catch {
                  // Plain text fallback.
                }
                const visionImages = await fetchVisionImages(
                  chunkMedia,
                  Math.min(4, settings.maxVisionImages)
                );
                const mapMsgs = buildMapChunkMessages({
                  chunkIndex: idx,
                  totalChunks,
                  channelName: wf.channelName,
                  participantsSummary: prepared.participantsSummary,
                  chunkText,
                  languageCode: prepared.langCode,
                  focusQuery: wf.focusQuery,
                  visionImages,
                });
                let resp;
                try {
                  resp = await llm.completeChat(creds, mapMsgs, {
                    maxTokens: 3000,
                    temperature: 0.2,
                    jsonMode: true,
                  });
                } catch (err) {
                  throw classifyError(err);
                }
                const parsed = extractJsonObject(resp.content);
                return {
                  segmentJsonStr: JSON.stringify(
                    parsed ?? {
                      segment_index: idx + 1,
                      raw_notes: stripThinkTags(resp.content),
                    }
                  ),
                  promptTokens: resp.promptTokens,
                  completionTokens: resp.completionTokens,
                  imagesAnalyzed: visionImages.length,
                  visionFallback: Boolean(resp.visionFallback),
                };
              }
            )
          );
        }

        const resolvedBatch = await Promise.all(batchPromises);
        mapOutputs.push(...resolvedBatch);
      }

      // Reduce stage: merge segment extractions and deliver final editorial embed.
      await step.do(
        "reduce-and-deliver",
        {
          retries: { limit: 2, delay: "3 seconds", backoff: "exponential" },
          timeout: "4 minutes",
        },
        async () => {
          const creds = await vault.getRuntimeCredentials(wf.guildId);
          if (!creds) {
            throw new NonRetryableError(t("not_configured"));
          }

          let totalPromptTokens = 0;
          let totalCompletionTokens = 0;
          let totalImagesAnalyzed = 0;
          let anyVisionFallback = false;
          const segments: unknown[] = [];
          for (const out of mapOutputs) {
            totalPromptTokens += out.promptTokens;
            totalCompletionTokens += out.completionTokens;
            totalImagesAnalyzed += out.imagesAnalyzed;
            if (out.visionFallback) anyVisionFallback = true;
            segments.push(JSON.parse(out.segmentJsonStr));
          }

          const reduceMsgs = buildReduceMessages({
            channelName: wf.channelName,
            timeRange: prepared.timeRangeLabel,
            participantsSummary: prepared.participantsSummary,
            segmentSummariesJson: JSON.stringify(segments),
            languageCode: prepared.langCode,
            focusQuery: wf.focusQuery,
          });

          let reduceResp;
          try {
            reduceResp = await llm.completeChat(creds, reduceMsgs, {
              maxTokens: 4096,
              temperature: DEFAULT_SUMMARY_TEMPERATURE,
              jsonMode: true,
            });
          } catch (err) {
            throw classifyError(err);
          }
          totalPromptTokens += reduceResp.promptTokens;
          totalCompletionTokens += reduceResp.completionTokens;

          const result = parseAndValidateSummary(reduceResp.content, {
            validRefIds: new Set(prepared.validRefIds),
            strategy: "map_reduce",
            chunksUsed: totalChunks,
            inputTokensEstimated: prepared.totalEstimatedTokens,
            apiPromptTokens: totalPromptTokens,
            apiCompletionTokens: totalCompletionTokens,
            elapsedSeconds: (Date.now() - prepared.startedAtMs) / 1000,
            wasTokenCapped: prepared.wasTokenCapped,
            keptRawMessages: prepared.keptRawMessages,
            totalRawMessages: prepared.rawMessageCount,
            modelUsed: creds.model,
            imagesAnalyzed: totalImagesAnalyzed,
            visionFallback: anyVisionFallback,
          });

          const cacheKey = makeSummaryCacheKey({
            guildId: wf.guildId,
            channelId: wf.channelId,
            latestMessageId: prepared.latestMessageId,
            scopeTag: wf.scopeTag,
            languageCode: prepared.langCode,
            focusQuery: wf.focusQuery,
            modelId: creds.model,
          });

          await store.setCachedSummary(
            cacheKey,
            wf.guildId,
            result,
            settings.cacheTtlSeconds
          );

          await deliverSummary({
            store,
            rest,
            wf,
            result,
            convShape: {
              timeRangeLabel: prepared.timeRangeLabel,
              participants: prepared.participants,
              participantsSummary: prepared.participantsSummary,
              requesterMentions: prepared.requesterMentions,
              refToJumpUrl: prepared.refToJumpUrl,
              validRefIds: prepared.validRefIds,
              nonBreakTurnCount: prepared.nonBreakTurnCount,
              rawMessageCount: prepared.rawMessageCount,
              keptMessageCount: prepared.keptRawMessages,
            },
            hitFetchCap: prepared.hitHardCap,
            fromCache: false,
          });
        }
      );
    } catch (err) {
      const reason =
        err instanceof Error && err.message
          ? err.message
          : t("unexpected_command_error");
      await safePatch(t("summary_failed", { error: reason }));
    } finally {
      await store.releaseGuildJob(wf.jobId).catch(() => {});
    }
  }
}
