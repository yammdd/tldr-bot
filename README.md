<p align="center">
  <img src="assets/bot-avatar.png" alt="TL;DR Bot original mascot" width="144" height="144" />
</p>

<h1 align="center">TL;DR Bot</h1>

<p align="center">
  <strong>Distill 5 to 1,500 unread Discord messages into speaker-attributed summaries with verified jump links and visual context, powered by your server's own AI key.</strong>
</p>

<p align="center">
  <a href="https://discord.com/oauth2/authorize?client_id=1574466194864607242">
    <img src="https://img.shields.io/badge/Add_to_Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Add TL;DR Bot to Discord" />
  </a>
</p>

<p align="center">
  <a href="https://github.com/yammdd/tldr-bot/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/yammdd/tldr-bot/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" />
  </a>
  <img src="https://img.shields.io/badge/TypeScript-Strict-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript Strict" />
  <img src="https://img.shields.io/badge/Vision-Images_%2B_GIFs-2F7CF6?style=flat-square" alt="Vision Images and GIFs" />
  <img src="https://img.shields.io/badge/Security-Write--Only_AES--256--GCM-3D7A5A?style=flat-square" alt="Write-Only AES-256-GCM" />
  <img src="https://img.shields.io/badge/LLM-OpenAI--Compatible_BYOK-C86D44?style=flat-square" alt="OpenAI-Compatible BYOK" />
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> &bull;
  <a href="#highlights">Highlights</a> &bull;
  <a href="#commands">Commands</a> &bull;
  <a href="#how-it-works">How It Works</a> &bull;
  <a href="#self-hosting">Self-Hosting</a>
</p>

<p align="center">
  <img src="assets/preview-tldr.png" alt="Preview of /tldr summary embed in Discord" width="820" />
</p>

---

## Quick Start

