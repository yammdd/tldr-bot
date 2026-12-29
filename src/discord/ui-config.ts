import { t } from "../i18n";
import { LLMError, type UnifiedLLMClient } from "../llm/client";
import { PROVIDER_PRESETS, type ProviderPreset } from "../llm/presets";
import type { D1KeyVault } from "../security/vault";
import type { D1Store } from "../storage/d1-store";
import type {
  DiscordActionRow,
  DiscordButtonComponent,
  DiscordEmbed,
} from "./types";
import { COLOR_INK_SLATE } from "./ui-summary";

export function formatLlmError(error: LLMError): string {
  return t(error.code, {
    model: error.model,
    detail: error.detail || error.code,
  });
}

export function buildConfigPanel(storageMode: string): {
  embeds: DiscordEmbed[];
  components: DiscordActionRow[];
} {
  return {
    embeds: [
      {
        title: t("config_panel_title"),
        description: t("config_panel_desc", { storage_mode: storageMode }),
        color: COLOR_INK_SLATE,
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 3,
            custom_id: "cfg:provider",
            placeholder: t("config_select_placeholder").slice(0, 100),
            min_values: 1,
            max_values: 1,
            options: PROVIDER_PRESETS.map((p) => ({
              label: p.name,
              value: p.id,
              description: p.description.slice(0, 100),
            })),
          },
        ],
      },
    ],
  };
}

export function buildApiConfigModal(preset: ProviderPreset): {
  custom_id: string;
  title: string;
  components: DiscordActionRow[];
} {
  return {
    custom_id: `cfg:modal:${preset.id}`,
    title: t("config_modal_title", { provider_name: preset.name }).slice(0, 45),
    components: [
      {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: "api_key",
            style: 1,
            label: t("config_field_apikey").slice(0, 45),
            placeholder: "sk-... / AIza... / AQ....",
            required: true,
            min_length: 6,
            max_length: 300,
          },
        ],
      },
      {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: "endpoint",
            style: 1,
            label: t("config_field_endpoint").slice(0, 45),
            value: preset.defaultBaseUrl,
            placeholder: "https://api.example.com/v1",
            required: true,
            min_length: 8,
            max_length: 250,
          },
        ],
      },
      {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: "model",
            style: 1,
            label: t("config_field_model", {
              default_model: preset.defaultModel,
            }).slice(0, 45),
            value: preset.isCustom ? undefined : preset.defaultModel,
            placeholder: preset.defaultModel,
            required: true,
            min_length: 2,
            max_length: 120,
          },
        ],
      },
    ],
  };
}

export function buildManualModelModal(currentModel: string): {
  custom_id: string;
  title: string;
  components: DiscordActionRow[];
} {
  return {
    custom_id: "mdl:modal",
    title: t("model_modal_title").slice(0, 45),
    components: [
      {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: "model_id",
            style: 1,
            label: t("model_modal_field").slice(0, 45),
            value: currentModel || undefined,
            placeholder: currentModel || "gemini-2.5-flash",
            required: true,
            min_length: 2,
            max_length: 120,
          },
        ],
      },
    ],
  };
}

export interface ModelPickerPayload {
  models: string[];
  currentModel: string;
  panelEmbed: DiscordEmbed;
}

const MODEL_PAGE_SIZE = 25;

export function buildModelPickerComponents(
  sessionId: string,
  payload: ModelPickerPayload,
  page: number
): DiscordActionRow[] {
  const totalPages = Math.max(
    1,
    Math.ceil(payload.models.length / MODEL_PAGE_SIZE)
  );
  const clampedPage = Math.max(0, Math.min(totalPages - 1, page));
  const rows: DiscordActionRow[] = [];

  if (payload.models.length > 0) {
    const start = clampedPage * MODEL_PAGE_SIZE;
    const slice = payload.models.slice(start, start + MODEL_PAGE_SIZE);
    const activeLabel = t("model_option_active");
    rows.push({
      type: 1,
      components: [
        {
          type: 3,
          custom_id: `mdl:sel:${sessionId}:${clampedPage}`,
          placeholder: t("model_select_placeholder", {
            start: start + 1,
            end: start + slice.length,
            total: payload.models.length,
          }).slice(0, 100),
          min_values: 1,
          max_values: 1,
          options: slice.map((mid) => ({
            label: mid.slice(0, 100),
            value: mid.slice(0, 100),
            description: mid === payload.currentModel ? activeLabel : undefined,
            default: mid === payload.currentModel,
          })),
        },
      ],
    });
  }

  const buttons: DiscordButtonComponent[] = [];
  if (totalPages > 1) {
    buttons.push(
      {
        type: 2,
        style: 2,
        label: t("btn_prev"),
        custom_id: `mdl:prev:${sessionId}:${clampedPage}`,
        disabled: clampedPage <= 0,
      },
      {
        type: 2,
        style: 2,
        label: t("btn_next"),
        custom_id: `mdl:next:${sessionId}:${clampedPage}`,
        disabled: clampedPage >= totalPages - 1,
      }
    );
  }
  buttons.push({
    type: 2,
    style: 2,
    label: t("model_btn_manual"),
    custom_id: `mdl:manual:${sessionId}`,
  });

  rows.push({ type: 1, components: buttons });
  return rows;
}

export async function verifyAndSwitchModel(params: {
  guildId: string;
  newModel: string;
  vault: D1KeyVault;
  llmClient: UnifiedLLMClient;
  store: D1Store;
}): Promise<{ ok: boolean; message: string }> {
  const creds = await params.vault.getRuntimeCredentials(params.guildId);
  if (!creds) {
    return { ok: false, message: t("not_configured") };
  }

  const cleanModel = params.newModel.trim();
  try {
    const smoke = await params.llmClient.verifyCredentials({
      baseUrl: creds.baseUrl,
      apiKey: creds.apiKey,
      model: cleanModel,
    });
    const status = await params.vault.updateModel(params.guildId, cleanModel);
    await params.store.clearGuildCache(params.guildId);
    return {
      ok: true,
      message: t("model_switched", {
        latency_ms: smoke.latencyMs,
        provider_name: status.providerName,
        endpoint_host: status.endpointHost,
        model: status.model,
      }),
    };
  } catch (err) {
    const errorMsg =
      err instanceof LLMError
        ? formatLlmError(err)
        : t("err_unknown", {
            detail: err instanceof Error ? err.name : "Error",
          });
    return {
      ok: false,
      message: t("model_failed_keep_old", {
        new_model: cleanModel,
        old_model: creds.model,
        error: errorMsg,
      }),
    };
  }
}
