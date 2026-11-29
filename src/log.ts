/**
 * Shared host logging surface (host half).
 *
 * ONE logger type for the manager, the per-definition seat, the per-agent
 * applier and the OAuth module (all `ctx.logger`-compatible), plus the ONE
 * control-character sanitizer every host diagnostic goes through before it is
 * logged. Nothing here ever reaches the wire: the status projection carries
 * fixed enums/codes only ({@link ./shared/wire.js}), and an upstream/credential
 * text is classified, never forwarded.
 *
 * @module
 */

/** Host-side logger surface (`ctx.logger`-compatible; never on the wire). */
export interface HostLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

/** Longest diagnostic retained after sanitization (one log line, never the wire). */
const LOG_TEXT_MAX = 300

/**
 * Log-safe one-line text: control characters stripped, length capped. This is
 * the single sanitizer of the host half — it turns multi-line upstream prose and
 * any CR/LF/NUL-bearing value into one bounded line before a logger sees it.
 *
 * @param value - anything (usually an `Error` or a diagnostic string).
 * @param maxLength - optional cap override (defaults to 300 characters).
 * @returns a single line without control characters.
 */
export function sanitizeLogText(value: unknown, maxLength: number = LOG_TEXT_MAX): string {
  return String(value)
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '?')
    .slice(0, maxLength)
}

/**
 * Redact secret-shaped fragments from one host diagnostic before it reaches a
 * logger. Upstream errors can embed URLs with query tokens, `Bearer` headers and
 * key/value credentials; the status wire never carries this text, so this is
 * the ONE place host logs are allowed to keep it.
 *
 * @param text - raw diagnostic text.
 * @returns the text with URL query/fragment values and credential-shaped
 *   assignments replaced by `[redacted]`.
 */
export function redactDiagnostic(text: string): string {
  return text
    // URL userinfo (user:pass@host) never survives.
    .replace(/\b(https?:\/\/)[^\s/?#@]*@/gi, '$1[redacted]@')
    // Absolute URLs: keep origin/path, drop query and fragment wholesale.
    .replace(/\b(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, '$1?[redacted]')
    // Authorization: Bearer/Basic <credential>
    .replace(/\b(Authorization\s*[:=]\s*(?:Bearer|Basic|Token|Digest)\s+)[^\s,;]+/gi, '$1[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [redacted]')
    // key=value / key: value credential assignments, including quoted JSON keys
    // and quoted values that contain spaces.
    .replace(
      /["']?\b(token|access_token|refresh_token|id_token|api_key|apikey|secret|password|client_secret|cookie|set-cookie|x-api-key|proxy-authorization)\b["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^"'\s&,;]+)/gi,
      '$1=[redacted]',
    )
}

/**
 * Log-safe error text with the HTTP-status suffix transport errors expose
 * (`error.data.status` / `error.status`). Diagnostics only: the status wire
 * carries a fixed code instead. Credential-shaped fragments are redacted before
 * the one-line sanitizer; the result is still bounded and free of control chars.
 *
 * @param error - the failure to describe.
 * @returns the sanitized one-line description, suffixed with `(HTTP n)` when
 *   the failure carries a numeric HTTP status.
 */
export function safeErrorText(error: unknown): string {
  const status = (error as { data?: { status?: unknown }; status?: unknown } | null | undefined)
  const httpStatus = typeof status?.data?.status === 'number'
    ? status.data.status
    : typeof status?.status === 'number'
      ? status.status
      : undefined
  const suffix = httpStatus === undefined ? '' : ' (HTTP ' + httpStatus + ')'
  // Bound the input BEFORE redaction: a huge no-whitespace URL makes the
  // global URL regexes backtrack super-linearly (measured ~1.3 s at 180 KB).
  // 4x the retained length is ample for the visible line and keeps matching
  // bounded; the sanitizer still caps the final output.
  const raw = String(error)
  const bounded = raw.length > LOG_TEXT_MAX * 4 ? raw.slice(0, LOG_TEXT_MAX * 4) : raw
  return sanitizeLogText(redactDiagnostic(bounded)) + suffix
}
