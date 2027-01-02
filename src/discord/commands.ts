import { LANGUAGE_LIST } from "../i18n";

export interface DiscordCommandDefinition {
  name: string;
  type: 1 | 3; // 1 = CHAT_INPUT, 3 = MESSAGE context menu
  description?: string;
  integration_types: number[];
  contexts: number[];
  options?: Record<string, unknown>[];
}

const GUILD_ONLY_INTEGRATION = {
  integration_types: [0],
  contexts: [0],
};

export const APPLICATION_COMMANDS: readonly DiscordCommandDefinition[] = [
  {
    name: "tldr",
    type: 1,
    description:
      "Summarize recent channel messages clearly with speaker attribution",
    ...GUILD_ONLY_INTEGRATION,
    options: [
      {
        name: "count",
        type: 4, // INTEGER
        description:
          "Number of recent messages to summarize (e.g. 100, 300, 500; default 100)",
        required: false,
      },
      {
        name: "since",
        type: 3, // STRING
        description:
          "Or summarize by time window (e.g. 30m, 2h, 12h, 24h, 3d, today)",
        required: false,
      },
      {
        name: "focus",
        type: 3, // STRING
        description: "Optional: specific topic or question to focus on",
        required: false,
      },
      {
        name: "private",
        type: 5, // BOOLEAN
        description:
          "Optional: set True so only you can see the summary (default: visible to everyone)",
        required: false,
      },
      {
        name: "images_only",
        type: 5, // BOOLEAN
        description:
          "Optional: summarize only images and screenshots shared in the selected range",
        required: false,
      },
    ],
  },
  {
    name: "TL;DR from here",
    type: 3, // MESSAGE context menu
    ...GUILD_ONLY_INTEGRATION,
  },
  {
    name: "Summarize images",
    type: 3, // MESSAGE context menu
    ...GUILD_ONLY_INTEGRATION,
  },
  {
    name: "config",
    type: 1,
    description:
      "Configure API Key, Endpoint, and Model privately (Owner or Role above Bot)",
    ...GUILD_ONLY_INTEGRATION,
  },
  {
    name: "model",
    type: 1,
    description:
      "Switch active LLM model without re-entering the API key (Owner or Role above Bot)",
    ...GUILD_ONLY_INTEGRATION,
    options: [
      {
        name: "model_id",
        type: 3, // STRING
        description:
          "Optional: enter a Model ID directly, or leave blank to list models from your endpoint",
        required: false,
      },
    ],
  },
  {
    name: "language",
    type: 1,
    description:
      "Set the summary output language for this server (Owner or Role above Bot)",
    ...GUILD_ONLY_INTEGRATION,
    options: [
      {
        name: "language",
        type: 3, // STRING
        description: "Language the AI writes summaries in",
        required: true,
        choices: LANGUAGE_LIST.map((spec) => ({
          name: spec.label,
          value: spec.code,
        })),
      },
    ],
  },
  {
    name: "status",
    type: 1,
    description:
      "View active bot configuration and limits (never displays the API key or endpoint)",
    ...GUILD_ONLY_INTEGRATION,
  },
  {
    name: "reset_config",
    type: 1,
    description:
      "Delete the server's saved API key and LLM configuration (Owner or Role above Bot)",
    ...GUILD_ONLY_INTEGRATION,
  },
  {
    name: "help",
    type: 1,
    description: "Quick setup and usage guide for TL;DR Bot",
    integration_types: [0],
    contexts: [0, 1, 2],
  },
];
