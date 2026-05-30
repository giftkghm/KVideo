/**
 * URL validation utilities to prevent SSRF attacks.
 * Blocks requests to private/internal IP ranges and non-HTTP(S) schemes.
 */

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.google.internal.',
]);

/**
 * Returns true when the hostname resolves to a private, loopback,
 * link-local, or otherwise internal IP range that must never be
 * reached by a server-side proxy.
 */
function isPrivateOrReservedIP(hostname: string): boolean {
  // IPv4 patterns
  if (/^127\./.test(hostname)) return true;               // loopback
  if (/^10\./.test(hostname)) return true;                 // Class A private
  if (/^192\.168\./.test(hostname)) return true;           // Class C private
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(hostname)) return true; // Class B private
  if (/^169\.254\./.test(hostname)) return true;           // link-local / cloud metadata
  if (/^0\./.test(hostname)) return true;                  // "this" network
  if (hostname === '0.0.0.0') return true;

  // IPv6 patterns (including bracket notation)
  const bare = hostname.replace(/^\[|\]$/g, '');
  if (bare === '::1' || bare === '::') return true;        // loopback / unspecified
  if (/^f[cd]/i.test(bare)) return true;                   // unique-local fc00::/7
  if (/^fe[89ab]/i.test(bare)) return true;                // link-local fe80::/10

  return false;
}

/**
 * Validates a URL intended for server-side fetching.
 * Returns `null` when the URL is safe, or an error message when it must be blocked.
 */
export function validateExternalUrl(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return 'Invalid URL format';
  }

  // Only allow http(s)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `Blocked scheme: ${parsed.protocol}`;
  }

  const hostname = parsed.hostname.toLowerCase();

  if (BLOCKED_HOSTNAMES.has(hostname)) {
    return 'Blocked host';
  }

  if (isPrivateOrReservedIP(hostname)) {
    return 'Blocked private/internal address';
  }

  // Block bare IPs that look numeric (covers edge-cases like decimal-encoded IPs)
  // Allow normal domain names through
  if (/^\d+$/.test(hostname)) {
    return 'Blocked numeric IP';
  }

  return null;
}
