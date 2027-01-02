import { loadSettings, type Env, type SummarizeWorkflowParams } from "../env";
import { getLanguageSpec, t } from "../i18n";
import { LLMError, UnifiedLLMClient } from "../llm/client";
import { getPreset } from "../llm/presets";
import { buildImageOcrMessages } from "../llm/prompts";
import { parseAndValidateImageOcr } from "../llm/summarizer";
import {
  checkRoleAboveBot,
  hasChannelHistoryPermission,
} from "../security/permissions";
import { D1KeyVault } from "../security/vault";
import { D1Store } from "../storage/d1-store";
import { parseSinceDuration } from "./fetcher";
import {
  extractMessageMediaCandidates,
  fetchVisionImages,
  type MediaCandidate,
} from "./media";
import { DiscordRestClient } from "./rest";
import {
  CALLBACK_TYPE,
  INTERACTION_TYPE,
  MESSAGE_FLAG_EPHEMERAL,
  type DiscordEmbed,
  type DiscordInteraction,
  type DiscordModalComponent,
} from "./types";
import {
  buildApiConfigModal,
  buildConfigPanel,
  buildManualModelModal,
  buildModelPickerComponents,
  formatLlmError,
  verifyAndSwitchModel,
  type ModelPickerPayload,
} from "./ui-config";
import {
  buildImageOcrEmbed,
  buildSummaryComponents,
  COLOR_AMBER,
  COLOR_INK_SLATE,
  COLOR_SAGE,
} from "./ui-summary";

const NO_MENTIONS = { parse: [] as string[] };

export interface SummarySessionMeta {
  guildId: string;
  channelId: string;
  channelName: string;
  requesterId: string;
  requesterDisplay: string;
  count?: number;
  sinceMinutes?: number;
  afterMessageId?: string;
  focusQuery?: string;
  imagesOnly?: boolean;
  scopeTag: string;
  isPrivate: boolean;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return Response.json(payload, { status });
}

function messageResponse(
  data: {
    content?: string;
    embeds?: DiscordEmbed[];
    components?: unknown[];
    ephemeral?: boolean;
  },
  type: number = CALLBACK_TYPE.CHANNEL_MESSAGE_WITH_SOURCE
): Response {
  return jsonResponse({
    type,
    data: {
      ...(data.content !== undefined ? { content: data.content } : {}),
      ...(data.embeds !== undefined ? { embeds: data.embeds } : {}),
      ...(data.components !== undefined ? { components: data.components } : {}),
      ...(data.ephemeral ? { flags: MESSAGE_FLAG_EPHEMERAL } : {}),
      allowed_mentions: NO_MENTIONS,
    },
  });
}

function deferResponse(ephemeral: boolean): Response {
  return jsonResponse({
    type: CALLBACK_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
    data: ephemeral ? { flags: MESSAGE_FLAG_EPHEMERAL } : {},
  });
}

function getCallerIdentity(interaction: DiscordInteraction): {
  id: string;
  displayName: string;
} {
  const user = interaction.member?.user ?? interaction.user;
  const id = user?.id ?? "";
  const displayName = (
    interaction.member?.nick ||
    user?.global_name ||
    user?.username ||
    "Member"
  ).trim();
  return { id, displayName };
}

function getOptionValue(
  interaction: DiscordInteraction,
  name: string
): string | number | boolean | undefined {
  return interaction.data?.options?.find((opt) => opt.name === name)?.value;
}

function getModalFieldValue(
  components: readonly DiscordModalComponent[] | undefined,
  customId: string
): string {
  for (const row of components ?? []) {
    for (const comp of row.components ?? []) {
      if (comp.custom_id === customId) {
        return (comp.value ?? "").trim();
      }
    }
  }
  return "";
}

function randomSessionId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}

