export interface PermissionCheckResult {
  readonly allowed: boolean;
  readonly reason:
    | "guild_only"
    | "guild_owner"
    | "bot_role_unknown"
    | "role_above_bot"
    | "role_too_low";
  readonly botTopRoleName: string;
}

export interface RoleCheckInput {
  memberId: string | null | undefined;
  memberRoleIds: readonly string[];
  guildOwnerId: string | null | undefined;
  botTopRolePos: number | null;
  botTopRoleName: string;
  rolePositions: Readonly<Record<string, number>>;
}

const PERM_VIEW_CHANNEL = 1n << 10n;
const PERM_READ_MESSAGE_HISTORY = 1n << 16n;

export function checkRoleAboveBot(
  input: RoleCheckInput
): PermissionCheckResult {
  const botTopRoleName = input.botTopRoleName || "@everyone";
  if (!input.guildOwnerId || !input.memberId) {
    return { allowed: false, reason: "guild_only", botTopRoleName };
  }

  if (input.memberId === input.guildOwnerId) {
    return { allowed: true, reason: "guild_owner", botTopRoleName };
  }

  if (input.botTopRolePos === null) {
    return { allowed: false, reason: "bot_role_unknown", botTopRoleName };
  }

  let memberTopPos = 0;
  for (const roleId of input.memberRoleIds) {
    const pos = input.rolePositions[roleId];
    if (pos !== undefined && pos > memberTopPos) {
      memberTopPos = pos;
    }
  }

  if (memberTopPos > input.botTopRolePos) {
    return { allowed: true, reason: "role_above_bot", botTopRoleName };
  }

  return { allowed: false, reason: "role_too_low", botTopRoleName };
}

export function hasChannelHistoryPermission(
  appPermissionsBitfield: string | undefined
): boolean {
  if (!appPermissionsBitfield) return true;
  try {
    const perms = BigInt(appPermissionsBitfield);
    return (
      (perms & PERM_VIEW_CHANNEL) === PERM_VIEW_CHANNEL &&
      (perms & PERM_READ_MESSAGE_HISTORY) === PERM_READ_MESSAGE_HISTORY
    );
  } catch {
    return false;
  }
}
