/**
 * Browser-side runtime-status store of the mcp-scope settings section.
 *
 * Wire v2 (dsh 0.2.6 line): the store speaks the frozen contract declared in
 * src/shared/wire.ts — the host publishes fixed phases, fixed failure codes and
 * token-free authorization attempt views; the browser never parses upstream
 * diagnostic text and never receives credential material.
 *
 * Public store API consumed by the section/views:
 *
 * - getSnapshot(): RuntimeSnapshot and subscribe(listener) — the hook seat.
 *   RuntimeSnapshot = { phase: 'loading'|'ready'|'unavailable'|'error', at?,
 *   servers: Record<string, ServerRuntimeView>, error? }; error is the
 *   host-fixed fallback message of the last FAILED refresh (the document UI
 *   keeps working regardless).
 * - refresh({ silent?, server? }) — full pass (failure folds into the snapshot)
 *   or one server's view merged into the current map (failure rejects; the
 *   detail owns the error).
 * - resetBases() — forget every remembered base and re-arm discovery (call on
 *   connection/reset).
 * - act(name, 'connect'|'disconnect'|'restart'), test(name) — POST the action
 *   route; the returned value is the host's post-action projection / probe
 *   result. A refusal rejects with RuntimeCallError carrying the fixed wire
 *   code; the store refreshes in finally either way.
 * - authorize(name) -> RuntimeAuthorizeResult (the attempt view the click
 *   handler needs; a composition that cannot authorize answers the fixed
 *   oauth-unavailable refusal, which surfaces as a typed RuntimeCallError)
 *   — cancelAuthorization(name, attemptId) and signOut(name) -> the post-action
 *   RuntimeActionResult.
 * - tools(name) -> wire ToolListView: mode 'definitions' (eager, entries
 *   available) or 'catalog' (on-demand; tools is empty, total is the offered
 *   catalog size).
 * - onCredentialRecordUpdated(key) — silent refresh when a credential record in
 *   this plugin's mcp-client/ namespace changed (OAuth grant commit). The caller
 *   (index.ts fiber effect) owns the credentials/record-updated subscription;
 *   the store owns NO timer, DOM listener or fiber child.
 *
 * Deliberately dependency-free (global fetch, no client package import — the
 * built bundle may require react only): the host routes are plain JSON on the
 * Connection carrier, so the chamber gateway proxy, Host/Origin fence and
 * browser authentication apply unchanged. The store never throws into a render
 * path: a missing route/host degrades the section to "runtime status
 * unavailable" while the document UI keeps working.
 *
 * @module
 */

import {
  MCP_CLIENT_KEY_PREFIX,
  MCP_SCOPE_ACTION_PATH,
  MCP_SCOPE_STATUS_PATH,
  MCP_SCOPE_TOOLS_PATH,
  type HostFleetView,
  type HostServerView,
  type RuntimeActionRequest,
  type RuntimeActionResult,
  type RuntimeAuthorizeResult,
  type RuntimeProbeOptions,
  type RuntimeStatusView,
  type RuntimeTestResult,
  type ServerRuntimeView,
  type ToolListView,
} from '../shared/wire.js'

export {
  MCP_CLIENT_KEY_PREFIX,
  MCP_SCOPE_ACTION_PATH,
  MCP_SCOPE_STATUS_PATH,
  MCP_SCOPE_TOOLS_PATH,
}
export type {
  RuntimeActionErrorCode,
  RuntimeActionKind,
  RuntimeActionRequest,
  RuntimeActionResult,
  RuntimeAuthorizationPhase,
  RuntimeAuthorizationReason,
  RuntimeAuthorizationView,
  RuntimeAuthorizeResult,
  RuntimeErrorCode,
  HostFleetView,
  HostServerView,
  RuntimeErrorView,
  RuntimePhase,
  RuntimeProbeOptions,
  RuntimeStatusView,
  RuntimeTestResult,
  RuntimeToolEntry,
  ServerRuntimeView,
  ToolListMode,
  ToolListView,
} from '../shared/wire.js'

/** Host route paths (aliases of the frozen wire constants; tests import these). */
export const RUNTIME_STATUS_PATH = MCP_SCOPE_STATUS_PATH
export const RUNTIME_ACTION_PATH = MCP_SCOPE_ACTION_PATH
export const RUNTIME_TOOLS_PATH = MCP_SCOPE_TOOLS_PATH

/** Store snapshot consumed by the section through the hooks seat. */
export interface RuntimeSnapshot {
  phase: 'loading' | 'ready' | 'unavailable' | 'error'
  at?: number
  servers: Readonly<Record<string, ServerRuntimeView>>
  /** Official-plane ledger (full views only; absent on single-server refreshes). */
  host?: HostFleetView
  /** Host-fixed fallback message of the last failed refresh (never upstream text). */
  error?: string
}

/** Options for one refresh pass. */
export interface RuntimeRefreshOptions {
  /** Quiet poll: never flips the snapshot to loading. */
  silent?: boolean
  /**
   * Refresh only this server's view: the host projects that one entry and the
   * store MERGES it into the current map, leaving every other server entry
   * untouched. A failure rejects with its RuntimeCallError and leaves the global
   * snapshot exactly as it was (the detail renders its own error).
   */
  server?: string
  /** Background long-poll wait in seconds (1..25); ignored by per-server passes. */
  wait?: number
}

