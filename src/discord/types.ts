export interface DiscordUser {
  id: string;
  username: string;
  global_name?: string | null;
  bot?: boolean;
}

export interface DiscordMember {
  user?: DiscordUser;
  nick?: string | null;
  roles: string[];
}

export interface DiscordRole {
  id: string;
  name: string;
  position: number;
}

export interface DiscordGuild {
  id: string;
  owner_id: string;
  roles: DiscordRole[];
}

export interface DiscordChannel {
  id: string;
  name?: string;
}

export interface DiscordAttachment {
  filename: string;
  content_type?: string | null;
  url?: string;
  proxy_url?: string;
  description?: string | null;
  width?: number | null;
  height?: number | null;
  size?: number;
}

export interface DiscordEmbedMedia {
  url?: string;
  proxy_url?: string;
}

export interface DiscordEmbed {
  type?: string;
  url?: string;
  title?: string;
  description?: string;
  color?: number;
  image?: DiscordEmbedMedia;
  thumbnail?: DiscordEmbedMedia;
  fields?: DiscordEmbedField[];
  footer?: { text: string };
}

export interface DiscordStickerItem {
  id: string;
  name: string;
}

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordMessageReference {
  message_id?: string;
}

export interface DiscordMessage {
  id: string;
  channel_id?: string;
  type?: number;
  content?: string;
  timestamp?: string;
  edited_timestamp?: string | null;
  author?: DiscordUser;
  mentions?: DiscordUser[];
  mention_roles?: string[];
  attachments?: DiscordAttachment[];
  embeds?: DiscordEmbed[];
  sticker_items?: DiscordStickerItem[];
  message_reference?: DiscordMessageReference;
  referenced_message?: DiscordMessage | null;
  message_snapshots?: Array<{ message?: Partial<DiscordMessage> }>;
}

export interface DiscordInteractionOption {
  name: string;
  type: number;
  value?: string | number | boolean;
}

export interface DiscordModalComponent {
  type: number;
  custom_id?: string;
  value?: string;
  components?: DiscordModalComponent[];
}

export interface DiscordInteractionData {
  id?: string;
  name?: string;
  type?: number;
  target_id?: string;
  custom_id?: string;
  component_type?: number;
  values?: string[];
  options?: DiscordInteractionOption[];
  components?: DiscordModalComponent[];
  resolved?: {
    messages?: Record<string, DiscordMessage>;
    users?: Record<string, DiscordUser>;
  };
}

export interface DiscordInteraction {
  id: string;
  application_id: string;
  token: string;
  type: number;
  guild_id?: string;
  channel_id?: string;
  channel?: DiscordChannel;
  member?: DiscordMember;
  user?: DiscordUser;
  app_permissions?: string;
  data?: DiscordInteractionData;
}

export interface DiscordButtonComponent {
  type: 2;
  style: 2;
  label: string;
  custom_id: string;
  disabled?: boolean;
}

export interface DiscordSelectOption {
  label: string;
  value: string;
  description?: string;
  default?: boolean;
}

export interface DiscordStringSelectComponent {
  type: 3;
  custom_id: string;
  placeholder?: string;
  min_values?: number;
  max_values?: number;
  options: DiscordSelectOption[];
}

export interface DiscordTextInputComponent {
  type: 4;
  custom_id: string;
  style: 1 | 2;
  label: string;
  value?: string;
  placeholder?: string;
  required?: boolean;
  min_length?: number;
  max_length?: number;
}

export interface DiscordActionRow {
  type: 1;
  components: (
    | DiscordButtonComponent
    | DiscordStringSelectComponent
    | DiscordTextInputComponent
  )[];
}

export interface DiscordWebhookPayload {
  content?: string | null;
  embeds?: DiscordEmbed[];
  components?: DiscordActionRow[];
  allowed_mentions?: { parse: string[] };
}

export const INTERACTION_TYPE = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,
  MODAL_SUBMIT: 5,
} as const;

export const CALLBACK_TYPE = {
  PONG: 1,
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
  DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE: 5,
  DEFERRED_UPDATE_MESSAGE: 6,
  UPDATE_MESSAGE: 7,
  MODAL: 9,
} as const;

export const MESSAGE_FLAG_EPHEMERAL = 64;
