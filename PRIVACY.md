# Privacy Policy - TL;DR Bot

*Last updated: December 2026*

## 1. Data Processed
- **Channel Messages (Transient Only):** When a member runs `/tldr` or the message context menu, the bot reads recent messages via Discord REST API to generate a summary using the server's configured LLM endpoint. **Raw chat messages are never stored in D1 or any permanent database.** Single-Pass runs finish inside a single step; long Map-Reduce runs encrypt transient chunks with AES-256-GCM and run-bound AAD solely for the duration of the Cloudflare Workflow execution (Free Tier Workflow state expires automatically after retention).
- **Temporary Summary Cache & UI Sessions:** Generated summaries are cached briefly in Cloudflare D1 (default 3 minutes) to avoid duplicate API requests. Pagination and `Regenerate` metadata expire after 15 minutes; model picker sessions expire after 5 minutes; role-hierarchy snapshots expire after 60 seconds.
- **Server Configuration:** Each server's selected LLM provider metadata, default language (`/language`), and write-only API key (encrypted per server with AES-256-GCM and guild-bound AAD using `VAULT_MASTER_KEY`).

## 2. Third-Party LLM Providers
When `/tldr` is invoked, preprocessed conversation transcripts are transmitted solely to the LLM endpoint configured by that server's administrators via `/config`. Each server controls which provider receives its transcripts and is subject to that provider's privacy terms.

## 3. Data Deletion & Control
- Server Owners or administrators with a role higher than the bot can permanently delete stored API credentials and cached summaries at any time using `/reset_config`.