/** Observable runtime store + the actions the views call (see module docs). */
export interface RuntimeStore {
  getSnapshot(): RuntimeSnapshot
  subscribe(listener: () => void): () => void
  refresh(options?: RuntimeRefreshOptions): Promise<void>
  /** Forget every remembered/dead base and re-arm discovery (connection/reset). */
  resetBases(): void
  /** POST connect/disconnect/restart; resolves to the post-action projection. */
  act(name: string, action: 'connect' | 'disconnect' | 'restart'): Promise<RuntimeActionResult>
  /** POST the read-only probe; resolves to the fixed probe result. */
  test(name: string, probe?: RuntimeProbeOptions): Promise<RuntimeTestResult>
  /** Start one browser authorization attempt and return its token-free view. */
  authorize(name: string): Promise<RuntimeAuthorizeResult>
  /** Cancel one attempt by its opaque id (stale ids are ignored host-side). */
  cancelAuthorization(name: string, attemptId: string): Promise<RuntimeActionResult>
  /** Delete this server's stored grant (the host owns cleanup ordering). */
  signOut(name: string): Promise<RuntimeActionResult>
  /** Tool list of the live generation (on-demand servers carry a catalog marker). */
  tools(name: string): Promise<ToolListView>
  /**
   * Silent refresh after a credential RECORD changed. Only keys in this plugin's
   * mcp-client/ namespace are considered; anything else is an inert no-op. The
   * browser cannot derive the host's hashed per-server key, so a full silent
   * pass (one cheap GET) is the documented refresh. Never throws.
   */
  onCredentialRecordUpdated(key: string): void
}

/** Failure of one runtime call; carries the host's stable code when present. */
export class RuntimeCallError extends Error {
  readonly code: string
  /** HTTP status when the failure came from a response (undefined = transport). */
  readonly status?: number
  /**
   * True when the origin answered 404 WITHOUT this plugin's wire envelope —
   * i.e. the route is not mounted at that origin (the chamber desktop shell's
   * static layer answers such requests itself). Only this case is worth
   * retrying against another base candidate.
   */
  readonly routeMissing: boolean
  constructor(code: string, message: string, options: { status?: number; routeMissing?: boolean } = {}) {
    super(message)
    this.name = 'RuntimeCallError'
    this.code = code
    this.status = options.status
    this.routeMissing = options.routeMissing === true
  }
}

interface Envelope<T> {
  ok: boolean
  value?: T
  error?: { code?: string; message?: string }
}

const EMPTY: RuntimeSnapshot = Object.freeze({ phase: 'loading', servers: Object.freeze({}) }) as RuntimeSnapshot

const HOST_PHASES: ReadonlySet<string> = new Set([
  'connected',
  'connecting',
  'reconnecting',
  'waiting-credentials',
  'waiting-authorization',
  'failed',
  'stopped',
  'disabled',
  'unknown',
])

const AUTH_PHASES: ReadonlySet<string> = new Set([
  'starting',
  'waiting-browser',
  'exchanging',
  'committing',
  'authorized',
  'cancelled',
  'failed',
])

