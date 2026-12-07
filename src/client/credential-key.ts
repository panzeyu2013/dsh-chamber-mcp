/** Client-side stable OAuth credential keys (same namespace/grammar as the host). */

const PREFIX = 'mcp-client/mcp-scope-'

/** Mint a stable per-row key (12 hex chars of CSPRNG, Math.random fallback). */
export function mintCredentialKey(): string {
  const bytes = new Uint8Array(6)
  const cryptoLike = (globalThis as { crypto?: { getRandomValues?: (array: Uint8Array) => void } }).crypto
  if (typeof cryptoLike?.getRandomValues === 'function') {
    cryptoLike.getRandomValues(bytes)
  } else {
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256)
  }
  return PREFIX + Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Derive the LEGACY key a row had before keys were persisted
 * (`sha256(serverName)` first 16 hex chars, exactly like the host). Returns
 * undefined when WebCrypto is unavailable; the caller then keeps the legacy
 * derive-by-name fallback (and documents the re-authorization cost).
 */
export async function deriveCredentialKeyFromName(serverName: string): Promise<string | undefined> {
  const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle
  if (subtle === undefined || typeof TextEncoder === 'undefined') return undefined
  try {
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(serverName))
    const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
    return PREFIX + hex.slice(0, 16)
  } catch {
    return undefined
  }
}