async function resolveRoleCheck(
  interaction: DiscordInteraction,
  env: Env,
  store: D1Store,
  rest: DiscordRestClient
) {
  const guildId = interaction.guild_id;
  const caller = getCallerIdentity(interaction);
  if (!guildId || !caller.id) {
    return {
      allowed: false,
      reason: "guild_only" as const,
      botTopRoleName: "@everyone",
    };
  }

  let cached = await store.getGuildRoleCache(guildId);
  if (!cached) {
    const [guild, botMember] = await Promise.all([
      rest.getGuild(guildId),
      rest.getGuildMember(guildId, env.DISCORD_APPLICATION_ID),
    ]);
    const rolePositions: Record<string, number> = {};
    const roleNames: Record<string, string> = {};
    for (const role of guild.roles ?? []) {
      rolePositions[role.id] = role.position;
      roleNames[role.id] = role.name;
    }
    let botTopPos = 0;
    let botTopName = "@everyone";
    for (const rid of botMember.roles ?? []) {
      const pos = rolePositions[rid];
      if (pos !== undefined && pos > botTopPos) {
        botTopPos = pos;
        botTopName = roleNames[rid] ?? "@everyone";
      }
    }
    cached = {
      ownerId: guild.owner_id,
      botTopPos,
      botTopName,
      rolePositions,
      expiresAtMs: Date.now() + 60_000,
    };
    await store.setGuildRoleCache(guildId, {
      ownerId: cached.ownerId,
      botTopPos: cached.botTopPos,
      botTopName: cached.botTopName,
      rolePositions: cached.rolePositions,
    });
  }

  return checkRoleAboveBot({
    memberId: caller.id,
    memberRoleIds: interaction.member?.roles ?? [],
    guildOwnerId: cached.ownerId,
    botTopRolePos: cached.botTopPos,
    botTopRoleName: cached.botTopName,
    rolePositions: cached.rolePositions,
  });
}

async function requireRoleAboveBot(
  interaction: DiscordInteraction,
  env: Env,
  store: D1Store,
  rest: DiscordRestClient
): Promise<{ allowed: true } | { allowed: false; response: Response }> {
  try {
    const perm = await resolveRoleCheck(interaction, env, store, rest);
    if (perm.allowed) return { allowed: true };
    const key = perm.reason === "guild_only" ? "guild_only" : "perm_role_too_low";
    return {
      allowed: false,
      response: messageResponse({
        content: t(key, { bot_role: perm.botTopRoleName }),
        ephemeral: true,
      }),
    };
  } catch {
    return {
      allowed: false,
      response: messageResponse({
        content: t("unexpected_command_error"),
        ephemeral: true,
      }),
    };
  }
}

async function enqueueSummarizeJob(params: {
  interaction: DiscordInteraction;
  env: Env;
  store: D1Store;
  vault: D1KeyVault;
  guildId: string;
  channelId: string;
  channelName: string;
  count?: number;
  sinceMinutes?: number;
  afterMessageId?: string;
  focusQuery?: string;
  imagesOnly?: boolean;
  scopeTag: string;
  isPrivate: boolean;
  bypassCache: boolean;
  isComponentUpdate?: boolean;
}): Promise<Response> {
  const settings = loadSettings(params.env);
  const caller = getCallerIdentity(params.interaction);

  const status = await params.vault.getPublicStatus(params.guildId);
  if (!status.configured) {
    return messageResponse({ content: t("not_configured"), ephemeral: true });
  }

  if (!hasChannelHistoryPermission(params.interaction.app_permissions)) {
    return messageResponse({
      content: t("perm_no_channel_history"),
      ephemeral: true,
    });
  }

  const waitSec = await params.store.checkCooldownRemaining(
    params.guildId,
    caller.id,
    settings.userCooldownSeconds
  );
  if (waitSec > 0) {
    return messageResponse({
      content: t("cooldown_wait", { seconds: waitSec }),
      ephemeral: true,
    });
  }

  const jobId = `tldr-${crypto.randomUUID()}`;
  const acquired = await params.store.tryAcquireGuildJob(
    jobId,
    params.guildId,
    settings.maxConcurrentPerGuild,
    300
  );
  if (!acquired) {
    return messageResponse({ content: t("guild_busy"), ephemeral: true });
  }

  await params.store.touchCooldown(params.guildId, caller.id);

  const workflowParams: SummarizeWorkflowParams = {
    jobId,
    guildId: params.guildId,
    channelId: params.channelId,
    channelName: params.channelName,
    requesterId: caller.id,
    requesterDisplay: caller.displayName,
    applicationId: params.interaction.application_id,
    interactionToken: params.interaction.token,
    count: params.count,
    sinceMinutes: params.sinceMinutes,
    afterMessageId: params.afterMessageId,
    focusQuery: params.focusQuery,
    imagesOnly: params.imagesOnly,
    scopeTag: params.scopeTag,
    isPrivate: params.isPrivate,
    bypassCache: params.bypassCache,
  };

  try {
    await params.env.SUMMARIZE_WORKFLOW.create({
      id: jobId,
      params: workflowParams,
    });
  } catch {
    await params.store.releaseGuildJob(jobId);
    return messageResponse({
      content: t("unexpected_command_error"),
      ephemeral: true,
    });
  }

  if (params.isComponentUpdate) {
    return messageResponse(
      { content: t("btn_working"), embeds: [], components: [] },
      CALLBACK_TYPE.UPDATE_MESSAGE
    );
  }
  return deferResponse(params.isPrivate);
}

