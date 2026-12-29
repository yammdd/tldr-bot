import fs from "node:fs";
import path from "node:path";
import { APPLICATION_COMMANDS } from "../src/discord/commands";

function loadDevVars(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = value;
    }
  }
}

function parseGuildFlag(argv: readonly string[]): string | undefined {
  const idx = argv.indexOf("--guild");
  if (idx >= 0 && argv[idx + 1]) {
    return argv[idx + 1];
  }
  return undefined;
}

async function main(): Promise<void> {
  loadDevVars(path.resolve(process.cwd(), ".dev.vars"));

  const botToken = (process.env.DISCORD_BOT_TOKEN ?? "").trim();
  const appId = (process.env.DISCORD_APPLICATION_ID ?? "").trim();
  const guildId = (
    parseGuildFlag(process.argv.slice(2)) ??
    process.env.DEV_GUILD_ID ??
    ""
  ).trim();

  if (!botToken || !appId) {
    console.error(
      "Missing DISCORD_BOT_TOKEN or DISCORD_APPLICATION_ID (set in environment or .dev.vars)."
    );
    process.exit(1);
  }

  const isGuildScoped = Boolean(guildId);
  const endpoint = isGuildScoped
    ? `https://discord.com/api/v10/applications/${appId}/guilds/${guildId}/commands`
    : `https://discord.com/api/v10/applications/${appId}/commands`;

  console.log(
    `Registering ${APPLICATION_COMMANDS.length} commands ${isGuildScoped ? `to guild ${guildId}` : "globally"}...`
  );

  const response = await fetch(endpoint, {
    method: "PUT",
    headers: {
      Authorization: `Bot ${botToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(APPLICATION_COMMANDS),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    console.error(`Failed (HTTP ${response.status}): ${errText}`);
    process.exit(1);
  }

  const registered = (await response.json()) as Array<{
    name: string;
    type: number;
  }>;
  console.log(
    `Success: registered ${registered.length} commands -> ${registered.map((c) => c.name).join(", ")}`
  );
}

main().catch((err: unknown) => {
  console.error("Command registration error:", err);
  process.exit(1);
});
