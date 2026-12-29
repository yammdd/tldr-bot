import { describe, expect, it } from "vitest";
import { preprocessMessages } from "../src/discord/preprocessor";
import type { DiscordMessage } from "../src/discord/types";

describe("preprocessMessages", () => {
  it("disambiguates colliding display names, resolves replies, coalesces bursts, and tracks mentions", () => {
    const alice1 = { id: "10", username: "alice_dev", global_name: "Alex" };
    const alice2 = { id: "11", username: "alex_ops", global_name: "Alex" };
    const bob = { id: "12", username: "bob", global_name: "Bob" };
    const bot = { id: "99", username: "spam", bot: true };

    const messages: DiscordMessage[] = [
      {
        id: "1001",
        type: 0,
        author: alice1,
        content: "Hey team",
        timestamp: "2026-01-01T10:00:00Z",
      },
      {
        id: "1002",
        type: 0,
        author: alice1,
        content: "ship v2 today?",
        timestamp: "2026-01-01T10:00:45Z",
      },
      {
        id: "1003",
        type: 0,
        author: bot,
        content: "ignored bot spam",
        timestamp: "2026-01-01T10:00:50Z",
      },
      {
        id: "1004",
        type: 7, // system join noise
        author: bob,
        content: "joined",
        timestamp: "2026-01-01T10:00:55Z",
      },
      {
        id: "1005",
        type: 19,
        author: alice2,
        content: "yes, check <#555> and <@12>",
        mentions: [bob],
        message_reference: { message_id: "1001" },
        referenced_message: {
          id: "1001",
          author: alice1,
          content: "Hey team",
        },
        timestamp: "2026-01-01T10:01:30Z",
      },
      {
        id: "1006",
        type: 0,
        author: bob,
        content: "ok <:party:123456>",
        attachments: [{ filename: "chart.png", content_type: "image/png" }],
        timestamp: "2026-01-01T10:45:00Z",
      },
    ];

    const conv = preprocessMessages(messages, {
      guildId: "777",
      channelId: "888",
      requesterId: "12",
      channelNameMap: { "555": "releases" },
      maxSingleMessageChars: 800,
    });

    expect(conv.rawMessageCount).toBe(6);
    expect(conv.keptMessageCount).toBe(4);
    expect(conv.turns.some((t) => t.isSessionBreak)).toBe(true);

    const turnTexts = conv.turns.map((t) => t.textLine).join("\n");
    expect(turnTexts).toContain("Alex (@alice_dev):");
    expect(turnTexts).toContain("Hey team | ship v2 today?");
    expect(turnTexts).toContain("Alex (@alex_ops)");
    expect(turnTexts).toContain("->(Alex (@alice_dev) #1:");
    expect(turnTexts).toContain("#releases");
    expect(turnTexts).toContain("@Bob");
    expect(turnTexts).toContain("[img: chart.png]");
    expect(turnTexts).not.toContain("ignored bot spam");

    expect(conv.requesterMentions.length).toBe(1);
    expect(conv.requesterMentions[0]?.messageId).toBe("1005");
    expect(conv.refToJumpUrl[1]).toBe(
      "https://discord.com/channels/777/888/1001"
    );
  });
});