1. **Invite the bot:** Click **[Add to Discord](https://discord.com/oauth2/authorize?client_id=1574466194864607242)** to install TL;DR Bot in your server.
2. **Place the bot role:** Open **Server Settings > Roles** and drag the Bot role below your Admin/Mod roles and above regular members (only the Server Owner or members with a higher role can change API configuration).
3. **Configure once:** Run `/config`, pick a provider (Google Gemini, DeepSeek, OpenAI, Anthropic Claude, OpenRouter, Groq, or Custom Endpoint), and enter your API key in the private Discord modal. A live smoke test verifies credentials before saving.
4. **Summarize any channel:** Run `/tldr` or right-click any message > **Apps > TL;DR from here**. Run `/language` anytime to select the output language for summaries.

---

## Highlights

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>Speaker-Attributed Pipeline</strong><br />
      Untangles reply chains (<code>-&gt;(Name #id)</code>), resolves <code>@mentions</code>, <code>#channels</code>, and colliding display names, coalesces rapid turns, and switches automatically between Single-Pass (up to 28K tokens) and Parallel Map-Reduce (up to 1,500 messages / 100K input tokens).
    </td>
    <td width="50%" valign="top">
      <strong>Write-Only BYOK Security</strong><br />
      Per-server API keys are submitted privately, verified with a live smoke test, and encrypted at rest using AES-256-GCM (HKDF-SHA256) with guild-bound AAD. Transient Map-Reduce chunks are encrypted with run-bound AAD, keys and custom endpoints are never shown publicly, and raw chat logs are never stored.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Multimodal Vision &amp; Rich Context</strong><br />
      Automatically inspects up to 10 recent static images alongside GIF descriptions and sticker names per summary, falling back seamlessly to text-only summarization when the configured model does not accept image input.
    </td>
    <td width="50%" valign="top">
      <strong>Quiet, Readable Output</strong><br />
      Adapts tone to the channel (crisp for work, natural for casual chat), verifies every <code>ref_id</code> before rendering clickable jump links, supports 6 output language modes (<code>en</code>, <code>vi</code>, <code>ja</code>, <code>ko</code>, <code>zh</code>, <code>auto</code>), neutralizes mass pings, and isolates personal <code>Mentions of you</code> highlights strictly to <code>private:True</code> views.
    </td>
  </tr>
</table>

---

## Commands

| Command / Action | Permission | Description |
| :--- | :--- | :--- |
| `/tldr [count] [since] [focus] [private] [images_only]` | Everyone | Summarize recent channel messages (or only shared images/OCR with `images_only:True`); set `private:True` for private view |
| Right-click message > **Apps > TL;DR from here** | Everyone | Summarize everything from the selected message up to the present |
| Right-click message > **Apps > Summarize images** | Everyone | Describe and extract OCR text from static images or GIFs on a single message |
| `/config` | Owner or Role > Bot | Pick a provider or custom endpoint, enter an API key privately, and run a live smoke test |
| `/model [model_id]` | Owner or Role > Bot | Fetch chat models from the active endpoint and switch models without re-entering the API key |
| `/language` | Owner or Role > Bot | Set the server summary output language (`en`, `vi`, `ja`, `ko`, `zh`, `auto`; default `en`) |
| `/status` | Everyone | View active provider, model, summary language, and context limits (never shows API key or endpoint URL) |
| `/reset_config` | Owner or Role > Bot | Delete the server's stored API key and LLM configuration |
| `/help` | Everyone | Quick setup and usage guide |

---

## How It Works

```mermaid
flowchart LR
  A["Discord Interaction (Ed25519 Verified)"] --> B["Command Router and Role Auth"]
  B --> C["Background Fetch (Up to 1,500 msgs + Vision)"]
  C --> D{"Token Budget"}
  D -->|"<= 28K tokens"| E["Single-Pass (Zero Chat Persisted)"]
  D -->|"> 28K, <= 100K"| F["AES-GCM Chunks + Parallel Map-Reduce"]
  E --> G["Post-Validate and Pagination"]
  F --> G
  G --> H["Webhook PATCH Embed + Jump Links"]
```

---

## Self-Hosting

Expand one of the guides below to run your own instance.

<details>
<summary><strong>Deployment Setup</strong></summary>

1. Install dependencies and authenticate the deployment CLI:

```bash
npm install
npx wrangler login
```

2. Provision the database, record its `database_id` in `wrangler.jsonc`, and apply the schema:

```bash
npx wrangler d1 create tldr-bot-db
npm run db:migrate:remote
```

3. Generate a 32+ character `VAULT_MASTER_KEY` and configure all 4 secrets (keep `VAULT_MASTER_KEY` fixed across deploys):

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
npx wrangler secret put DISCORD_PUBLIC_KEY
npx wrangler secret put DISCORD_BOT_TOKEN
npx wrangler secret put DISCORD_APPLICATION_ID
npx wrangler secret put VAULT_MASTER_KEY
```

4. Deploy the application:

```bash
npm run deploy
```

5. Register slash commands and context menu globally (or pass `--guild <id>` for instant dev server sync):

```bash
# With DISCORD_BOT_TOKEN and DISCORD_APPLICATION_ID set in .dev.vars or environment
npm run register-commands
```

6. In the [Discord Developer Portal](https://discord.com/developers/applications):
   - Under **General Information**, set **Interactions Endpoint URL** to `https://<your-deployed-url>/interactions` (signature verification responds automatically to `PING`).
   - Under **Bot**, enable **Public Bot** and **Message Content Intent**.
   - Under **OAuth2 > URL Generator**, select `bot` and `applications.commands` with permissions `View Channels` and `Read Message History`.

</details>

<details>
<summary><strong>Local Development &amp; Verification</strong></summary>

```bash
cp .dev.vars.example .dev.vars
# Fill DISCORD_PUBLIC_KEY, DISCORD_BOT_TOKEN, DISCORD_APPLICATION_ID, VAULT_MASTER_KEY

npm run db:migrate:local
npm run typecheck
npm test
npm run build:dry
npm run dev
```

Note on presence: HTTP-based Discord apps do not maintain a WebSocket Gateway session, so they display as offline in member lists while responding to commands, context menus, buttons, and modals 24/7.

</details>

---

## Contributing & Standards

Before opening a pull request, review:
- [CONTRIBUTING.md](CONTRIBUTING.md): branching, Conventional Commits, pull request workflow, and repository map
- [CODING_STANDARDS.md](CODING_STANDARDS.md): clean code, UI discipline, and security invariants
- [SECURITY.md](SECURITY.md): security model and vulnerability reporting

---

## Legal & Privacy

See [PRIVACY.md](PRIVACY.md) and [TERMS.md](TERMS.md).
