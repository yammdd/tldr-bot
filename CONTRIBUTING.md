# Contributing Guide

This document defines how we plan work, branch, commit, open pull requests, and ship changes to `tldr-bot`. Keep changes small, focused, and easy to review.

---

## 1. Workflow Overview

1. **Align first:** Open or claim a GitHub Issue before writing code for anything larger than a small typo or bug fix. Agree on scope early so work is not duplicated.
2. **Sync `main`:** Always branch from an up-to-date `main`.
3. **Work on a short-lived branch:** Keep each branch focused on one logical change (one feature, one bug fix, or one refactor).
4. **Verify locally:** Run typecheck, unit tests, and the dry-run Worker bundle before pushing.
5. **Open a Pull Request:** Fill out the PR template, keep the diff focused, and wait for CI (Node 22 and 24) plus review approval.
6. **Squash and merge:** Use **Squash and merge** so `main` stays linear and easy to revert if needed, then delete the merged branch.

```bash
git checkout main
git pull origin main
git checkout -b feat/short-description
```

---

## 2. Branch Naming

Use lowercase `kebab-case` with a clear prefix:

| Prefix | Use for | Example |
| :--- | :--- | :--- |
| `feat/` | New user-facing or internal capability | `feat/thread-auto-detect` |
| `fix/` | Bug fixes | `fix/claude-stream-fallback` |
| `refactor/` | Internal cleanup without behavior change | `refactor/decouple-ui-lang` |
| `docs/` | Documentation and templates | `docs/contributing-guide` |
| `test/` | Test additions or fixture cleanup | `test/ssrf-ipv6-cases` |
| `chore/` | Dependencies, CI, or Wrangler config | `chore/bump-wrangler` |

Rules:
- Never commit directly to `main`.
- Rebase onto or merge `origin/main` before requesting final review if your branch has fallen behind.
- Delete branches after merge.

---

## 3. Commit Messages (Conventional Commits)

Follow [Conventional Commits](https://www.conventionalcommits.org/) in plain English:

```text
<type>(<optional-scope>): <imperative lowercase summary>
```

**Allowed types:** `feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `perf`

**Common scopes:** `llm`, `ux`, `ui`, `i18n`, `security`, `storage`, `discord`, `cloudflare`, `ci`

**Avoid:**
- Vague messages (`update`, `fix stuff`, `wip`, `final`)
- Mixing unrelated refactors and feature changes in one commit
- Non-English commit messages or trailing punctuation

---

## 4. Pull Request Rules

### Before Opening a PR
- Keep PRs small and focused.
- Re-read your entire `git diff` yourself first and remove debug prints, unused imports, or stray files.
- Ensure all automated checks pass locally:

```bash
npm run typecheck
npm test
npm run build:dry
```

- Verify `git status` never includes `.dev.vars`, `.env`, `.key`, `*.db*`, `node_modules/`, `.wrangler/`, or local scratch files.

### Code Review Expectations
- **Author:** Explain *why* the change exists, list manual Discord checks if UI or LLM behavior changed, and attach screenshots for Discord embed or button changes.
- **Reviewer:** Check correctness, security invariants (see [CODING_STANDARDS.md](CODING_STANDARDS.md)), test coverage, and simplicity.
- **Merge rule:** At least one approval and green GitHub Actions CI (`CI / test (22)` and `CI / test (24)`).

---

## 5. Local Development Setup

```bash
npm install
cp .dev.vars.example .dev.vars
# Generate VAULT_MASTER_KEY:
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
# Fill DISCORD_PUBLIC_KEY, DISCORD_BOT_TOKEN, DISCORD_APPLICATION_ID, VAULT_MASTER_KEY in .dev.vars
npm run db:migrate:local
npm run dev
```

For safe testing in a private Discord server, set `DEV_GUILD_ID` in `.dev.vars` and run `npm run register-commands` to sync commands instantly to that guild.

---

## 6. Repository Map

| Path | Responsibility |
| :--- | :--- |
| `src/index.ts` | Worker `fetch()` entrypoint (`/healthz`, Ed25519-verified `/interactions`), exports `SummarizeWorkflow` |
| `src/env.ts` | `Env` bindings, `SummarizeWorkflowParams`, clamped runtime `Settings` loader |
| `src/i18n.ts` | English UI string catalog (`t(key)`), LLM summary language specs |
| `src/storage/d1-store.ts` | Parameterized D1 store for preferences, cache, UI/summary sessions, role cache, cooldowns, job leases |
| `src/security/` | Ed25519 verification (`discord-verify.ts`), AES-256-GCM/HKDF vault (`vault.ts`), SSRF guard & `safeFetch` (`ssrf.ts`), role hierarchy (`permissions.ts`), secret redaction (`redactor.ts`) |
| `src/llm/` | Provider presets (`presets.ts`), pure `fetch` OpenAI-compatible client (`client.ts`), O(n) token budgeting (`token-budget.ts`), prompts (`prompts.ts`), JSON validator (`summarizer.ts`) |
| `src/discord/` | API v10 types (`types.ts`), command definitions (`commands.ts`), REST client (`rest.ts`), history fetcher (`fetcher.ts`), preprocessor (`preprocessor.ts`), UI builders (`ui-summary.ts`, `ui-config.ts`), interaction router (`handlers.ts`) |
| `src/workflows/summarize.ts` | Durable `SummarizeWorkflow` handling Single-Pass and encrypted Parallel Map-Reduce |
| `migrations/0001_init.sql` | Idempotent D1 SQLite schema (zero chat log tables) |
| `tools/register-commands.ts` | CLI script to register slash commands and context menu via Discord REST |
| `tests/` | Offline Vitest suite backed by Node built-in `node:sqlite` mock D1 |

Read [CODING_STANDARDS.md](CODING_STANDARDS.md) before writing code and [SECURITY.md](SECURITY.md) when handling credentials or endpoints.