async function handleSlashCommand(
  interaction: DiscordInteraction,
  env: Env,
  ctx: ExecutionContext,
  store: D1Store,
  vault: D1KeyVault,
  llm: UnifiedLLMClient,
  rest: DiscordRestClient
): Promise<Response> {
  const settings = loadSettings(env);
  const name = interaction.data?.name ?? "";
  const guildId = interaction.guild_id;

  if (name === "help") {
    return messageResponse({
      embeds: [
        {
          title: t("help_title"),
          description: t("help_desc"),
          color: COLOR_INK_SLATE,
          fields: [
            {
              name: t("help_setup_header"),
              value: t("help_setup_body"),
              inline: false,
            },
            {
              name: t("help_usage_header"),
              value: t("help_usage_body"),
              inline: false,
            },
          ],
          footer: { text: t("help_footer") },
        },
      ],
    });
  }

  if (!guildId) {
    return messageResponse({ content: t("guild_only"), ephemeral: true });
  }

  if (name === "status") {
    const [langCode, status] = await Promise.all([
      store.getLanguage(guildId, settings.defaultLanguage),
      vault.getPublicStatus(guildId),
    ]);
    const langSpec = getLanguageSpec(langCode, settings.defaultLanguage);
    const fields = [
      {
        name: t("status_field_state"),
        value: t(
          status.configured ? "status_configured_yes" : "status_configured_no"
        ),
        inline: false,
      },
    ];
    // Privacy invariant: /status never exposes endpoint host or URL.
    if (status.configured) {
      fields.push(
        {
          name: t("status_field_provider"),
          value: `**${status.providerName}**`,
          inline: true,
        },
        {
          name: t("status_field_model"),
          value: `\`${status.model}\``,
          inline: true,
        }
      );
    }
    fields.push(
      {
        name: t("status_field_lang"),
        value: langSpec.label,
        inline: false,
      },
      {
        name: t("status_field_limits"),
        value: t("status_limits_val", {
          max_msgs: settings.maxMessagesHardCap,
          max_days: settings.maxDaysSince,
          max_tokens: settings.maxTotalInputTokens,
          storage_mode: status.storageMode,
        }),
        inline: false,
      }
    );
    return messageResponse({
      embeds: [
        {
          title: t("status_title"),
          color: status.configured ? COLOR_SAGE : COLOR_AMBER,
          fields,
          footer: { text: t("status_footer") },
        },
      ],
    });
  }

  if (name === "config") {
    const auth = await requireRoleAboveBot(interaction, env, store, rest);
    if (!auth.allowed) return auth.response;
    const panel = buildConfigPanel(vault.storageMode);
    return messageResponse({ ...panel, ephemeral: true });
  }

  if (name === "language") {
    const auth = await requireRoleAboveBot(interaction, env, store, rest);
    if (!auth.allowed) return auth.response;
    const chosen = String(getOptionValue(interaction, "language") ?? "en");
    const spec = await store.setLanguage(
      guildId,
      chosen,
      settings.defaultLanguage
    );
    return messageResponse({
      content: t("lang_updated", { language_label: spec.label }),
    });
  }

  if (name === "reset_config") {
    const auth = await requireRoleAboveBot(interaction, env, store, rest);
    if (!auth.allowed) return auth.response;
    const deleted = await vault.deleteConfig(guildId);
    await store.clearGuildCache(guildId);
    return messageResponse({
      content: t(deleted ? "config_reset_done" : "config_reset_empty"),
      ephemeral: true,
    });
  }

  if (name === "model") {
    const auth = await requireRoleAboveBot(interaction, env, store, rest);
    if (!auth.allowed) return auth.response;

    const status = await vault.getPublicStatus(guildId);
    if (!status.configured) {
      return messageResponse({ content: t("not_configured"), ephemeral: true });
    }

    const directModel = String(
      getOptionValue(interaction, "model_id") ?? ""
    ).trim();
    if (directModel) {
      ctx.waitUntil(
        (async () => {
          const outcome = await verifyAndSwitchModel({
            guildId,
            newModel: directModel,
            vault,
            llmClient: llm,
            store,
          });
          await rest.editOriginalInteractionResponse(
            interaction.application_id,
            interaction.token,
            { content: outcome.message, allowed_mentions: NO_MENTIONS }
          );
        })()
      );
      return messageResponse({
        content: t("model_testing", {
          model: directModel,
          provider_name: status.providerName,
        }),
        ephemeral: true,
      });
    }

    ctx.waitUntil(
      (async () => {
        try {
          const creds = await vault.getRuntimeCredentials(guildId);
          if (!creds) {
            await rest.editOriginalInteractionResponse(
              interaction.application_id,
              interaction.token,
              { content: t("not_configured") }
            );
            return;
          }
          let models: string[] = [];
          let fetchError = "";
          try {
            models = await llm.listChatModels(creds);
          } catch (err) {
            fetchError =
              err instanceof LLMError
                ? formatLlmError(err)
                : err instanceof Error
                  ? err.name
                  : "Error";
          }

          const description =
            models.length > 0
              ? t("model_panel_desc", {
                  provider_name: status.providerName,
                  endpoint_host: status.endpointHost,
                  current_model: status.model,
                  count: models.length,
                })
              : t("model_panel_no_list", {
                  provider_name: status.providerName,
                  endpoint_host: status.endpointHost,
                  current_model: status.model,
                  reason: fetchError || "empty list",
                });

          const panelEmbed: DiscordEmbed = {
            title: t("model_panel_title"),
            description,
            color: COLOR_INK_SLATE,
          };
          const payload: ModelPickerPayload = {
            models,
            currentModel: status.model,
            panelEmbed,
          };
          const sessionId = randomSessionId();
          await store.saveUiSession(sessionId, guildId, "model_picker", payload, 300);
          await rest.editOriginalInteractionResponse(
            interaction.application_id,
            interaction.token,
            {
              embeds: [panelEmbed],
              components: buildModelPickerComponents(sessionId, payload, 0),
              allowed_mentions: NO_MENTIONS,
            }
          );
        } catch {
          await rest.editOriginalInteractionResponse(
            interaction.application_id,
            interaction.token,
            { content: t("unexpected_command_error") }
          );
        }
      })()
    );
    return deferResponse(true);
  }

  if (name === "tldr") {
    const channelId = interaction.channel_id;
    if (!channelId) {
      return messageResponse({ content: t("guild_only"), ephemeral: true });
    }
    const rawSince = String(getOptionValue(interaction, "since") ?? "").trim();
    const rawCount = getOptionValue(interaction, "count");
    const rawFocus = String(getOptionValue(interaction, "focus") ?? "").trim();
    const isPrivate = Boolean(getOptionValue(interaction, "private") ?? false);
    const imagesOnly = Boolean(
      getOptionValue(interaction, "images_only") ?? false
    );

    let count: number | undefined;
    let sinceMinutes: number | undefined;
    let scopeTag: string;

    if (rawSince) {
      const parsedMins = parseSinceDuration(rawSince, settings.maxDaysSince);
      if (parsedMins === null) {
        return messageResponse({
          content: t("invalid_since", { max_days: settings.maxDaysSince }),
          ephemeral: true,
        });
      }
      sinceMinutes = parsedMins;
      scopeTag = `since:${rawSince.toLowerCase()}`;
    } else {
      const parsedCount =
        rawCount === undefined
          ? settings.defaultMessageCount
          : Number(rawCount);
      if (
        !Number.isInteger(parsedCount) ||
        parsedCount < settings.minMessageCount ||
        parsedCount > settings.maxMessagesHardCap
      ) {
        return messageResponse({
          content: t("invalid_count", {
            min_count: settings.minMessageCount,
            max_count: settings.maxMessagesHardCap,
          }),
          ephemeral: true,
        });
      }
      count = parsedCount;
      scopeTag = `count:${parsedCount}`;
    }

    if (imagesOnly) {
      scopeTag = `${scopeTag}:images`;
    }

    return enqueueSummarizeJob({
      interaction,
      env,
      store,
      vault,
      guildId,
      channelId,
      channelName: interaction.channel?.name ?? "channel",
      count,
      sinceMinutes,
      focusQuery: rawFocus || undefined,
      imagesOnly: imagesOnly ? true : undefined,
      scopeTag,
      isPrivate,
      bypassCache: false,
    });
  }

  if (name === "TL;DR from here") {
    const channelId = interaction.channel_id;
    const targetMsgId = interaction.data?.target_id;
    if (!channelId || !targetMsgId) {
      return messageResponse({ content: t("guild_only"), ephemeral: true });
    }
    return enqueueSummarizeJob({
      interaction,
      env,
      store,
      vault,
      guildId,
      channelId,
      channelName: interaction.channel?.name ?? "channel",
      afterMessageId: targetMsgId,
      scopeTag: `after:${targetMsgId}`,
      isPrivate: false,
      bypassCache: false,
    });
  }

  if (name === "Summarize images") {
    const channelId = interaction.channel_id;
    const targetMsgId = interaction.data?.target_id;
    if (!channelId || !targetMsgId) {
      return messageResponse({ content: t("guild_only"), ephemeral: true });
    }

    const status = await vault.getPublicStatus(guildId);
    if (!status.configured) {
      return messageResponse({ content: t("not_configured"), ephemeral: true });
    }

    if (!hasChannelHistoryPermission(interaction.app_permissions)) {
      return messageResponse({
        content: t("perm_no_channel_history"),
        ephemeral: true,
      });
    }

    const caller = getCallerIdentity(interaction);
    const waitSec = await store.checkCooldownRemaining(
      guildId,
      caller.id,
      settings.userCooldownSeconds
    );
    if (waitSec > 0) {
      return messageResponse({
        content: t("cooldown_wait", { seconds: waitSec }),
        ephemeral: true,
      });
    }
    await store.touchCooldown(guildId, caller.id);

    const channelName = interaction.channel?.name ?? "channel";
    ctx.waitUntil(
      (async () => {
        const startedAtMs = Date.now();
        try {
          const targetMsg =
            interaction.data?.resolved?.messages?.[targetMsgId] ??
            (await rest.getChannelMessage(channelId, targetMsgId));
          const authorName = (
            targetMsg.author?.global_name ||
            targetMsg.author?.username ||
            "Member"
          ).trim();

          const rawCandidates = extractMessageMediaCandidates(targetMsg);
          const candidates: MediaCandidate[] = rawCandidates.map((item) => ({
            refId: 1,
            authorName,
            kind: item.kind,
            label: item.label,
            proxyUrl: item.proxyUrl,
          }));
          if (candidates.length === 0) {
            await rest.editOriginalInteractionResponse(
              interaction.application_id,
              interaction.token,
              { content: t("ocr_no_images"), allowed_mentions: NO_MENTIONS }
            );
            return;
          }

          const visionImages = await fetchVisionImages(
            candidates,
            settings.maxVisionImages
          );
          if (visionImages.length === 0) {
            await rest.editOriginalInteractionResponse(
              interaction.application_id,
              interaction.token,
              { content: t("ocr_no_images"), allowed_mentions: NO_MENTIONS }
            );
            return;
          }

          const [creds, langCode] = await Promise.all([
            vault.getRuntimeCredentials(guildId),
            store.getLanguage(guildId, settings.defaultLanguage),
          ]);
          if (!creds) {
            await rest.editOriginalInteractionResponse(
              interaction.application_id,
              interaction.token,
              { content: t("not_configured"), allowed_mentions: NO_MENTIONS }
            );
            return;
          }

          const msgs = buildImageOcrMessages({
            channelName,
            authorName,
            messageText: (targetMsg.content ?? "").trim(),
            languageCode: langCode,
            visionImages,
          });
          const resp = await llm.completeChat(creds, msgs, {
            maxTokens: 2048,
            temperature: 0.2,
            jsonMode: true,
          });
          if (resp.visionFallback) {
            await rest.editOriginalInteractionResponse(
              interaction.application_id,
              interaction.token,
              {
                content: t("ocr_vision_unsupported", { model: creds.model }),
                allowed_mentions: NO_MENTIONS,
              }
            );
            return;
          }

          const result = parseAndValidateImageOcr(resp.content, {
            imagesAnalyzed: visionImages.length,
            visionFallback: false,
            elapsedSeconds: (Date.now() - startedAtMs) / 1000,
            modelUsed: creds.model,
          });
          const msgChannelId = targetMsg.channel_id || channelId;
          const messageJumpUrl = `https://discord.com/channels/${guildId}/${msgChannelId}/${targetMsgId}`;
          const embed = buildImageOcrEmbed({
            result,
            channelName,
            authorName,
            messageJumpUrl,
            requesterDisplay: caller.displayName,
          });
          await rest.editOriginalInteractionResponse(
            interaction.application_id,
            interaction.token,
            {
              content: null,
              embeds: [embed],
              allowed_mentions: NO_MENTIONS,
            }
          );
        } catch (err) {
          const content =
            err instanceof LLMError
              ? t("summary_failed", { error: formatLlmError(err) })
              : t("unexpected_command_error");
          await rest
            .editOriginalInteractionResponse(
              interaction.application_id,
              interaction.token,
              { content, allowed_mentions: NO_MENTIONS }
            )
            .catch(() => {});
        }
      })()
    );
    return deferResponse(false);
  }

  return messageResponse({
    content: t("unexpected_command_error"),
    ephemeral: true,
  });
}

