const SECRET_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._\-+/=]{12,}/gi,
  /\bsk-(?:proj-|ant-|or-v1-|live-|test-)?[A-Za-z0-9_\-]{16,}\b/g,
  /\bAIza[0-9A-Za-z_\-]{20,}\b/g,
  /\bAQ\.[0-9A-Za-z_\-.]{20,}\b/g,
  /\bgsk_[A-Za-z0-9]{20,}\b/g,
  /\bxai-[A-Za-z0-9]{16,}\b/g,
];

const API_KEY_KV_RE =
  /(api[_-]?key["']?\s*[:=]\s*["']?)([^"'\s&,}]{8,})/gi;

export function redactSecrets(
  text: string,
  extraSecrets: readonly string[] = []
): string {
  if (!text) return text;
  let sanitized = text;

  for (const secret of extraSecrets) {
    if (!secret || secret.length < 6) continue;
    sanitized = sanitized.split(secret).join("[REDACTED]");
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) {
      sanitized = sanitized.split(encoded).join("[REDACTED]");
    }
  }

  for (const pattern of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, "[REDACTED]");
  }
  sanitized = sanitized.replace(API_KEY_KV_RE, "$1[REDACTED]");
  return sanitized;
}
