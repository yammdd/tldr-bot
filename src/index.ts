import { handleInteraction } from "./discord/handlers";
import type { DiscordInteraction } from "./discord/types";
import type { Env } from "./env";
import { verifyDiscordRequest } from "./security/discord-verify";

export { SummarizeWorkflow } from "./workflows/summarize";

const MAX_REQUEST_BODY_BYTES = 1_048_576; // 1 MiB

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/healthz") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method Not Allowed", { status: 405 });
      }
      return Response.json({ ok: true, service: "tldr-bot" });
    }

    if (url.pathname === "/interactions") {
      if (request.method !== "POST") {
        return new Response("Method Not Allowed", { status: 405 });
      }

      const contentLength = Number.parseInt(
        request.headers.get("content-length") ?? "0",
        10
      );
      if (
        Number.isFinite(contentLength) &&
        contentLength > MAX_REQUEST_BODY_BYTES
      ) {
        return new Response("Payload Too Large", { status: 413 });
      }

      const signature = request.headers.get("X-Signature-Ed25519");
      const timestamp = request.headers.get("X-Signature-Timestamp");
      const rawBody = await request.text();

      if (new TextEncoder().encode(rawBody).byteLength > MAX_REQUEST_BODY_BYTES) {
        return new Response("Payload Too Large", { status: 413 });
      }

      const isValid = await verifyDiscordRequest(
        env.DISCORD_PUBLIC_KEY,
        signature,
        timestamp,
        rawBody
      );
      if (!isValid) {
        return new Response("Invalid request signature", { status: 401 });
      }

      let interaction: DiscordInteraction;
      try {
        interaction = JSON.parse(rawBody) as DiscordInteraction;
      } catch {
        return new Response("Invalid JSON payload", { status: 400 });
      }

      return handleInteraction(interaction, env, ctx);
    }

    return new Response("Not Found", { status: 404 });
  },
};