async function handleComponent(
  interaction: DiscordInteraction,
  env: Env,
  ctx: ExecutionContext,
  store: D1Store,
  vault: D1KeyVault,
  llm: UnifiedLLMClient,
  rest: DiscordRestClient
): Promise<Response> {
  const customId = interaction.data?.custom_id ?? "";
  const guildId = interaction.guild_id;
  if (!guildId) {
    return messageResponse({ content: t("guild_only"), ephemeral: true });
  }

  if (customId === "cfg:provider") {
    const auth = await requireRoleAboveBot(interaction, env, store, rest);
    if (!auth.allowed) return auth.response;
    const selectedId = interaction.data?.values?.[0] ?? "custom";
    const modal = buildApiConfigModal(getPreset(selectedId));
    return jsonResponse({ type: CALLBACK_TYPE.MODAL, data: modal });
  }

  if (customId.startsWith("mdl:")) {
    const parts = customId.split(":");
    const action = parts[1] ?? "";
    const sessionId = parts[2] ?? "";

    if (action === "manual") {
      const auth = await requireRoleAboveBot(interaction, env, store, rest);
      if (!auth.allowed) return auth.response;
      const status = await vault.getPublicStatus(guildId);
      return jsonResponse({
        type: CALLBACK_TYPE.MODAL,
        data: buildManualModelModal(status.model),
      });
    }

    const session = await store.getUiSession(sessionId);
    if (!session || session.guildId !== guildId) {
      return messageResponse(
        { content: t("session_expired"), embeds: [], components: [] },
        CALLBACK_TYPE.UPDATE_MESSAGE
      );
    }
    const payload = JSON.parse(session.payloadJson) as ModelPickerPayload;

    if (action === "prev" || action === "next") {
      const curPage = Number.parseInt(parts[3] ?? "0", 10) || 0;
      const nextPage = action === "prev" ? Math.max(0, curPage - 1) : curPage + 1;
      return messageResponse(
        {
          embeds: [payload.panelEmbed],
          components: buildModelPickerComponents(sessionId, payload, nextPage),
        },
        CALLBACK_TYPE.UPDATE_MESSAGE
      );
    }

    if (action === "sel") {
      const auth = await requireRoleAboveBot(interaction, env, store, rest);
      if (!auth.allowed) return auth.response;

      const selectedModel = (interaction.data?.values?.[0] ?? "").trim();
      const status = await vault.getPublicStatus(guildId);
      if (!status.configured) {
        return messageResponse(
          { content: t("not_configured"), embeds: [], components: [] },
          CALLBACK_TYPE.UPDATE_MESSAGE
        );
      }

      const curPage = Number.parseInt(parts[3] ?? "0", 10) || 0;
      ctx.waitUntil(
        (async () => {
          const outcome = await verifyAndSwitchModel({
            guildId,
            newModel: selectedModel,
            vault,
            llmClient: llm,
            store,
          });
          if (outcome.ok) {
            await rest.editOriginalInteractionResponse(
              interaction.application_id,
              interaction.token,
              {
                content: outcome.message,
                embeds: [],
                components: [],
                allowed_mentions: NO_MENTIONS,
              }
            );
          } else {
            await rest.editOriginalInteractionResponse(
              interaction.application_id,
              interaction.token,
              {
                content: outcome.message,
                embeds: [payload.panelEmbed],
                components: buildModelPickerComponents(
                  sessionId,
                  payload,
                  curPage
                ),
                allowed_mentions: NO_MENTIONS,
              }
            );
          }
        })()
      );
      return messageResponse(
        {
          content: t("model_testing", {
            model: selectedModel,
            provider_name: status.providerName,
          }),
          embeds: [],
          components: [],
        },
        CALLBACK_TYPE.UPDATE_MESSAGE
      );
    }
  }

  if (customId.startsWith("sum:")) {
    const parts = customId.split(":");
    const action = parts[1] ?? "";
    const sessionId = parts[2] ?? "";

    const session = await store.getSummarySession(sessionId);
    if (!session || session.guildId !== guildId) {
      return messageResponse({
        content: t("session_expired"),
        ephemeral: true,
      });
    }

    if (action === "prev" || action === "next") {
      const embeds = JSON.parse(session.embedsJson) as DiscordEmbed[];
      const curPage = Number.parseInt(parts[3] ?? "0", 10) || 0;
      const nextPage =
        action === "prev"
          ? Math.max(0, curPage - 1)
          : Math.min(embeds.length - 1, curPage + 1);
      const targetEmbed = embeds[nextPage] ?? embeds[0];
      return messageResponse(
        {
          embeds: targetEmbed ? [targetEmbed] : [],
          components: buildSummaryComponents(
            sessionId,
            nextPage,
            embeds.length
          ),
        },
        CALLBACK_TYPE.UPDATE_MESSAGE
      );
    }

    if (action === "regen") {
      const meta = JSON.parse(session.metaJson) as SummarySessionMeta;
      return enqueueSummarizeJob({
        interaction,
        env,
        store,
        vault,
        guildId: meta.guildId,
        channelId: meta.channelId,
        channelName: meta.channelName,
        count: meta.count,
        sinceMinutes: meta.sinceMinutes,
        afterMessageId: meta.afterMessageId,
        focusQuery: meta.focusQuery,
        imagesOnly: meta.imagesOnly,
        scopeTag: meta.scopeTag,
        isPrivate: meta.isPrivate,
        bypassCache: true,
        isComponentUpdate: true,
      });
    }
  }

  return messageResponse({
    content: t("session_expired"),
    ephemeral: true,
  });
}

