# Coding Standards & Clean Code Rules

These standards keep `tldr-bot` fast, predictable, secure, and easy for multiple contributors to maintain without accumulating bloat.

---

## 1. Core Principles

- **Zero runtime dependencies:** Do not add packages to `dependencies` in `package.json`. Use standard Web APIs (`fetch`, `crypto.subtle`, `URL`, `TextEncoder`) and Cloudflare Workers built-ins.
- **Strict module boundaries:** Keep business logic decoupled so every module stays unit-testable offline.
  - `security/` must not import `discord/` or `llm/`.
  - `llm/` must not import `discord/`.
  - `storage/` only owns parameterized D1 queries for non-secret records and bounded ephemeral state.
  - `discord/handlers.ts` orchestrates validation, permission checks, and dispatch; heavy logic lives in `preprocessor.ts`, `summarizer.ts`, `ui-summary.ts`, or `workflows/summarize.ts`.
- **Delete dead code:** Do not leave commented-out blocks, unused imports, unused parameters, or backward-compatibility shims for internal functions.

---

## 2. TypeScript & Workers Rules

- Enable and satisfy `strict: true` and `noUncheckedIndexedAccess: true` in `tsconfig.json`.
- Always represent Discord snowflake IDs as `string` (never JS `number`). Use `BigInt` when comparing snowflakes or permission bitfields.
- Never use PBKDF2 in Workers (hard 100k cap and Free Tier 10ms CPU limit). Use **HKDF-SHA256** + **AES-256-GCM**.
- Never defer (`type: 5`) before opening a Discord Modal (`type: 9`). Rely on `guild_role_cache` (60s TTL) so modal triggers respond quickly.
- Always pass `allowed_mentions: { parse: [] }` on public bot messages and neutralize `@everyone` / `@here` in model output.
- Respect Discord limits: embed titles (256 chars), field values (1024 chars), embed totals (under 6000 chars), modal titles (45 chars), and select options (25 per menu). Never truncate inside a markdown `[label](url)` link.

---

## 3. Visibility Defaults & Permission Checks

- Public by default: `/tldr`, `TL;DR from here`, `/help`, `/status`, `/language` (with optional `private:True` on `/tldr`).
- Always ephemeral (`flags: 64`): `/config`, `/model`, `/reset_config`, permission errors, validation errors, and any response referencing credentials or custom endpoint details.
- Every admin command, component, and modal submit handler must re-check `requireRoleAboveBot(...)` at execution time.

---

## 4. Security & Privacy Invariants (Non-Negotiable)

Any PR that weakens these invariants will be rejected:

1. **Ed25519 verification:** Verify every `POST /interactions` request signature against the raw body before parsing JSON.
2. **Write-only API keys:** Never add a command, button, log line, or error message that displays or exports a stored API key.
3. **No endpoint leaks in public views:** `/status` must never display the custom endpoint URL or host.
4. **Mandatory live smoke test before saving:** `/config` and `/model` must verify credentials against the target endpoint before overwriting saved state. Failed checks must preserve the existing working config.
5. **SSRF protection on every endpoint:** All user-supplied base URLs must pass through `src/security/ssrf.ts` (`validateEndpointUrl` and `safeFetch` with manual redirect validation).
6. **Per-guild cryptographic isolation:** Encrypted keys in D1 use AES-256-GCM with a unique 12-byte nonce and `guild_id` bound as AAD.
7. **Zero plaintext chat persistence:** Single-Pass runs finish inside one Workflow step without returning transcript text. Map-Reduce runs encrypt transient chunks with run-bound AAD.
8. **Secret redaction:** Pass any upstream error detail through `src/security/redactor.ts` before displaying or logging it.
9. **No secrets in git:** Never commit `.dev.vars`, `.env`, `.key`, `*.db*`, real API keys, or real Discord tokens.

---

## 5. UI, Language, and Copy Discipline

- **100% English repo and bot UI:** All code, comments, commit messages, documentation, tests, slash command descriptions, embed headers, buttons, and error strings live in plain English.
- **Strict separation of UI and `/language`:**
  - All bot UI strings come from `UI_STRINGS` via `t(key, params)` in `src/i18n.ts`.
  - `/language` sets the **LLM summary output language only** (passed into `src/llm/prompts.ts`).
- **Minimalist copy hygiene (enforced in tests):**
  - No exclamation marks (`!`) in `UI_STRINGS`.
  - No em-dashes (`\u2014`) or en-dashes (`\u2013`) in UI copy or docs.
  - No decorative emojis in bot UI labels, buttons, or headings.
  - No references to unrelated third-party AI products in copy or docs.

---

## 6. Testing & Migrations

- All tests under `tests/` must run **100% offline** with mocked `fetch` and `tests/helpers/mock-d1.ts`.
- Keep D1 migrations under `migrations/` numbered sequentially and idempotent (`CREATE TABLE IF NOT EXISTS`).
