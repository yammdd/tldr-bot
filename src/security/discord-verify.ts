const HEX_RE = /^[0-9a-fA-F]+$/;
const DIGITS_RE = /^\d+$/;

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = Number.parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

export async function verifyDiscordRequest(
  publicKeyHex: string,
  signatureHex: string | null,
  timestamp: string | null,
  rawBody: string
): Promise<boolean> {
  if (!publicKeyHex || !signatureHex || !timestamp) return false;
  if (publicKeyHex.length !== 64 || !HEX_RE.test(publicKeyHex)) return false;
  if (signatureHex.length !== 128 || !HEX_RE.test(signatureHex)) return false;
  if (!DIGITS_RE.test(timestamp)) return false;

  try {
    const publicKey = await crypto.subtle.importKey(
      "raw",
      hexToBytes(publicKeyHex),
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    const payload = new TextEncoder().encode(timestamp + rawBody);
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      publicKey,
      hexToBytes(signatureHex),
      payload
    );
  } catch {
    return false;
  }
}