async function handleModalSubmit(
  interaction: DiscordInteraction,
  env: Env,
  ctx: ExecutionContext,
  store: D1Store,
  vault: D1KeyVault,
  llm: UnifiedLLMClient,
  rest: DiscordRestClient
): Promise<Response> {
  const customId = interaction.data?.custom_id ?? "";
  const guildId = interaction.guild_id;
  if (!guildId) {
    return messageResponse({ content: t("guild_only"), ephemeral: true });
  }

  const auth = await requireRoleAboveBot(interaction, env, store, rest);
  if (!auth.allowed) return auth.response;

  if (customId.startsWith("cfg:modal:")) {
    const presetId = customId.slice("cfg:modal:".length);
    const preset = getPreset(presetId);
    const rawApiKey = getModalFieldValue(interaction.data?.components, "api_key");
    const rawEndpoint = getModalFieldValue(
      interaction.data?.components,
      "endpoint"
    );
    const rawModel = getModalFieldValue(interaction.data?.components, "model");

    ctx.waitUntil(
      (async () => {
        try {
          const smoke = await llm.verifyCredentials({
            baseUrl: rawEndpoint,
            apiKey: rawApiKey,
            model: rawModel,
          });
          const status = await vault.setConfig(guildId, {
            providerId: preset.id,
            providerName: preset.name,
            baseUrl: smoke.normalizedBaseUrl,
            model: rawModel,
            apiKey: rawApiKey,
          });
          await store.clearGuildCache(guildId);
          await rest.editOriginalInteractionResponse(
            interaction.application_id,
            interaction.token,
            {
              content: t("config_success", {
                latency_ms: smoke.latencyMs,
                provider_name: status.providerName,
                endpoint_host: status.endpointHost,
                model: status.model,
                storage_mode: status.storageMode,
              }),
              allowed_mentions: NO_MENTIONS,
            }
          );
        } catch (err) {
          const errMsg =
            err instanceof LLMError
              ? formatLlmError(err)
              : t("err_unknown", {
                  detail: err instanceof Error ? err.name : "Error",
                });
          await rest.editOriginalInteractionResponse(
            interaction.application_id,
            interaction.token,
            {
              content: t("config_failed_keep_old", { error: errMsg }),
              allowed_mentions: NO_MENTIONS,
            }
          );
        }
      })()
    );

    return messageResponse({
      content: t("config_testing", {
        provider_name: preset.name,
        model: rawModel,
      }),
      ephemeral: true,
    });
  }

  if (customId === "mdl:modal") {
    const status = await vault.getPublicStatus(guildId);
    if (!status.configured) {
      return messageResponse({ content: t("not_configured"), ephemeral: true });
    }
    const newModel = getModalFieldValue(
      interaction.data?.components,
      "model_id"
    );

    ctx.waitUntil(
      (async () => {
        const outcome = await verifyAndSwitchModel({
          guildId,
          newModel,
          vault,
          llmClient: llm,
          store,
        });
        await rest.editOriginalInteractionResponse(
          interaction.application_id,
          interaction.token,
          { content: outcome.message, allowed_mentions: NO_MENTIONS }
        );
      })()
    );

    return messageResponse({
      content: t("model_testing", {
        model: newModel,
        provider_name: status.providerName,
      }),
      ephemeral: true,
    });
  }

  return messageResponse({
    content: t("unexpected_command_error"),
    ephemeral: true,
  });
}

