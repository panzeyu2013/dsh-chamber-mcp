/**
 * Read-only projection of the official MCP manager plane onto the frozen fleet
 * wire view (host half).
 *
 * The official plane is read STRUCTURALLY (`ctx.get('mcpManager')`): this
 * plugin deliberately has no devDependency on `@deepseek-ai/dsh-mcp-manager`,
 * so a composition without the plane — or with a broken one — degrades to a
 * fixed `{available:false}` view instead of failing a settings/status publish.
 * The reader is total: it never throws into the caller.
 *
 * Nothing upstream-shaped crosses this boundary. Each row is rebuilt from a
 * whitelist of fixed fields, so `lastError`, cleanup diagnostics, message text,
 * attempt ids, authorization URLs, raw tool names, `serverInfo` and every
 * transport/config field stay host-side by construction. Every phase/code comes
 * from the frozen union in {@link ./shared/wire.js}; an unknown future variant
 * degrades to a fixed `failed{load}` row.
 *
 * Pure: no I/O, no `node:*` import, no service side effect — the whole view is
 * a function of the manager's `list()` projection and the frozen vocabulary.
 *
 * @module
 */

import type {
  HostFleetView,
  HostPlaneReason,
  HostServerView,
  RuntimeAuthorizationPhase,
  RuntimeErrorCode,
} from './shared/wire.js'
import { SERVER_NAME_PATTERN } from './shared/defaults.js'
import { classifyStatusError, wireAuthorizationReason } from './status.js'

/**
 * Cap of the fleet wire view in rows. `total` still reports the TRUE number of
 * accepted (unique, structurally valid) servers, so the browser can render
 * "showing 200 of N" without receiving more rows than this.
 */
export const HOST_FLEET_MAX = 200

/** The service key the official manager plane registers under. */
const MANAGED_PLANE_SERVICE = 'mcpManager'

/** The structural shape the fleet reader needs: one read-only `list()`. */
interface ManagedPlaneLike {
  list?(): unknown
}

/** The seven token-free authorization phases of the wire contract. */
const AUTHORIZATION_PHASES: ReadonlySet<string> = new Set([
  'starting',
  'waiting-browser',
  'exchanging',
  'committing',
  'authorized',
  'cancelled',
  'failed',
])

/**
 * The minimal service locator this module reads through: exactly the
 * `get(service)` surface of a Cordis context. Declared structurally so a plain
 * object (unit tests, a projection harness) satisfies it without a boot.
 */
export interface HostFleetContext {
  get(service: string): unknown
}

/** A plain JSON object (arrays and null excluded). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** A finite number, or undefined (the wire never carries NaN/Infinity). */
function wireNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * The fixed authorization phase of one attempt view, or undefined for anything
 * else. Only the seven frozen phases map; the attempt id, URL and `lastError`
 * are never copied.
 *
 * The declared manager view carries `authorization` at the entry level; an
 * already-folded projection (the attempt nested in `status`) is accepted too.
 */
function authorizationPhaseOf(record: Record<string, unknown>): RuntimeAuthorizationPhase | undefined {
  const attempt = record.authorization
  if (!isRecord(attempt)) return undefined
  const phase = attempt.phase
  return typeof phase === 'string' && AUTHORIZATION_PHASES.has(phase)
    ? (phase as RuntimeAuthorizationPhase)
    : undefined
}

/**
 * Fixed failure identity of one `failed` status. Manager-owned `load`/
 * `cleanup` and the three supervisor stop reasons map explicitly; anything
 * unknown degrades to `load` — never to a healthy phase.
 */
function failedCodeOf(reason: unknown): RuntimeErrorCode {
  switch (reason) {
    case 'load':
      return 'load'
    case 'cleanup':
      return 'cleanup'
    case 'gave-up':
      return 'gave-up'
    case 'reconnect-disabled':
      return 'reconnect-disabled'
    case 'unclosed-generation':
      return 'generation-stuck'
    default:
      return 'load'
  }
}

/** Phase-independent row fields (every phase lists these first). */
type HostRowBase = Pick<HostServerView, 'name' | 'configured' | 'authorizationPhase'>

/**
 * Project ONE accepted entry onto the frozen row view.
 *
 * @param entry - the structurally-read manager entry (`{name, configured?, status?, authorization?}`).
 * @param name - the already-validated server name.
 * @returns the whitelisted row; no other entry/status field is ever copied.
 */