const AUTH_REASONS: ReadonlySet<string> = new Set(['missing', 'expired', 'binding', 'rejected', 'scope'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** Validate one plugin status row; an unknown/new phase is skipped, never rendered. */
function isServerRow(value: unknown): value is ServerRuntimeView {
  if (!isRecord(value)) return false
  if (typeof value.name !== 'string' || value.name === '') return false
  if (typeof value.phase !== 'string' || !HOST_PHASES.has(value.phase)) return false
  if (typeof value.configured !== 'boolean') return false
  for (const key of ['attempts', 'maxAttempts', 'toolCount', 'nextRetryAt', 'syncedAt', 'connectedAt'] as const) {
    const raw = value[key]
    if (raw !== undefined && !isFiniteNumber(raw)) return false
  }
  if (value.authReason !== undefined && (typeof value.authReason !== 'string' || !AUTH_REASONS.has(value.authReason))) {
    return false
  }
  if (value.error !== undefined && (!isRecord(value.error) || typeof value.error.code !== 'string')) return false
  return true
}

/** Validate one official-plane row BEFORE it can reach a render path. */
function isHostRow(value: unknown): value is HostServerView {
  if (!isRecord(value)) return false
  if (typeof value.name !== 'string' || value.name === '') return false
  if (typeof value.configured !== 'boolean') return false
  if (typeof value.phase !== 'string' || !HOST_PHASES.has(value.phase)) return false
  for (const key of ['toolCount', 'attempts', 'maxAttempts', 'nextRetryAt', 'connectedAt'] as const) {
    const raw = value[key]
    if (raw !== undefined && !isFiniteNumber(raw)) return false
  }
  if (value.authReason !== undefined && (typeof value.authReason !== 'string' || !AUTH_REASONS.has(value.authReason))) return false
  if (
    value.authorizationPhase !== undefined &&
    (typeof value.authorizationPhase !== 'string' || !AUTH_PHASES.has(value.authorizationPhase))
  ) {
    return false
  }
  if (value.error !== undefined) {
    if (!isRecord(value.error) || typeof value.error.code !== 'string') return false
  }
  return true
}

/** Project one validated row onto the fixed wire fields (never copy extras). */
function projectHostRow(row: HostServerView): HostServerView {
  return {
    name: row.name,
    configured: row.configured,
    phase: row.phase,
    ...(row.toolCount === undefined ? {} : { toolCount: row.toolCount }),
    ...(row.attempts === undefined ? {} : { attempts: row.attempts }),
    ...(row.maxAttempts === undefined ? {} : { maxAttempts: row.maxAttempts }),
    ...(row.nextRetryAt === undefined ? {} : { nextRetryAt: row.nextRetryAt }),
    ...(row.connectedAt === undefined ? {} : { connectedAt: row.connectedAt }),
    ...(row.authReason === undefined ? {} : { authReason: row.authReason }),
    ...(row.authorizationPhase === undefined ? {} : { authorizationPhase: row.authorizationPhase }),
    ...(row.error === undefined ? {} : { error: { code: row.error.code } }),
  }
}

/**
 * Normalize the optional official-plane ledger. A missing ledger is `absent`;
 * a malformed top-level shape (or an all-malformed non-empty ledger) becomes
 * `{available:false,reason:'error'}`; individual malformed rows are skipped so
 * one bad official row cannot hide a healthy fleet. This also caps at 200 and
 * de-duplicates names, mirroring the host projection.
 */
function normalizeHost(value: unknown, at: number): HostFleetView {
  const unavailable = (reason: 'absent' | 'error'): HostFleetView => ({
    v: 1,
    at,
    available: false,
    reason,
    servers: [],
    truncated: false,
    total: 0,
  })
  if (value === undefined) return unavailable('absent')
  if (!isRecord(value) || typeof value.available !== 'boolean' || !Array.isArray(value.servers)) {
    return unavailable('error')
  }
  const servers: HostServerView[] = []
  const seen = new Set<string>()
  let malformed = 0
  for (const row of value.servers) {
    if (!isHostRow(row) || seen.has(row.name)) {
      malformed += 1
      continue
    }
    if (servers.length >= 200) continue
    seen.add(row.name)
    servers.push(projectHostRow(row))
  }
  // Keep a healthy fleet usable; only an all-malformed non-empty ledger is a
  // projection failure. The host itself degrades one row at a time.
  if (malformed > 0 && servers.length === 0) return unavailable('error')
  return {
    v: 1,
    at: isFiniteNumber(value.at) ? value.at : at,
    available: value.available,
    ...(value.reason === 'absent' || value.reason === 'error' ? { reason: value.reason } : {}),
    servers,
    truncated: value.truncated === true,
    total: isFiniteNumber(value.total) ? value.total : servers.length,
  }
}

/** Store construction options (fetch is injectable for tests). */
export interface RuntimeStoreOptions {
  fetchLike?: typeof fetch
  /**
   * Authoritative per-instance proxy prefix supplied by the EMBEDDING shell — the
   * chamber desktop provides chamberBasePath to the client plugins it mounts,
   * which is the only signal its topology exposes (see discoverShellBasePath).
   * Read before every other signal; undefined leaves the other signals alone.
   */
  shellBasePath?: () => string | undefined
}

/**
 * Global some desktop shells publish for the per-instance proxy prefix. The
 * chamber build measured 2026-09-15 injects no such global (only
 * __DSH_BOOT__/__DSH_CONNECTION_RECOVERY__), so it is kept as a secondary signal
 * for other generations and the serving location is the primary one.
 */
const BASE_PATH_GLOBAL = '__DSH_BASE_PATH__'

/** Path shape of a document served through an instance proxy. */
const INSTANCE_PREFIX = /^\/api\/i\/[^/]+/

/** Same-origin projection the chamber shell answers with the instance on screen. */
const SHELL_CONNECTIONS_PATH = '/api/connections'

/** Instance ids are opaque tokens; anything else must never reach a URL. */
// The shell mints ids as local or (dsh|gateway|ssh)- + a token of up to 64
// [A-Za-z0-9_-] characters (its own pattern validates the token AFTER the
// prefix), so the total may reach 72: a plain total-length cap would silently
// refuse a legitimate long id and leave that instance's panel permanently
// unavailable. Dots, percent signs, backslashes and tildes are never minted.
const INSTANCE_ID = /^(?:[A-Za-z0-9_-]{1,64}|(?:dsh-|gateway-|ssh-)[A-Za-z0-9_-]{1,64})$/

/** Cap of resource/DOM entries inspected per discovery (tail, newest last). */
const MAX_SCAN_ENTRIES = 64

/**
 * Discoveries one store may attempt before an explicit refresh re-arms it. Two
 * covers "the shell answered late" without letting a page that never reaches the
 * shell issue a probe on every poll or per-server refresh.
 */
const MAX_DISCOVERY_ATTEMPTS = 2

/** Accept only a rooted, same-origin prefix; normalize away trailing slashes. */
function normalizeBasePath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed === '/') return undefined
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return undefined
  const normalized = trimmed.replace(/\/+$/, '')
  // A dotted segment is normalized by the browser into a DIFFERENT path than the
  // one intended (/api/i/../api -> /api/api), and percent-encoding or a
  // backslash reaches the same place on some layers, so no signal may carry any
  // of them.
  if (normalized.split('/').some((segment) => segment === '.' || segment === '..')) return undefined
  if (/[%\\]/.test(normalized)) return undefined
  return normalized
}

/**
 * Same-origin path prefix this document is served under, when the deployment
 * uses one. Absolute URLs are refused (the shell's `connect-src 'self'` blocks
 * them), and any shape that is not a prefix must leave the plain `dsh web`
 * topology — where the routes are already same-origin — completely untouched.
 */