export async function handleInteraction(
  interaction: DiscordInteraction,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  if (interaction.type === INTERACTION_TYPE.PING) {
    return jsonResponse({ type: CALLBACK_TYPE.PONG });
  }

  const settings = loadSettings(env);
  const store = new D1Store(env.DB);
  const vault = new D1KeyVault(env.DB, env.VAULT_MASTER_KEY);
  const llm = new UnifiedLLMClient({
    allowLocalEndpoints: settings.allowLocalEndpoints,
    requestTimeoutSeconds: settings.llmRequestTimeoutSeconds,
    smokeTestTimeoutSeconds: settings.smokeTestTimeoutSeconds,
  });
  const rest = new DiscordRestClient(env.DISCORD_BOT_TOKEN);

  if (interaction.type === INTERACTION_TYPE.APPLICATION_COMMAND) {
    return handleSlashCommand(interaction, env, ctx, store, vault, llm, rest);
  }
  if (interaction.type === INTERACTION_TYPE.MESSAGE_COMPONENT) {
    return handleComponent(interaction, env, ctx, store, vault, llm, rest);
  }
  if (interaction.type === INTERACTION_TYPE.MODAL_SUBMIT) {
    return handleModalSubmit(interaction, env, ctx, store, vault, llm, rest);
  }

  return messageResponse({
    content: t("unexpected_command_error"),
    ephemeral: true,
  });
}