function projectEntry(entry: Record<string, unknown>, name: string): HostServerView {
  // `configured` defaults to true: a plane entry exists because it is managed.
  const configured = typeof entry.configured === 'boolean' ? entry.configured : true
  const status = entry.status
  const authorizationPhase = authorizationPhaseOf(entry)
    ?? (isRecord(status) ? authorizationPhaseOf(status) : undefined)
  const base: HostRowBase = {
    name,
    configured,
    ...(authorizationPhase === undefined ? {} : { authorizationPhase }),
  }
  if (!isRecord(status)) {
    // Missing/non-object status: the entry cannot be trusted to be healthy.
    return { ...base, phase: 'failed', error: { code: 'load' } }
  }
  switch (status.state) {
    case 'closed':
      // A confirmed close is a deliberate stop. The close result (and any
      // cleanup diagnostic it may carry) never crosses the wire.
      return { ...base, phase: 'stopped' }
    case 'waiting-credentials':
      return { ...base, phase: 'waiting-credentials' }
    case 'waiting-authorization': {
      // The five fixed reasons are whitelisted (one canonical register); an
      // unknown/future reason is omitted rather than cast onto the union.
      const authReason = wireAuthorizationReason(status.reason)
      return {
        ...base,
        phase: 'waiting-authorization',
        ...(authReason === undefined ? {} : { authReason }),
      }
    }
    case 'connecting': {
      const attempts = wireNumber(status.attempt)
      return { ...base, phase: 'connecting', ...(attempts === undefined ? {} : { attempts }) }
    }
    case 'connected': {
      const toolCount = wireNumber(status.toolCount)
      const connectedAt = wireNumber(status.connectedAt)
      return {
        ...base,
        phase: 'connected',
        ...(toolCount === undefined ? {} : { toolCount }),
        ...(connectedAt === undefined ? {} : { connectedAt }),
      }
    }
    case 'reconnecting': {
      const attempts = wireNumber(status.attempt)
      const maxAttempts = wireNumber(status.maxAttempts)
      // The upstream status names this field `nextRetryAtMs`; the wire field is
      // `nextRetryAt`. Both spellings are accepted so an already-flattened
      // projection still maps.
      const nextRetryAt = wireNumber(status.nextRetryAtMs ?? status.nextRetryAt)
      const lastError = status.lastError
      return {
        ...base,
        phase: 'reconnecting',
        ...(attempts === undefined ? {} : { attempts }),
        ...(maxAttempts === undefined ? {} : { maxAttempts }),
        ...(nextRetryAt === undefined ? {} : { nextRetryAt }),
        // The failure text is classified into a fixed code; it is never copied.
        ...(typeof lastError === 'string' ? { error: { code: classifyStatusError(lastError) } } : {}),
      }
    }
    case 'failed':
      return { ...base, phase: 'failed', error: { code: failedCodeOf(status.reason) } }
    case 'disabled':
      return { ...base, phase: 'disabled' }
    default:
      // Unknown future status variant: degrade to the fixed load code.
      return { ...base, phase: 'failed', error: { code: 'load' } }
  }
}

/**
 * Read the official manager plane as a pure fleet view.
 *
 * Structural read only: the service is looked up by name and every row is
 * rebuilt from whitelisted fields. An unreachable/absent service, or one
 * without a `list` function, is `{available:false, reason:'absent'}`; a
 * throwing `list()` or a non-array projection is
 * `{available:false, reason:'error'}`. The function never throws.
 *
 * Row rules: an entry must be a plain object with a `name` string matching
 * {@link SERVER_NAME_PATTERN} (malformed entries are skipped). Duplicate names
 * are FIRST-WINS — the first accepted entry keeps the name and later ones are
 * dropped (the opposite of the settings document's last-row-wins rule, because
 * the plane's list is an ordered snapshot, not an editable document).
 *
 * `total` counts the accepted (valid + unique) servers before the cap, so
 * `truncated` is exactly `total > HOST_FLEET_MAX`; `servers` holds at most
 * {@link HOST_FLEET_MAX} rows in plane order.
 *
 * @param ctx - any service locator with a `get(service)` read (a Cordis context
 *   or a plain test object).
 * @param now - snapshot timestamp override (defaults to `Date.now()`).
 * @returns the frozen fleet view.
 */
export function readHostFleet(ctx: HostFleetContext, now?: number): HostFleetView {
  const at = now ?? Date.now()
  const unavailable = (reason: HostPlaneReason): HostFleetView => ({
    v: 1,
    at,
    available: false,
    reason,
    servers: [],
    truncated: false,
    total: 0,
  })

  let manager: unknown
  try {
    manager = ctx.get(MANAGED_PLANE_SERVICE)
  } catch {
    // No readable service locator: the plane is absent, not broken.
    return unavailable('absent')
  }
  if (manager === null || typeof manager !== 'object') return unavailable('absent')

  let list: unknown
  try {
    list = (manager as ManagedPlaneLike).list
  } catch {
    return unavailable('absent')
  }
  if (typeof list !== 'function') return unavailable('absent')

  let entries: unknown
  try {
    // The manager's `list` is a method: keep it bound to the service object.
    entries = (list as () => unknown).call(manager)
  } catch {
    return unavailable('error')
  }
  if (!Array.isArray(entries)) return unavailable('error')

  const servers: HostServerView[] = []
  const seen = new Set<string>()
  let total = 0
  for (const entry of entries as unknown[]) {
    if (!isRecord(entry)) continue
    const name = entry.name
    if (typeof name !== 'string' || !SERVER_NAME_PATTERN.test(name)) continue
    // First-wins dedupe: a repeated name never produces a second row and is
    // never counted, so `total` stays the number of distinct valid servers.
    if (seen.has(name)) continue
    seen.add(name)
    total += 1
    if (servers.length >= HOST_FLEET_MAX) continue
    servers.push(projectEntry(entry, name))
  }
  return {
    v: 1,
    at,
    available: true,
    servers,
    truncated: total > HOST_FLEET_MAX,
    total,
  }
}