export function readBasePath(): string | undefined {
  if (typeof globalThis === 'undefined') return undefined
  const explicit = normalizeBasePath((globalThis as Record<string, unknown>)[BASE_PATH_GLOBAL])
  if (explicit !== undefined) return explicit
  // The chamber desktop embeds the dsh UI as a document SERVED FROM
  // `/api/i/<instanceId>/…` and injects no base global, so the running location
  // is the only signal there. Its `<base href="/">` makes `document.baseURI`
  // useless, but `location.pathname` still carries the prefix. A plain
  // `dsh web` document is served at `/` and therefore stays unchanged.
  const pathname = (globalThis as { location?: { pathname?: unknown } }).location?.pathname
  if (typeof pathname === 'string') {
    const match = INSTANCE_PREFIX.exec(pathname)
    if (match !== null) return match[0]
  }
  return basePathFromResources()
}

/**
 * Discover the instance prefix from URLs this document has ALREADY loaded.
 *
 * The chamber desktop serves the dsh UI into the shell's own top-level document
 * (no iframe, no base global): the loader and every API call go through
 * `/api/i/<instanceId>/…`, and this plugin's own bundle is fetched from
 * `/api/i/<instanceId>/plugins/…` — so the prefix is observable in the resource
 * timeline and in the script/link tags, without importing any client package or
 * depending on a deployment-specific global.
 */
/**
 * Instance id named by the shell's own connections projection.
 *
 * Accepted shapes: `{connection:{id}}` (the active one) or `{connections:[…]}`.
 * A `ready` row wins; otherwise the first row with a usable id. Anything else —
 * including an id that is not a plain token — yields nothing.
 */
function shellConnectionId(payload: unknown): string | undefined {
  if (payload === null || typeof payload !== 'object') return undefined
  const record = payload as { connection?: unknown; connections?: unknown }
  const rows: unknown[] = []
  if (record.connection !== undefined) rows.push(record.connection)
  if (Array.isArray(record.connections)) rows.push(...record.connections)
  const pick = (row: unknown): string | undefined => {
    if (row === null || typeof row !== 'object') return undefined
    const id = (row as { id?: unknown; connectionId?: unknown }).id ?? (row as { connectionId?: unknown }).connectionId
    return typeof id === 'string' && INSTANCE_ID.test(id) ? id : undefined
  }
  for (const row of rows) {
    const id = pick(row)
    const status = row !== null && typeof row === 'object' ? (row as { status?: unknown }).status : undefined
    if (id !== undefined && status === 'ready') return id
  }
  for (const row of rows) {
    const id = pick(row)
    if (id !== undefined) return id
  }
  return undefined
}

/**
 * Whether a shell-supplied prefix is one this store may act on.
 *
 * The shell's `chamberBasePath` is always `/api/i/<instanceId>` (the shell
 * validates exactly that shape before providing it), so anything else is not
 * trusted here — and a dotted id (`.`, `..`) is refused even though it matches
 * the loose pattern, because the browser would normalize
 * `/api/i/../api/…` into a DIFFERENT path than the one intended.
 */
function isUsableShellBase(value: string): boolean {
  if (!INSTANCE_PREFIX.test(value)) return false
  return INSTANCE_ID.test(value.slice('/api/i/'.length))
}

/**
 * Read the embedding shell's per-instance proxy prefix (`/api/i/<instanceId>`).
 *
 * `ctx.get` is the contract: it answers value-or-undefined, and a plain property
 * read must NOT be consulted when it returns `undefined` (a service this fiber
 * provided and disposed still answers the property read with a ghost). The
 * property form exists only for a context whose `get` itself is unusable.
 *
 * TOTAL by construction, because both halves of this contract are hostile:
 * cordis answers a PROPERTY read of a service that no fiber provided — and that
 * this fiber never declared in `inject` — with a THROW
 * (`cannot get property "X" without inject`), and a plain `dsh web` deployment
 * has no shell service at all. Aborting the first refresh there would leave the
 * panel dead exactly as before the fix. The documented non-throwing accessor is
 * `ctx.get(name)`, which returns the value or `undefined`; the property read is
 * kept only as a last resort inside a try/catch, for a generation that exposes
 * the value without registering it as a service.
 *
 * @param ctx - the plugin context (typed loosely: the shell's service is outside
 *   this plugin's typed context surface).
 * @returns the prefix string, or `undefined` when no shell signal is available.
 */
export function readShellBasePath(ctx: unknown): string | undefined {
  if (ctx === null || typeof ctx !== 'object') return undefined
  const scope = ctx as { get?: unknown; chamberBasePath?: unknown }
  // Every step is guarded, including the probe for `get` itself: a proxied
  // context is allowed to throw on ANY property access, and this accessor's one
  // contract is that it never throws.
  let getter: unknown
  try {
    getter = scope.get
  } catch {
    // A proxied context is allowed to throw on ANY property access.
    return undefined
  }
  if (typeof getter === 'function') {
    // The documented accessor answers value-or-undefined: trust it COMPLETELY.
    // Falling back to the property form on a legitimate `undefined` would read a
    // ghost (a service this fiber provided and disposed still answers the
    // property read), i.e. a stale instance prefix.
    try {
      const value = (getter as (name: string) => unknown).call(ctx, 'chamberBasePath')
      return typeof value === 'string' ? value : undefined
    } catch {
      /* this composition's service store misbehaved: try the property form */
    }
  }
  try {
    const value = scope.chamberBasePath
    if (typeof value === 'string') return value
  } catch {
    /* cordis throws for an unprovided service this fiber never declared */
  }
  return undefined
}

