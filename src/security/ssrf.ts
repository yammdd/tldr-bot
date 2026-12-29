export class EndpointSecurityError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "EndpointSecurityError";
    this.code = code;
  }
}

function parseIpv4(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const val = Number.parseInt(part, 10);
    if (val < 0 || val > 255) return null;
    nums.push(val);
  }
  return nums;
}

function isBlockedIpv4(octets: number[]): boolean {
  const a = octets[0] ?? 0;
  const b = octets[1] ?? 0;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a >= 224) return true; // multicast & reserved (224.0.0.0+)
  return false;
}

function isBlockedIpv6(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host.includes(":")) return false;

  const zoneIdx = host.indexOf("%");
  const clean = zoneIdx >= 0 ? host.slice(0, zoneIdx) : host;

  if (clean === "::" || clean === "::1") return true;
  if (clean === "0:0:0:0:0:0:0:0" || clean === "0:0:0:0:0:0:0:1") return true;

  // IPv4-mapped IPv6 (dotted or hex form, e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  const mappedDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(clean);
  if (mappedDotted?.[1]) {
    const octets = parseIpv4(mappedDotted[1]);
    return octets ? isBlockedIpv4(octets) : true;
  }
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(clean);
  if (mappedHex?.[1] && mappedHex[2]) {
    const hi = Number.parseInt(mappedHex[1], 16);
    const lo = Number.parseInt(mappedHex[2], 16);
    return isBlockedIpv4([
      (hi >> 8) & 0xff,
      hi & 0xff,
      (lo >> 8) & 0xff,
      lo & 0xff,
    ]);
  }

  // Expand first hextet to inspect standard reserved prefixes
  const firstSegment = clean.split(":")[0] ?? "";
  if (firstSegment === "") {
    // Starts with "::" other than ::, ::1, ::ffff:* - still check tail
    return false;
  }
  const first = Number.parseInt(firstSegment, 16);
  if (!Number.isFinite(first)) return true;

  // fc00::/7 (unique local)
  if ((first & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (link-local)
  if ((first & 0xffc0) === 0xfe80) return true;
  // ff00::/8 (multicast)
  if ((first & 0xff00) === 0xff00) return true;
  // 2002::/16 (6to4 embedding IPv4) or 64:ff9b::/96 (NAT64)
  if (first === 0x2002 || first === 0x0064) return true;
  return false;
}

export function normalizeBaseUrl(rawUrl: string): string {
  const cleaned = (rawUrl ?? "").trim();
  const parsed = new URL(cleaned);
  let pathname = parsed.pathname || "";
  for (const suffix of ["/chat/completions/", "/chat/completions"]) {
    if (pathname.toLowerCase().endsWith(suffix)) {
      pathname = pathname.slice(0, -suffix.length);
      break;
    }
  }
  pathname = pathname.replace(/\/+$/, "");
  return `${parsed.protocol.toLowerCase()}//${parsed.host}${pathname}`;
}

export interface ValidateUrlOptions {
  allowLocal?: boolean;
}

export function validateEndpointUrl(
  rawUrl: string,
  options: ValidateUrlOptions = {}
): string {
  const allowLocal = options.allowLocal ?? false;
  const cleaned = (rawUrl ?? "").trim();
  if (!cleaned) {
    throw new EndpointSecurityError("err_ssrf_invalid", "Empty endpoint URL.");
  }

  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new EndpointSecurityError(
      "err_ssrf_invalid",
      "Invalid endpoint URL format."
    );
  }

  const scheme = parsed.protocol.toLowerCase();
  if (!allowLocal && scheme !== "https:") {
    throw new EndpointSecurityError(
      "err_ssrf_scheme",
      "Only https:// endpoints are allowed."
    );
  }
  if (allowLocal && scheme !== "https:" && scheme !== "http:") {
    throw new EndpointSecurityError(
      "err_ssrf_scheme",
      "Endpoint must use https:// or http://."
    );
  }

  if (parsed.username || parsed.password) {
    throw new EndpointSecurityError(
      "err_ssrf_invalid",
      "Embedded credentials in URL are forbidden."
    );
  }
  if (parsed.search || parsed.hash) {
    throw new EndpointSecurityError(
      "err_ssrf_invalid",
      "Query parameters or fragments are not allowed in base URL."
    );
  }

  const hostname = (parsed.hostname || "").trim().toLowerCase();
  if (!hostname) {
    throw new EndpointSecurityError(
      "err_ssrf_invalid",
      "Endpoint hostname is missing."
    );
  }

  if (!allowLocal) {
    if (
      hostname === "localhost" ||
      hostname === "localhost.localdomain" ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".local") ||
      hostname.endsWith(".internal")
    ) {
      throw new EndpointSecurityError(
        "err_ssrf_private",
        "Localhost or internal endpoints are blocked."
      );
    }

    const ipv4 = parseIpv4(hostname);
    if (ipv4 && isBlockedIpv4(ipv4)) {
      throw new EndpointSecurityError(
        "err_ssrf_private",
        "Private or loopback IP blocked."
      );
    }

    if (hostname.includes(":") && isBlockedIpv6(hostname)) {
      throw new EndpointSecurityError(
        "err_ssrf_private",
        "Private or reserved IPv6 address blocked."
      );
    }

    // Block decimal / hex obfuscated IPv4 literals (e.g. http://2130706433 or 0x7f000001)
    if (/^\d+$/.test(hostname) || /^0x[0-9a-f]+$/i.test(hostname)) {
      throw new EndpointSecurityError(
        "err_ssrf_private",
        "Numeric IP literals are blocked."
      );
    }
  }

  return normalizeBaseUrl(cleaned);
}

export interface SafeFetchOptions {
  allowLocal?: boolean;
  maxRedirects?: number;
}

export async function safeFetch(
  targetUrl: string,
  init: RequestInit,
  options: SafeFetchOptions = {}
): Promise<Response> {
  const allowLocal = options.allowLocal ?? false;
  const maxRedirects = options.maxRedirects ?? 2;
  let currentUrl = targetUrl;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const response = await fetch(currentUrl, {
      ...init,
      redirect: "manual",
    });
    const isRedirect =
      response.status === 301 ||
      response.status === 302 ||
      response.status === 303 ||
      response.status === 307 ||
      response.status === 308;

    if (!isRedirect) return response;

    const location = response.headers.get("location");
    if (!location) return response;
    if (hop === maxRedirects) {
      throw new EndpointSecurityError(
        "err_ssrf_invalid",
        "Too many redirects from endpoint."
      );
    }

    const nextUrl = new URL(location, currentUrl);
    // Validate redirect destination (strip search/hash check only on base check via origin+path)
    validateEndpointUrl(`${nextUrl.protocol}//${nextUrl.host}${nextUrl.pathname}`, {
      allowLocal,
    });
    currentUrl = nextUrl.toString();
  }

  throw new EndpointSecurityError(
    "err_ssrf_invalid",
    "Redirect limit exceeded."
  );
}
