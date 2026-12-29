# Security Policy

## Core Security Guarantees

`tldr-bot` is designed as a serverless multi-server Discord bot where every server brings its own LLM API key:

- **Ed25519 request verification:** Every `POST /interactions` request is verified against the raw request body using native Web Crypto `Ed25519` before JSON parsing; requests over 1 MiB or with invalid signatures are rejected.
- **Write-only credentials:** API keys are submitted via private Discord Modals and are never shown again in commands, embeds, or logs.
- **Per-guild encryption:** Keys are encrypted at rest in Cloudflare D1 using AES-256-GCM (HKDF-SHA256 derived KEK from `VAULT_MASTER_KEY`) with unique 12-byte random nonces and `guild_id` bound as AAD.
- **Encrypted transient Map-Reduce state:** Single-Pass runs complete in one Workflow step with zero chat text persisted. Multi-chunk Map-Reduce runs encrypt chunks with AES-256-GCM and run-bound AAD before passing between Workflow steps.
- **Role hierarchy enforcement:** Only the Server Owner or members with a role strictly above the bot's top role can modify API keys, models, or language settings.
- **SSRF protection:** Custom endpoints must use `https://` and reject localhost, internal domains, private/loopback/link-local/CGNAT/reserved IPv4 & IPv6 literals, numeric IP obfuscations, and redirect-to-private-IP responses.
- **Zero chat log storage:** Discord channel messages are processed transiently and never stored in D1 tables.

## Reporting a Vulnerability

Please **do not** open a public GitHub Issue for security vulnerabilities, credential leaks, SSRF bypasses, or permission escalations.

Instead, report the issue privately using **GitHub Security Advisories** (Repository **Security** tab > **Report a vulnerability**) or contact the repository maintainer directly.

Include:
- Affected file or command
- Minimal reproduction steps or proof of concept
- Potential impact and any suggested fix

We will acknowledge reports promptly and coordinate a fix before public disclosure.