/**
 * LAST-RESORT discovery for the chamber desktop topology.
 *
 * There the dsh UI is mounted into the shell's OWN document, every asset URL it
 * loads is root-relative and no base global is injected — so neither
 * `location.pathname`, nor the resource timeline, nor `__DSH_BASE_PATH__` can
 * name the instance, and a root-relative plugin request is answered by the
 * shell's static layer with `404 {"error":"not_found"}` (which is why the whole
 * runtime panel reads "unknown" there). The prefix still exists on the wire: the
 * shell serves each instance under `/api/i/<instanceId>/…` and answers its own
 * same-origin connections projection with the instance that is on screen. One
 * guarded request recovers it.
 *
 * A plain `dsh web` document has no such route (404) and is left untouched, and
 * a cross-origin document is never queried at all.
 */
export async function discoverShellBasePath(fetchLike: typeof fetch = (...args) => globalThis.fetch(...args)): Promise<string | undefined> {
  if (typeof globalThis === 'undefined') return undefined
  const origin = (globalThis as { location?: { origin?: unknown } }).location?.origin
  if (typeof origin !== 'string' || origin === '' || origin === 'null') return undefined
  let payload: unknown
  try {
    const response = await fetchLike(origin + SHELL_CONNECTIONS_PATH, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    })
    if (!response.ok) return undefined
    payload = await response.json()
  } catch {
    return undefined
  }
  const id = shellConnectionId(payload)
  return id === undefined ? undefined : normalizeBasePath('/api/i/' + id)
}

function basePathFromResources(): string | undefined {
  const urls: string[] = []
  const seen = new Set<string>()
  const add = (url: unknown): void => {
    if (typeof url !== 'string' || seen.has(url)) return
    seen.add(url)
    urls.push(url)
  }
  // Guarded for hosts without DOM/performance (unit tests, headless render).
  const scope = globalThis as {
    performance?: { getEntriesByType?(type: string): readonly { name?: unknown }[] }
    document?: { querySelectorAll(selector: string): ArrayLike<{ getAttribute(name: string): string | null }> }
  }
  // Bounded to the tail of the timeline: only the most recently loaded
  // resources can describe the instance this page is talking to NOW, and a
  // switch appends the new prefix there.
  try {
    const entries = Array.from(scope.performance?.getEntriesByType?.('resource') ?? [])
    for (const entry of entries.slice(-MAX_SCAN_ENTRIES)) add(entry.name)
  } catch {
    /* performance unavailable */
  }
  try {
    const elements = Array.from(scope.document?.querySelectorAll('script[src], link[href]') ?? [])
    for (const element of elements.slice(-MAX_SCAN_ENTRIES)) {
      add(element.getAttribute('src'))
      add(element.getAttribute('href'))
    }
  } catch {
    /* DOM unavailable */
  }
  // Resolve against the document so a cross-origin resource can never be
  // mistaken for this deployment's proxy: a cross-origin candidate would be
  // refused by the document policy and would abort the whole request instead of
  // falling through to the next base.
  const locationLike = (globalThis as { location?: { href?: unknown } }).location
  const baseHref = typeof locationLike?.href === 'string' ? locationLike.href : 'http://localhost'
  let origin: string
  try {
    origin = new URL(baseHref).origin
  } catch {
    origin = 'http://localhost'
  }
  for (let index = urls.length - 1; index >= 0; index -= 1) {
    const url = urls[index] as string
    let parsed: URL
    try {
      parsed = new URL(url, baseHref)
    } catch {
      continue
    }
    if (parsed.origin !== origin) continue
    const match = INSTANCE_PREFIX.exec(parsed.pathname)
    if (match !== null) return match[0]
  }
  return undefined
}

/**
 * Create the runtime store. Full refreshes dedupe concurrent runs (exactly one
 * trailing pass); per-server refreshes dedupe per server NAME and merge into the
 * current snapshot without ever joining a full pass. Actions funnel through one
 * POST helper and ALWAYS refresh in `finally` — a refusal can still move host
 * state (a cleanup guard or a conflict is information the panel must show).
 */
export function createRuntimeStore(options: RuntimeStoreOptions = {}): RuntimeStore {
  const fetchLike = options.fetchLike ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args))
  let snapshot: RuntimeSnapshot = EMPTY
  /** The full pass in flight, if any (deduped as before). */
  let fullInFlight: Promise<void> | undefined
  /** Abort controller of the pending background long-poll, if any. */
  let waitAbort: AbortController | undefined
  /** False after a full response without `waited:true`: stop offering wait. */
  let waitSupported = true
  /** A full refresh asked for while one was in flight: one trailing pass. */
  let trailing = false
  /**
   * Per-server passes, deduped per server NAME only. They never join the full
   * pass and the full pass never joins them: a detail's per-server retry must not
   * be answered with — or swallowed by — another pass's result.
   */
  const serverInFlight = new Map<string, Promise<void>>()
  const listeners = new Set<() => void>()

  const publish = (next: RuntimeSnapshot): void => {
    snapshot = next
    for (const listener of [...listeners]) listener()
  }

  /** Remembered working base (undefined = root-relative, the plain topology). */
  let basePath: string | undefined
  let hasBase = false
  /** Bases that answered without this plugin's wire envelope: never retried. */
  const deadBases = new Set<string>()

  /**
   * Prefix recovered by discoverShellBasePath (chamber topology), if any, and
   * the in-flight probe: concurrent callers JOIN one discovery instead of one of
   * them failing while the other is still awaiting.
   */
  let recoveredBase: string | undefined
  /**
   * The instance the shell itself named the last time it answered. Once the
   * shell has spoken, it PINS the candidate set for the rest of the connection
   * generation: if its service disappears (an older shell unloads, a route
   * clears) the panel may serve that instance or nothing — never a sniffed or
   * recovered prefix that could be a DIFFERENT one.
   */
  let pinnedBase: string | undefined
  let discoveryInFlight: Promise<string | undefined> | undefined
  /** Discoveries attempted for this store; bounded so a dead shell costs two. */
  let discoveryAttempts = 0
  /**
   * Bumped by resetBases. A call that awaited a probe (or a full pass that
   * awaited a route) across a reset must discard its answer: the previous
   * connection generation's instance may no longer be the one on screen, and
   * adopting it would show — and act on — the wrong one.
   */
  let baseGeneration = 0

  const candidateBases = (): string[] => {
    const bases: string[] = []
    const add = (value: string): void => {
      if (!bases.includes(value) && !deadBases.has(value)) bases.push(value)
    }
    // A LIVE shell answer PINS the instance this page is showing. Only it and the
    // root origin (same origin, no instance at all) stay candidates: a sniffed,
    // recovered or remembered prefix that disagrees with the shell could be
    // ANOTHER instance, and serving it would show — and ACT on — the wrong one
    // (connect/disconnect POSTs included). A live base that stops answering
    // leaves the panel on root/unavailable until it answers again or the shell
    // publishes a new value; showing nothing beats showing someone else's state.
    //
    // Without a live answer: the freshly sniffed document base first, then a
    // recovered prefix, then the remembered one, then the root origin. A base
    // that already answered without this plugin's wire envelope is skipped, so a
    // dead candidate costs one request instead of one per poll.
    const live = liveInstanceBase()
    if (live !== undefined) {
      pinnedBase = live
      if (recoveredBase !== undefined && recoveredBase !== live) recoveredBase = undefined
      add(live)
      add('')
      return bases
    }
    if (pinnedBase !== undefined) {
      // The shell already named the instance on this page and has now stopped
      // answering: falling back to a sniffed/recovered/remembered prefix would
      // risk another instance's data (and its connect/disconnect POSTs).
      add(pinnedBase)
      add('')
      return bases
    }
    add(readBasePath() ?? '')
    if (recoveredBase !== undefined) add(recoveredBase)
    if (hasBase) add(basePath ?? '')
    add('')
    return bases
  }

  /** The shell's own answer for the instance on screen, when it is usable. */
  function liveInstanceBase(): string | undefined {
    const candidate = normalizeBasePath(options.shellBasePath?.())
    return candidate !== undefined && isUsableShellBase(candidate) ? candidate : undefined
  }

  /** One attempt against one origin; never retried internally. */
  async function callOnce<T>(url: string, init?: RequestInit): Promise<T> {
    let response: Response
    try {
      response = await fetchLike(url, init)
    } catch (error) {
      throw new RuntimeCallError('unavailable', error instanceof Error ? error.message : 'runtime route unreachable')
    }
    let payload: Envelope<T> | undefined
    try {
      payload = (await response.json()) as Envelope<T>
    } catch {
      payload = undefined
    }
    if (payload === null || typeof payload !== 'object' || typeof (payload as { ok?: unknown }).ok !== 'boolean') {
      // Not our wire: a static layer (or a proxy) answered. A 404 here means the
      // route is simply not mounted at THIS origin, so another base is worth
      // trying; anything else is reported as-is.
      const missing = response.status === 404
      const detail =
        (missing ? 'runtime route is not mounted at this origin' : 'runtime route returned no wire envelope') +
        ' (HTTP ' +
        String(response.status) +
        ')'
      throw new RuntimeCallError('unavailable', detail, { status: response.status, routeMissing: missing })
    }
    if (payload.ok !== true) {
      const code = payload.error?.code ?? 'error'
      const message = payload.error?.message ?? 'runtime route failed'
      throw new RuntimeCallError(code, message, { status: response.status })
    }
    return payload.value as T
  }

  /**
   * Call one route, trying the deployment bases in order. Only an origin-level
   * 404 falls through to the next candidate: a transport error, an auth refusal
   * or a business failure would repeat identically, and a POST is never
   * delivered twice by accident. The base that answered is remembered and
   * re-validated on every call, so a stale guess self-heals.
   */
  async function call<T>(path: string, init?: RequestInit): Promise<T> {
    let last: RuntimeCallError | undefined
    let answered: T | undefined
    let delivered = false
    /**
     * The connection generation this attempt belongs to. Everything the awaits
     * below learn describes THAT generation: after a connection/reset the
     * remembered base, the dead-base cache and the recovered prefix must keep the
     * new generation's meaning, or a stale answer could re-arm a base the reset
     * dropped — or mark the NEW live base dead forever, which is exactly the
     * "panel stays dark" failure the reset exists to prevent.
     */
    const generation = baseGeneration
    /** Bases this call itself proved dead: never re-adopted by its own probe. */
    const killedHere = new Set<string>()
    for (const base of candidateBases()) {
      try {
        answered = await callOnce<T>(base + path, init)
        if (generation === baseGeneration) {
          basePath = base === '' ? undefined : base
          hasBase = true
        }
        delivered = true
        break
      } catch (error) {
        const failure = error instanceof RuntimeCallError ? error : new RuntimeCallError('error', String(error))
        last = failure
        if (!failure.routeMissing) throw failure
        killedHere.add(base)
        if (generation !== baseGeneration) continue
        deadBases.add(base)
        // A recovered prefix that stops answering is not evidence that the
        // instance is gone: the shell may simply have moved on, so drop it and
        // let the next attempt re-discover (bounded below).
        if (base === recoveredBase) recoveredBase = undefined
      }
    }
    if (delivered) return answered as T
    // Every candidate was answered by something that is not this plugin. In the
    // chamber topology the instance prefix is invisible in the document, so ask
    // the shell and retry with the recovered candidate; only route-missing
    // failures reach here, so no request was ever delivered twice. The budget is
    // bounded (a page that never reaches the shell cannot spin) and concurrent
    // callers JOIN the probe in flight. An explicit refresh re-arms it.
    // A pinned instance never guesses: the shell already named it, and a probe
    // could only produce a DIFFERENT one.
    if (
      liveInstanceBase() === undefined &&
      pinnedBase === undefined &&
      (discoveryInFlight !== undefined || discoveryAttempts < MAX_DISCOVERY_ATTEMPTS)
    ) {
      // Only the caller that actually starts a probe spends budget; callers that
      // JOIN one must not exhaust it before the shell had a chance to answer —
      // and a probe already in flight is joined even when the budget is spent.
      if (discoveryInFlight === undefined) discoveryAttempts += 1
      const probe = discoveryInFlight ?? discoverShellBasePath(options.fetchLike ?? ((...args) => globalThis.fetch(...args)))
      discoveryInFlight = probe
      const found = await probe
      if (discoveryInFlight === probe) discoveryInFlight = undefined
      // Discard an answer that crossed a reset, and never resurrect a base this
      // very call proved dead (that would break the one-request-per-dead-base
      // contract, and a middle layer could turn it into a real double delivery).
      if (generation !== baseGeneration) return call<T>(path, init)
      if (found !== undefined && !killedHere.has(found)) {
        recoveredBase = found
        deadBases.delete(found)
        return call<T>(path, init)
      }
    }
    throw last ?? new RuntimeCallError('error', 'runtime route failed')
  }

  /**
   * One FULL pass: replaces the whole server map. Business/transport failures
   * are folded into the snapshot instead of thrown — stale-while-revalidate: the
   * previous views (and their at) stay readable — because polls and post-action
   * refreshes are fire-and-forget.
   */
  async function refreshAll(refreshOptions?: RuntimeRefreshOptions): Promise<void> {
    // A pass that crosses a connection/reset describes the PREVIOUS connection
    // generation: its answer must not be published (the instance on screen may
    // have changed with it).
    const generation = baseGeneration
    const requestedWait = refreshOptions?.wait ?? 0
    const waitSeconds = waitSupported ? requestedWait : 0
    if (waitSeconds <= 0) {
      // An immediate pass (mount/action/detail) must never be delayed by a
      // pending background long-poll: cancel it and let the trailing pass run.
      if (waitAbort !== undefined) {
        waitAbort.abort()
        waitAbort = undefined
      }
    }
    if (fullInFlight !== undefined) {
      // An action's post-action refresh must not be absorbed by a poll that was
      // already in flight when the click landed.
      trailing = true
      return fullInFlight
    }
    if (refreshOptions?.silent !== true && snapshot.phase !== 'ready') publish({ ...snapshot, phase: 'loading' })
    const controller = waitSeconds > 0 ? new AbortController() : undefined
    if (controller !== undefined) waitAbort = controller
    const path = waitSeconds > 0 ? RUNTIME_STATUS_PATH + '?wait=' + String(waitSeconds) : RUNTIME_STATUS_PATH
    const run = (async () => {
      try {
        const value = await call<RuntimeStatusView>(path, controller === undefined ? undefined : { signal: controller.signal })
        if (generation !== baseGeneration) return
        const servers: Record<string, ServerRuntimeView> = {}
        for (const server of value.servers) {
          if (!isServerRow(server)) continue
          servers[server.name] = server
        }
        if (requestedWait > 0) waitSupported = value.waited === true
        publish({ phase: 'ready', at: value.at, servers, host: normalizeHost(value.host, value.at) })
      } catch (error) {
        // A failure learned against the PREVIOUS connection generation must not
        // paint the new one (its bases may be fine). An abort is a deliberate
        // cancellation (immediate refresh/action/reset), never a failure.
        if (generation !== baseGeneration) return
        if (controller?.signal.aborted === true) return
        // A wait-path failure may mean the route/host does not support wait:
        // stop offering it and let the caller's backoff + plain GET take over.
        if (requestedWait > 0) waitSupported = false
        const runtimeError =
          error instanceof RuntimeCallError ? error : new RuntimeCallError('error', String(error))
        publish({
          ...snapshot,
          phase: runtimeError.code === 'unavailable' ? 'unavailable' : 'error',
          error: runtimeError.message,
        })
      }
    })()
    fullInFlight = run
    try {
      await run
    } finally {
      if (waitAbort === controller) waitAbort = undefined
      if (fullInFlight === run) fullInFlight = undefined
      if (trailing) {
        trailing = false
        void refreshAll({ silent: true })
      }
    }
  }

  /**
   * One PER-SERVER pass: the host projects the requested server and the store
   * merges those entries into the current map (any other entry the host returned
   * is merged too, never dropped). No loading flip and no failure snapshot: a
   * failure rejects with its RuntimeCallError and leaves the global snapshot
   * exactly as it was, so the asking detail can render its own error.
   */
  async function refreshServer(server: string): Promise<void> {
    const running = serverInFlight.get(server)
    if (running !== undefined) return running
    // Same rule as a full pass: an answer that crossed a connection/reset
    // describes the instance that was on screen BEFORE it.
    const generation = baseGeneration
    const run = (async () => {
      const value = await call<RuntimeStatusView>(RUNTIME_STATUS_PATH + '?server=' + encodeURIComponent(server))
      if (generation !== baseGeneration) return
      const servers: Record<string, ServerRuntimeView> = { ...snapshot.servers }
      for (const entry of value.servers) servers[entry.name] = entry
      // One server answering does not prove the OTHER entries are fresh: keep the
      // snapshot's phase/error (the section's stale banner depends on it) unless
      // the panel was still on its very first load.
      publish({
        ...snapshot,
        phase: snapshot.phase === 'loading' ? 'ready' : snapshot.phase,
        at: value.at,
        servers,
      })
    })()
    serverInFlight.set(server, run)
    try {
      await run
    } finally {
      if (serverInFlight.get(server) === run) serverInFlight.delete(server)
    }
  }

  /**
   * Refresh the runtime status. Without server the whole map is replaced and
   * failures degrade the section; with server only that view is re-pulled and
   * merged, and a failure rejects (the detail owns the error).
   */
  async function refresh(refreshOptions?: RuntimeRefreshOptions): Promise<void> {
    // An EXPLICIT refresh re-arms DISCOVERY — a shell that answered late deserves
    // another chance — but never the dead-base cache: "a base that answered
    // without this plugin's wire envelope costs one request, not one per poll" is
    // a documented contract of the cheap poll path. The full reset (dead bases
    // included) belongs to connection/reset, where a new connection generation
    // means the old answers prove nothing.
    if (refreshOptions?.silent !== true) discoveryAttempts = 0
    const server = refreshOptions?.server
    if (typeof server === 'string') return refreshServer(server)
    return refreshAll(refreshOptions)
  }

  /** Drop every remembered base and re-arm discovery (see RuntimeStore.resetBases). */
  function resetBases(): void {
    baseGeneration += 1
    discoveryInFlight = undefined
    // A pass from the previous generation would return without publishing, so a
    // caller joining it would see neither a request nor a fresh snapshot (and a
    // request that never settles would hold the panel on loading forever). The
    // passes' own finally blocks use identity checks, so they cannot clear the
    // fresh ones.
    waitAbort?.abort()
    waitAbort = undefined
    // A new connection generation may support wait again (a host/route upgrade,
    // or a transient proxy failure that has since cleared).
    waitSupported = true
    serverInFlight.clear()
    fullInFlight = undefined
    deadBases.clear()
    recoveredBase = undefined
    pinnedBase = undefined
    discoveryAttempts = 0
    hasBase = false
    basePath = undefined
  }

  /**
   * The ONE action funnel: POST the action body, then refresh silently in
   * finally (a fixed refusal can still change host state — e.g. the cleanup
   * guard or an attempt teardown). The POST itself is never re-delivered: call()
   * only falls through on an origin-level route-missing 404.
   */
  async function callAction<T>(body: RuntimeActionRequest): Promise<T> {
    try {
      return await call<T>(RUNTIME_ACTION_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    } finally {
      void refresh({ silent: true })
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    refresh,
    resetBases,
    act(name, action) {
      return callAction<RuntimeActionResult>({ action, server: name })
    },
    test(name, probe) {
      return callAction<RuntimeTestResult>({
        action: 'test',
        server: name,
        ...(probe === undefined ? {} : { probe }),
      })
    },
    authorize(name) {
      // The host answers the attempt view (with the authorization URL while
      // waiting-browser) or the fixed oauth-unavailable refusal when the
      // composition cannot authorize.
      return callAction<RuntimeAuthorizeResult>({ action: 'authorize', server: name })
    },
    cancelAuthorization(name, attemptId) {
      return callAction<RuntimeActionResult>({ action: 'cancel-authorization', server: name, attemptId })
    },
    signOut(name) {
      return callAction<RuntimeActionResult>({ action: 'sign-out', server: name })
    },
    tools(name) {
      return call<ToolListView>(RUNTIME_TOOLS_PATH + '?server=' + encodeURIComponent(name))
    },
    onCredentialRecordUpdated(key) {
      if (typeof key !== 'string' || !key.startsWith(MCP_CLIENT_KEY_PREFIX)) return
      // No key -> server map exists in the browser (the host key is a hash): one
      // full silent pass is the cheap, total refresh; the store's in-flight
      // dedupe coalesces a burst of record updates.
      void refresh({ silent: true })
    },
  }
}
