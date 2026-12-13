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
 *   servers: Record<string, RuntimeServerView>, error? }; error is the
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
 *   (index.ts fiber effect) owns the credentials/record-updated subscription.
 * - dispose() — abort every in-flight request, clear the deadline timers and
 *   drop the visibility listener (fiber-owned plugin unload).
 *
 * Liveness contract (0.2.8+): every outbound request is bounded by a client
 * budget (RuntimeStoreOptions.budgets, injectable for tests) and carries a
 * per-request AbortController. A budget expiry settles as the fixed timeout
 * identity — "outcome unknown", never a business failure — and the views derive
 * their pending state from the client ActionSession table
 * (RuntimeSnapshot.actions), one single-flight lane per server. The store owns
 * the deadline timers and one visibilitychange listener (hidden-tab timer
 * throttling must not stretch a budget). The action journal the host publishes
 * additively (actionId/outcome, lastAction/actions, chain) is consumed for
 * reconciliation only: an HTTP 504 or a local budget expiry is reconciled by
 * a status pass, which either proves the host-side outcome (exact actionId)
 * or leaves a heuristic "likely" hint. The browser never claims a terminal host
 * state from a heuristic.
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
  MCP_SCOPE_IMPORTS_PATH,
  MCP_SCOPE_STATUS_PATH,
  MCP_SCOPE_TOOLS_PATH,
  RUNTIME_ACTION_KINDS,
  RUNTIME_ACTION_STATES,
  RUNTIME_AUTHORIZATION_PHASES,
  RUNTIME_AUTHORIZATION_REASONS,
  RUNTIME_CHAIN_JOB_KINDS,
  RUNTIME_PHASES,
  type HostFleetView,
  type HostServerView,
  type ImportClientFailureCode,
  type ImportScanView,
  type RuntimeActionKind,
  type RuntimeActionState,
  type RuntimeActionView,
  type RuntimeActionRequest,
  type RuntimeActionResult,
  type RuntimeAuthorizationPhase,
  type RuntimeAuthorizationView,
  type RuntimeAuthorizeResult,
  type RuntimeChainJobView,
  type RuntimeChainView,
  type RuntimePhase,
  type RuntimeProbeOptions,
  type RuntimeStatusView,
  type RuntimeTestResult,
  type ScanResult,
  type ServerRuntimeView,
  type ToolListView,
} from '../shared/wire.js'
import { IMPORT_LIMITS, isImportScanView } from '../shared/import-rules.js'

export {
  MCP_CLIENT_KEY_PREFIX,
  MCP_SCOPE_ACTION_PATH,
  MCP_SCOPE_IMPORTS_PATH,
  MCP_SCOPE_STATUS_PATH,
  MCP_SCOPE_TOOLS_PATH,
}
export type {
  ImportClientFailureCode,
  ImportScanView,
  RuntimeActionErrorCode,
  RuntimeActionKind,
  RuntimeActionState,
  RuntimeActionView,
  RuntimeActionRequest,
  RuntimeActionResult,
  RuntimeAuthorizationPhase,
  RuntimeAuthorizationReason,
  RuntimeAuthorizationView,
  RuntimeAuthorizeResult,
  RuntimeErrorCode,
  RuntimeChainJobView,
  RuntimeChainView,
  HostFleetView,
  HostServerView,
  RuntimeErrorView,
  RuntimePhase,
  RuntimeProbeOptions,
  RuntimeStatusView,
  RuntimeTestResult,
  RuntimeToolEntry,
  ScanResult,
  ServerRuntimeView,
  ToolListMode,
  ToolListView,
} from '../shared/wire.js'

/** Host route paths (aliases of the frozen wire constants; tests import these). */
export const RUNTIME_STATUS_PATH = MCP_SCOPE_STATUS_PATH
export const RUNTIME_ACTION_PATH = MCP_SCOPE_ACTION_PATH
export const RUNTIME_TOOLS_PATH = MCP_SCOPE_TOOLS_PATH
export const RUNTIME_IMPORTS_PATH = MCP_SCOPE_IMPORTS_PATH

/** Client-side single-flight lane of one server (never crosses the wire). */
export type RuntimeActionLane = 'control' | 'test' | 'oauth' | 'tools' | 'refresh'

/** Client-local lifecycle state of one action session. */
export type RuntimeActionSessionState = 'sent' | 'settled' | 'failed' | 'timed-out' | 'reconciled'

/** Kind of one local session: a wire action or one read-only browser lane. */
export type RuntimeActionSessionKind = RuntimeActionKind | 'tools' | 'refresh'

/** Why a local session ended without a business result. */
export type RuntimeActionTimeoutReason = 'budget' | 'reset' | 'dispose'

/**
 * Heuristic reconciliation hint derived from a later status pass. It is never a
 * claim of a terminal host state: the UI must present it as "likely".
 */
export type RuntimeActionLikelihood = 'completed' | 'unchanged' | 'not-reached'

/**
 * One client-local action session (never crosses the wire). It is derived from
 * the request the browser sent plus the host projections it later reads back.
 * A session is the single source of a view's pending state: the previous
 * component-local ref locks were duplicates of this identity.
 */
export interface RuntimeActionSessionView {
  /** Client-minted opaque id, also the host idempotency key. */
  readonly id: string
  /** Single-flight lane; one active session per (server, lane). */
  readonly lane: RuntimeActionLane
  readonly action: RuntimeActionSessionKind
  readonly server: string
  /** 1-based attempt counter of this lane. */
  readonly attempt: number
  readonly state: RuntimeActionSessionState
  /** Monotonic start/deadline of the local budget (never displayed as a clock). */
  readonly startedAt: number
  readonly deadlineAt: number
  readonly settledAt?: number
  /** Open string: an unknown/future code degrades to the generic action copy. */
  readonly code?: string
  readonly reason?: RuntimeActionTimeoutReason
  /** Heuristic only (see {@link RuntimeActionLikelihood}). */
  readonly likely?: RuntimeActionLikelihood
  /** Host action id echoed by the result or journal (additive wire). */
  readonly actionId?: string
  readonly outcome?: 'settled' | 'replayed'
  /** Post-action projected phase when the host reported one. */
  readonly phase?: RuntimePhase
  /** Last host-journal state seen while reconciling an unknown outcome. */
  readonly hostState?: RuntimeActionState
  /** Cancel-authorization retry key (opaque attempt id; never echoed on the wire). */
  readonly attemptId?: string
}

/** Sessions of one server, one per single-flight lane. */
export type ServerActionSessions = Readonly<Partial<Record<RuntimeActionLane, RuntimeActionSessionView>>>

/** Client-local session table carried in the snapshot (never crosses the wire). */
export type RuntimeActionSessions = Readonly<Record<string, ServerActionSessions>>

/** Store snapshot consumed by the section through the hooks seat. */
export interface RuntimeSnapshot {
  phase: 'loading' | 'ready' | 'unavailable' | 'error'
  at?: number
  servers: Readonly<Record<string, RuntimeServerView>>
  /** Official-plane ledger (full views only; absent on single-server refreshes). */
  host?: HostFleetView
  /** Host-fixed fallback message of the last failed refresh (never upstream text). */
  error?: string
  /** Client-local action sessions keyed by server then lane (never wire). */
  actions?: RuntimeActionSessions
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
  /** Abort in-flight work, clear deadline timers and drop DOM listeners. */
  dispose(): void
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
  /** Read-only Codex/Claude config scan; never throws raw host text. */
  scanImports(): Promise<ScanResult>
  /**
   * Silent refresh after a credential RECORD changed. Only keys in this plugin's
   * mcp-client/ namespace are considered; anything else is an inert no-op. The
   * browser cannot derive the host's hashed per-server key, so a full silent
   * pass (one cheap GET) is the documented refresh. Never throws.
   */
  onCredentialRecordUpdated(key: string): void
}

/** Why a bounded browser request was aborted (never crosses the wire). */
export type RuntimeCallAbortReason = 'budget' | 'reset' | 'dispose' | 'wait-superseded' | 'transport'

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
  /**
   * True when the origin ANSWERED but the body carried no wire envelope (an
   * HTML/proxy page, a gateway error page, a non-JSON 2xx). Such an answer
   * cannot prove the host did not run the action.
   */
  readonly envelopeMissing: boolean
  /**
   * True when the BROWSER aborted the request at a budget/connection deadline.
   * A local abort never proves the host-side outcome, so the store settles such
   * a call as unknown (never as a business failure).
   */
  readonly reason?: RuntimeCallAbortReason
  constructor(
    code: string,
    message: string,
    options: {
      status?: number
      routeMissing?: boolean
      envelopeMissing?: boolean
      reason?: RuntimeCallAbortReason
    } = {},
  ) {
    super(message)
    this.name = 'RuntimeCallError'
    this.code = code
    this.status = options.status
    this.routeMissing = options.routeMissing === true
    this.envelopeMissing = options.envelopeMissing === true
    this.reason = options.reason
  }
}

interface Envelope<T> {
  ok: boolean
  value?: T
  error?: { code?: string; message?: string }
}

const EMPTY: RuntimeSnapshot = Object.freeze({ phase: 'loading', servers: Object.freeze({}) }) as RuntimeSnapshot

// Derived from the wire tables: a new union member without a table entry is a
// compile error in wire.ts, and the browser accepts exactly the table keys.
const HOST_PHASES: ReadonlySet<string> = new Set(Object.keys(RUNTIME_PHASES))
const AUTH_PHASES: ReadonlySet<string> = new Set(Object.keys(RUNTIME_AUTHORIZATION_PHASES))
const AUTH_REASONS: ReadonlySet<string> = new Set(Object.keys(RUNTIME_AUTHORIZATION_REASONS))

/** Client-minted action id grammar (mirrors the host's additive validation). */
const ACTION_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/

/** Bounded action ring carried by a per-server status view. */
const ACTION_RING_CAP = 8

/** Bounded running-job list carried by the additive chain projection. */
const CHAIN_JOB_CAP = 8

/** Configured server-name contract (the keys of every session/row table). */
const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/

/** The seven frozen action kinds (derived from the wire table). */
const ACTION_VIEW_KINDS: ReadonlySet<string> = new Set(Object.keys(RUNTIME_ACTION_KINDS))

/** Lifecycle states of one host action view (derived from the wire table). */
const ACTION_VIEW_STATES: ReadonlySet<string> = new Set(Object.keys(RUNTIME_ACTION_STATES))

/** Job kinds of the additive chain projection. */
const CHAIN_JOB_KINDS: ReadonlySet<string> = new Set(Object.keys(RUNTIME_CHAIN_JOB_KINDS))

/** Fixed browser-side timeout sentence (never upstream prose). */
const TIMEOUT_MESSAGE = 'the request did not settle before the browser budget'

/** Monotonic clock used for every local deadline (hidden-tab timers may be late). */
function monotonicNow(): number {
  const performanceLike = (globalThis as { performance?: { now?: () => number } }).performance
  if (typeof performanceLike?.now === 'function') {
    try {
      return performanceLike.now()
    } catch {
      /* fall through to the wall clock */
    }
  }
  return Date.now()
}

/** Client-minted opaque idempotency key (bounded, token-safe). */
function mintActionId(): string {
  const cryptoLike = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  let token: string
  try {
    token = typeof cryptoLike?.randomUUID === 'function' ? cryptoLike.randomUUID() : ''
  } catch {
    token = ''
  }
  if (token === '') token = Math.random().toString(36).slice(2) + Date.now().toString(36)
  const compact = token.replace(/[^A-Za-z0-9-]/g, '')
  const id = ('act-' + compact).slice(0, 64)
  return id === 'act-' ? 'act-unknown' : id
}

/** Normalize any thrown value onto the typed runtime failure. */
function asRuntimeCallError(error: unknown): RuntimeCallError {
  if (error instanceof RuntimeCallError) return error
  return new RuntimeCallError('error', error instanceof Error ? error.message : String(error))
}

/**
 * One classification of a bounded call failure:
 * - `unknown`: the host may still be executing (budget/reset/dispose abort, or
 *   a 504 / the fixed `timeout` code — WITH or WITHOUT our envelope: the host
 *   reply deadline answers an enveloped 504 while the action keeps running);
 * - `unreachable`: every base answered route-missing (the POST was never
 *   delivered, so a retry is safe but the action certainly did not run);
 * - `refused`: a business refusal (a non-504 envelope).
 */
type CallFailureKind = 'unknown' | 'refused' | 'unreachable'
function classifyCallFailure(error: RuntimeCallError): CallFailureKind {
  if (error.routeMissing) return 'unreachable'
  if (
    error.reason === 'budget' ||
    error.reason === 'reset' ||
    error.reason === 'dispose' ||
    error.reason === 'transport'
  ) {
    return 'unknown'
  }
  if (error.reason === 'wait-superseded') return 'refused'
  if (error.status === 504 || error.code === 'timeout') return 'unknown'
  // An ANSWERED request whose body is not our envelope cannot prove the host
  // did not execute the action: a non-JSON 2xx (a proxy/login page) or a 5xx
  // gateway page is an UNKNOWN outcome (reconciled like a budget expiry), and so
  // is a 408: the upstream may still be processing the delivered request. Other
  // 4xx no-envelope answers (401/403/429/...) are the gateway refusing before
  // or at the plugin route, so they stay deterministic refusals.
  if (
    error.envelopeMissing &&
    error.status !== undefined &&
    (error.status >= 500 || error.status < 300 || error.status === 408)
  ) {
    return 'unknown'
  }
  return 'refused'
}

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

/**
 * Browser-side projection of one host action-journal entry. The host wire code
 * union is CLOSED, but the browser deliberately keeps an unknown/future code as
 * an open string (all display paths degrade it to the generic action-failure
 * copy) instead of asserting it into that union.
 */
export type ProjectedActionView = Omit<RuntimeActionView, 'code'> & { readonly code?: string }

/** Server row whose journal codes are open (see {@link ProjectedActionView}). */
export type RuntimeServerView = Omit<ServerRuntimeView, 'lastAction' | 'actions'> & {
  readonly lastAction?: ProjectedActionView
  readonly actions?: readonly ProjectedActionView[]
}

/** Validate one additive action view (bad entries are dropped, never rendered). */
function projectActionView(value: unknown): ProjectedActionView | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.id !== 'string' || !ACTION_ID_PATTERN.test(value.id)) return undefined
  if (typeof value.action !== 'string' || !ACTION_VIEW_KINDS.has(value.action)) return undefined
  if (typeof value.state !== 'string' || !ACTION_VIEW_STATES.has(value.state)) return undefined
  const phase = typeof value.phase === 'string' && HOST_PHASES.has(value.phase) ? (value.phase as RuntimePhase) : undefined
  const code = typeof value.code === 'string' ? value.code : undefined
  const times: { startedAt?: number; settledAt?: number; durationMs?: number; abandonedAt?: number } = {}
  for (const key of ['startedAt', 'settledAt', 'durationMs', 'abandonedAt'] as const) {
    const raw = value[key]
    if (raw !== undefined) {
      if (!isFiniteNumber(raw) || raw < 0) return undefined
      times[key] = raw
    }
  }
  return {
    id: value.id,
    action: value.action as RuntimeActionKind,
    state: value.state as RuntimeActionState,
    ...(phase === undefined ? {} : { phase }),
    ...(code === undefined ? {} : { code }),
    ...times,
  }
}

/** Validate one authorization attempt view (token-free by construction). */
function projectAuthorizationView(value: unknown): RuntimeAuthorizationView | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.id !== 'string' || value.id === '') return undefined
  if (typeof value.phase !== 'string' || !AUTH_PHASES.has(value.phase)) return undefined
  const url = typeof value.authorizationUrl === 'string' ? value.authorizationUrl : undefined
  const failure =
    value.failure === 'timeout' || value.failure === 'cleanup' || value.failure === 'rejected' || value.failure === 'failed'
      ? value.failure
      : undefined
  return {
    id: value.id,
    phase: value.phase as RuntimeAuthorizationPhase,
    ...(url === undefined ? {} : { authorizationUrl: url }),
    ...(failure === undefined ? {} : { failure }),
  }
}

/** Validate one additive chain projection (fixed enums/numbers only). */
function projectChain(value: unknown): RuntimeChainView | undefined {
  if (!isRecord(value)) return undefined
  if (!isFiniteNumber(value.queued) || value.queued < 0) return undefined
  if (typeof value.blocked !== 'boolean') return undefined
  if (!Array.isArray(value.running)) return undefined
  const running: RuntimeChainJobView[] = []
  for (const raw of value.running.slice(0, CHAIN_JOB_CAP)) {
    if (!isRecord(raw)) continue
    if (typeof raw.kind !== 'string' || !CHAIN_JOB_KINDS.has(raw.kind)) continue
    if (!isFiniteNumber(raw.elapsedMs) || raw.elapsedMs < 0) continue
    if (raw.server !== undefined && (typeof raw.server !== 'string' || !SERVER_NAME_PATTERN.test(raw.server))) continue
    if (raw.action !== undefined && (typeof raw.action !== 'string' || !ACTION_VIEW_KINDS.has(raw.action))) continue
    if (raw.actionId !== undefined && (typeof raw.actionId !== 'string' || !ACTION_ID_PATTERN.test(raw.actionId))) continue
    running.push({
      kind: raw.kind as RuntimeChainJobView['kind'],
      ...(typeof raw.server === 'string' ? { server: raw.server } : {}),
      ...(typeof raw.action === 'string' ? { action: raw.action as RuntimeActionKind } : {}),
      ...(typeof raw.actionId === 'string' ? { actionId: raw.actionId } : {}),
      elapsedMs: raw.elapsedMs,
    })
  }
  const oldest =
    isFiniteNumber(value.oldestQueuedAgeMs) && value.oldestQueuedAgeMs >= 0 ? value.oldestQueuedAgeMs : undefined
  return {
    queued: value.queued,
    ...(oldest === undefined ? {} : { oldestQueuedAgeMs: oldest }),
    running,
    blocked: value.blocked,
  }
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

/**
 * Per-lane client request budgets in milliseconds. Every budget stays above
 * the matching host reply deadline so the host's real answer (or its fixed 504)
 * wins the race; the defaults are injectable for tests.
 */
export interface RuntimeBudgets {
  /** connect/disconnect/restart/cancel-authorization/sign-out POST. */
  action: number
  /** manual probe POST (probe <= 30 s + close + setup). */
  test: number
  /** authorize POST (host bounded wait 5 s + owner start). */
  authorize: number
  /** one status GET. */
  status: number
  /** background long-poll (host wait <= 25 s). */
  wait: number
  /** on-demand tool-list GET. */
  tools: number
  /** one host-file import scan GET (read-only, no session state). */
  scan: number
  /** one shell instance-prefix discovery probe. */
  discovery: number
}

/** Default client budgets (see {@link RuntimeBudgets}). */
const DEFAULT_BUDGETS: RuntimeBudgets = Object.freeze({
  action: 55_000,
  test: 45_000,
  authorize: 45_000,
  status: 15_000,
  wait: 35_000,
  tools: 20_000,
  scan: IMPORT_LIMITS.scanTimeoutMs,
  discovery: 8_000,
}) as RuntimeBudgets

/** Store construction options (fetch and the clock are injectable for tests). */
export interface RuntimeStoreOptions {
  fetchLike?: typeof fetch
  /** Partial per-lane budget overrides (merged over the defaults). */
  budgets?: Partial<RuntimeBudgets>
  /** Monotonic clock source; defaults to performance.now() with a Date.now fallback. */
  now?: () => number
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
export async function discoverShellBasePath(
  fetchLike: typeof fetch = (...args) => globalThis.fetch(...args),
  options: { budgetMs?: number; signal?: AbortSignal } = {},
): Promise<string | undefined> {
  if (typeof globalThis === 'undefined') return undefined
  const origin = (globalThis as { location?: { origin?: unknown } }).location?.origin
  if (typeof origin !== 'string' || origin === '' || origin === 'null') return undefined
  // The probe is bounded: a shell that accepts the request but never answers
  // must not hold the caller (the probe is joined by every concurrent pass).
  const controller = new AbortController()
  const budget = Math.max(1, options.budgetMs ?? DEFAULT_BUDGETS.discovery)
  const timer = setTimeout(() => {
    try {
      controller.abort()
    } catch {
      /* already aborted */
    }
  }, budget)
  timer.unref?.()
  let detach: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    const fail = (): void => {
      try {
        reject(new DOMException('aborted', 'AbortError'))
      } catch {
        /* never throws */
      }
    }
    if (controller.signal.aborted) fail()
    else controller.signal.addEventListener('abort', fail, { once: true })
  })
  if (options.signal !== undefined) {
    if (options.signal.aborted) {
      clearTimeout(timer)
      return undefined
    }
    const onExternalAbort = (): void => {
      try {
        controller.abort()
      } catch {
        /* already aborted */
      }
    }
    options.signal.addEventListener('abort', onExternalAbort, { once: true })
    detach = () => options.signal?.removeEventListener('abort', onExternalAbort)
  }
  try {
    let payload: unknown
    try {
      const response = await Promise.race([
        fetchLike(origin + SHELL_CONNECTIONS_PATH, {
          method: 'GET',
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
          signal: controller.signal,
        }),
        aborted,
      ])
      if (!response.ok) return undefined
      payload = await Promise.race([response.json(), aborted])
    } catch {
      return undefined
    }
    const id = shellConnectionId(payload)
    return id === undefined ? undefined : normalizeBasePath('/api/i/' + id)
  } finally {
    clearTimeout(timer)
    detach?.()
  }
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

/** Internal mutable session record (the published view is a frozen clone). */
interface SessionRecord {
  id: string
  lane: RuntimeActionLane
  action: RuntimeActionSessionKind
  server: string
  attempt: number
  state: RuntimeActionSessionState
  startedAt: number
  deadlineAt: number
  settledAt?: number
  code?: string
  reason?: RuntimeActionTimeoutReason
  likely?: RuntimeActionLikelihood
  actionId?: string
  outcome?: 'settled' | 'replayed'
  phase?: RuntimePhase
  hostState?: RuntimeActionState
  attemptId?: string
  /** Join handle of a sent session (undefined after it settles). */
  promise?: Promise<unknown>
}

/** One status snapshot worth of host action evidence for one server. */
interface HostProjection {
  at?: number
  actions?: readonly ProjectedActionView[]
  lastAction?: ProjectedActionView
}

/** Baseline of the host projection captured when one session is dispatched. */
interface SessionBaseline {
  phase?: RuntimePhase
  connectedAt?: number
  syncedAt?: number
  authorizationId?: string
}

/** One bounded logical request (budget, deadline and abort identity). */
interface ActiveCall {
  controller: AbortController
  reason: RuntimeCallAbortReason
  aborted: boolean
  deadlineAt: number
  timer?: ReturnType<typeof setTimeout>
  /** Force-settle this logical request (used by deadlines and reset/dispose). */
  expire?: () => void
}

/** Options of one client action session. */
interface StartSessionOptions<T> {
  server: string
  lane: RuntimeActionLane
  action: RuntimeActionSessionKind
  budgetMs: number
  attemptId?: string
  run(context: { actionId: string; attemptId?: string; signal: AbortSignal }): Promise<T>
}

/**
 * Validate and project one status row onto the fixed wire fields.
 *
 * Core fields are mandatory (an unknown phase is skipped, never rendered). The
 * additive action fields are validated individually and dropped when malformed
 * — a bad journal entry must not hide a healthy row — and the action ring is
 * capped at {@link ACTION_RING_CAP} entries.
 */
function projectServerRow(value: unknown): RuntimeServerView | undefined {
  if (!isServerRow(value)) return undefined
  // `isServerRow` narrows to the closed WIRE row; the projection widens only the
  // additive action codes (unknown/future ones are preserved and degraded).
  const row = value
  // The three wire numbers are REQUIRED in the projection type: a malformed row
  // that passed `isServerRow` without them degrades to 0 (the UI's "no count").
  const toolCount = isFiniteNumber(row.toolCount) ? row.toolCount : 0
  const attempts = isFiniteNumber(row.attempts) ? row.attempts : 0
  const maxAttempts = isFiniteNumber(row.maxAttempts) ? row.maxAttempts : 0
  const nextRetryAt = isFiniteNumber(row.nextRetryAt) ? row.nextRetryAt : undefined
  const connectedAt = isFiniteNumber(row.connectedAt) ? row.connectedAt : undefined
  const syncedAt = isFiniteNumber(row.syncedAt) ? row.syncedAt : undefined
  const authReason = typeof row.authReason === 'string' && AUTH_REASONS.has(row.authReason) ? row.authReason : undefined
  const error =
    row.error !== undefined && isRecord(row.error) && typeof row.error.code === 'string'
      ? { code: row.error.code }
      : undefined
  const authorization = projectAuthorizationView(row.authorization)
  const lastAction = projectActionView(row.lastAction)
  let actions: readonly ProjectedActionView[] | undefined
  if (Array.isArray(row.actions)) {
    const ring: ProjectedActionView[] = []
    // Bound the scan hard before validation; the PUBLISHED ring is capped to
    // the wire cap after dropping malformed entries.
    for (const entry of row.actions.slice(0, 64)) {
      const action = projectActionView(entry)
      if (action !== undefined) ring.push(action)
      if (ring.length >= ACTION_RING_CAP) break
    }
    actions = ring.slice(0, ACTION_RING_CAP)
  }
  return {
    name: row.name,
    phase: row.phase,
    configured: row.configured,
    toolCount,
    attempts,
    maxAttempts,
    ...(nextRetryAt === undefined ? {} : { nextRetryAt }),
    ...(connectedAt === undefined ? {} : { connectedAt }),
    ...(syncedAt === undefined ? {} : { syncedAt }),
    ...(authReason === undefined ? {} : { authReason }),
    ...(error === undefined ? {} : { error }),
    ...(authorization === undefined ? {} : { authorization }),
    ...(lastAction === undefined ? {} : { lastAction }),
    ...(actions === undefined ? {} : { actions }),
  }
}

/**
 * Field-by-field equality of two frozen session views (used by the store to
 * avoid a redundant publish; the full snapshot comparator lives in view-model).
 */
function sessionViewsEqual(a: RuntimeActionSessionView | undefined, b: RuntimeActionSessionView | undefined): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return (
    a.id === b.id &&
    a.lane === b.lane &&
    a.action === b.action &&
    a.server === b.server &&
    a.attempt === b.attempt &&
    a.state === b.state &&
    a.startedAt === b.startedAt &&
    a.deadlineAt === b.deadlineAt &&
    a.settledAt === b.settledAt &&
    a.code === b.code &&
    a.reason === b.reason &&
    a.likely === b.likely &&
    a.actionId === b.actionId &&
    a.outcome === b.outcome &&
    a.phase === b.phase &&
    a.hostState === b.hostState &&
    a.attemptId === b.attemptId
  )
}

/** Heuristic reconciliation of a legacy host (no additive journal at all). */
function guessLikelihood(
  action: RuntimeActionSessionKind,
  baseline: SessionBaseline,
  view: RuntimeServerView | undefined,
): RuntimeActionLikelihood | undefined {
  switch (action) {
    case 'connect':
      return view?.phase === 'connected' && baseline.phase !== 'connected' ? 'completed' : undefined
    case 'disconnect':
      return view === undefined || view.phase === 'stopped' || view.phase === 'disabled' ? 'completed' : undefined
    case 'restart': {
      if (view === undefined) return baseline.phase === undefined ? undefined : 'completed'
      if (view.phase === 'failed') return undefined
      if (view.connectedAt !== undefined && (baseline.connectedAt === undefined || view.connectedAt > baseline.connectedAt)) {
        return 'completed'
      }
      if (view.phase === baseline.phase && view.connectedAt === baseline.connectedAt) return 'unchanged'
      return undefined
    }
    case 'authorize':
      return view?.authorization !== undefined && view.authorization.id !== baseline.authorizationId ? 'completed' : undefined
    case 'cancel-authorization':
      return baseline.authorizationId !== undefined && view?.authorization?.id !== baseline.authorizationId
        ? 'completed'
        : undefined
    case 'sign-out':
      return baseline.authorizationId !== undefined && view?.authorization === undefined ? 'completed' : undefined
    default:
      // test/tools/refresh are read-only (or host-reconciled elsewhere): a
      // status change cannot prove anything, so the outcome stays unknown.
      return undefined
  }
}

/**
 * Create the runtime store. Full refreshes dedupe concurrent runs (exactly one
 * trailing pass); per-server refreshes dedupe per server NAME and merge into the
 * current snapshot without ever joining a full pass. Actions funnel through one
 * POST helper and ALWAYS refresh in `finally` — a refusal can still move host
 * state (a cleanup guard or a conflict is information the panel must show).
 *
 * Every outbound request is bounded by a client budget: a budget expiry settles
 * as `timeout`/unknown and releases the lane. The client ActionSession table is
 * the single source of the views' pending state and survives a component
 * unmount (`dispose()` is the fiber-owned teardown).
 */
export function createRuntimeStore(options: RuntimeStoreOptions = {}): RuntimeStore {
  const fetchLike = options.fetchLike ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args))
  const budgets: RuntimeBudgets = { ...DEFAULT_BUDGETS, ...options.budgets }
  const clock = options.now ?? monotonicNow
  let snapshot: RuntimeSnapshot = EMPTY
  /** The full pass in flight, if any (deduped as before). */
  let fullInFlight: Promise<void> | undefined
  /** Abort controller of the pending background long-poll, if any. */
  let waitAbort: AbortController | undefined
  /** False after a full response without `waited:true`: stop offering wait. */
  let waitSupported = true
  /** A full refresh asked for while one was in flight: one trailing pass. */
  let trailing = false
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
  let recoveredBase: string | undefined
  let pinnedBase: string | undefined
  let discoveryInFlight: Promise<string | undefined> | undefined
  /** Abort controller of the pending discovery probe (reset aborts it). */
  let discoveryAbort: AbortController | undefined
  /** Discoveries attempted for this store; bounded so a dead shell costs two. */
  let discoveryAttempts = 0
  /**
   * Bumped by resetBases. A call that awaited a probe (or a full pass that
   * awaited a route) across a reset must discard its answer.
   */
  let baseGeneration = 0

  /** Client-local sessions: server -> lane -> record. */
  const sessionRecords = new Map<string, Map<RuntimeActionLane, SessionRecord>>()
  /** Frozen session table published into the snapshot (undefined while empty). */
  let sessionTable: RuntimeActionSessions | undefined
  /** Latest host action evidence per server (reconciliation only). */
  const hostProjections = new Map<string, HostProjection>()
  /** Last full-pass chain projection (queue health; full views only). */
  let latestChain: RuntimeChainView | undefined
  /** One bounded logical request in flight per entry. */
  const activeCalls = new Set<ActiveCall>()
  let disposed = false
  let detachVisibility: (() => void) | undefined

  const candidateBases = (): string[] => {
    const bases: string[] = []
    const add = (value: string): void => {
      if (!bases.includes(value) && !deadBases.has(value)) bases.push(value)
    }
    // A LIVE shell answer PINS the instance this page is showing. Only it and the
    // root origin (same origin, no instance at all) stay candidates: a sniffed,
    // recovered or remembered prefix that disagrees with the shell could be
    // ANOTHER instance, and serving it would show — and ACT on — the wrong one
    // (connect/disconnect POSTs included).
    const live = liveInstanceBase()
    if (live !== undefined) {
      pinnedBase = live
      if (recoveredBase !== undefined && recoveredBase !== live) recoveredBase = undefined
      add(live)
      add('')
      return bases
    }
    if (pinnedBase !== undefined) {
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
      // A transport rejection may have DELIVERED the request (the response was
      // lost), so it is an unknown outcome, never a business refusal.
      throw new RuntimeCallError(
        'unavailable',
        error instanceof Error ? error.message : 'runtime route unreachable',
        { reason: 'transport' },
      )
    }
    let payload: Envelope<T> | undefined
    try {
      payload = (await response.json()) as Envelope<T>
    } catch {
      payload = undefined
    }
    if (payload === null || typeof payload !== 'object' || typeof (payload as { ok?: unknown }).ok !== 'boolean') {
      // The chamber gateway answers its own upstream deadline with 504 and no
      // wire envelope. That is an UNKNOWN outcome (the host action may still
      // run), never a business failure: it feeds the same reconciliation as a
      // local budget expiry.
      if (response.status === 504) {
        throw new RuntimeCallError('timeout', 'runtime route did not answer before the gateway deadline', {
          status: 504,
        })
      }
      const missing = response.status === 404
      const detail =
        (missing ? 'runtime route is not mounted at this origin' : 'runtime route returned no wire envelope') +
        ' (HTTP ' +
        String(response.status) +
        ')'
      throw new RuntimeCallError('unavailable', detail, {
        status: response.status,
        routeMissing: missing,
        // An answered request without our envelope cannot prove the host did not
        // execute the action; classifyCallFailure reconciles a 2xx/5xx answer.
        envelopeMissing: true,
      })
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
  /** Options that parameterize the shared candidate-base request loop. */
  interface CallPolicy<T> {
    /** Read-only additive route: route-missing answers must not poison the base. */
    keepRouteMissingBases?: boolean
    /** Validate/normalize the decoded value before accepting it. */
    normalize?: (value: unknown) => T
    /** Fixed failure when every candidate was route-missing and no discovery ran. */
    missing?: () => RuntimeCallError
  }

  async function call<T>(path: string, init?: RequestInit, retryBases = false, policy: CallPolicy<T> = {}): Promise<T> {
    return callAttempted<T>(path, init, retryBases, policy, new Set<string>())
  }

  async function callAttempted<T>(
    path: string,
    init: RequestInit | undefined,
    retryBases: boolean,
    policy: CallPolicy<T>,
    attempted: Set<string>,
  ): Promise<T> {
    let last: RuntimeCallError | undefined
    let answered: T | undefined
    let delivered = false
    const generation = baseGeneration
    // A never-delivered request may re-try a dead-cached base once: without
    // this, a user Retry after a transient 404 issues ZERO requests (the dead
    // set suppressed every candidate) and fails locally. A POST is safe by
    // definition (it never reached a host); a READ-ONLY caller opts in because
    // a GET has no side effect and its Retry must reach the network.
    const isWrite = (init?.method ?? 'GET').toUpperCase() === 'POST'
    let candidates = candidateBases()
    if (candidates.length === 0 && (isWrite || retryBases)) {
      deadBases.clear()
      candidates = candidateBases()
    }
    for (const base of candidates) {
      if (attempted.has(base)) continue
      attempted.add(base)
      try {
        const raw = await callOnce<unknown>(base + path, init)
        answered = policy.normalize === undefined ? (raw as T) : policy.normalize(raw)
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
        if (generation !== baseGeneration) continue
        if (policy.keepRouteMissingBases !== true) {
          deadBases.add(base)
          if (base === recoveredBase) recoveredBase = undefined
        }
      }
    }
    if (delivered) return answered as T
    // Every candidate was answered by something that is not this plugin. In the
    // chamber topology the instance prefix is invisible in the document, so ask
    // the shell and retry with the recovered candidate; only route-missing
    // failures reach here, so no request was ever delivered twice. The probe is
    // itself bounded (budgets.discovery) and reset aborts it.
    if (
      liveInstanceBase() === undefined &&
      pinnedBase === undefined &&
      (discoveryInFlight !== undefined || discoveryAttempts < MAX_DISCOVERY_ATTEMPTS)
    ) {
      if (discoveryInFlight === undefined) discoveryAttempts += 1
      let probe = discoveryInFlight
      if (probe === undefined) {
        const controller = new AbortController()
        discoveryAbort = controller
        probe = discoverShellBasePath(fetchLike, { budgetMs: budgets.discovery, signal: controller.signal })
        discoveryInFlight = probe
      }
      const found = await probe
      if (discoveryInFlight === probe) {
        discoveryInFlight = undefined
        discoveryAbort = undefined
      }
      if (generation !== baseGeneration) {
        return callAttempted<T>(path, init, retryBases, policy, new Set<string>())
      }
      if (found !== undefined && !attempted.has(found)) {
        recoveredBase = found
        deadBases.delete(found)
        return callAttempted<T>(path, init, retryBases, policy, attempted)
      }
    }
    throw last ?? (policy.missing?.() ?? new RuntimeCallError('error', 'runtime route failed'))
  }

  /**
   * One read-only scan attempt across candidate bases through the SAME request
   * loop as `call`: unlike the runtime routes, a no-envelope 404 (old host /
   * route not mounted) maps to fixed unavailable WITHOUT marking the base dead,
   * so status/action/tools keep using it.
   */
  async function callScanRoute(signal: AbortSignal): Promise<ImportScanView> {
    return call<ImportScanView>(MCP_SCOPE_IMPORTS_PATH, { method: 'GET', signal }, true, {
      keepRouteMissingBases: true,
      normalize: (value) => {
        if (!isImportScanView(value)) {
          throw new RuntimeCallError('internal', 'malformed import scan response')
        }
        return value
      },
      missing: () => new RuntimeCallError('unavailable', 'import scan route is not mounted'),
    })
  }

  function scanFailureCode(error: unknown): ImportClientFailureCode {
    const failure = asRuntimeCallError(error)
    if (failure.code === 'timeout') return 'timeout'
    if (failure.routeMissing) return 'unavailable'
    // A non-envelope answer from an answered request (e.g. an HTML gateway
    // page) is a malformed scan response, not a missing route: fail closed as
    // internal instead of blaming availability.
    if (failure.envelopeMissing) return 'internal'
    if (
      failure.code === 'bad-request' ||
      failure.code === 'unavailable' ||
      failure.code === 'too-many' ||
      failure.code === 'internal'
    ) {
      return failure.code
    }
    return 'internal'
  }

  /**
   * One FULL pass: replaces the whole server map. Business/transport failures
   * are folded into the snapshot instead of thrown — stale-while-revalidate: the
   * previous views (and their at) stay readable — because polls and post-action
   * refreshes are fire-and-forget.
   */
  async function refreshAll(refreshOptions?: RuntimeRefreshOptions): Promise<void> {
    const generation = baseGeneration
    const requestedWait = refreshOptions?.wait ?? 0
    const waitSeconds = waitSupported ? requestedWait : 0
    if (waitSeconds <= 0) {
      if (waitAbort !== undefined) {
        waitAbort.abort()
        waitAbort = undefined
      }
    }
    if (fullInFlight !== undefined) {
      trailing = true
      return fullInFlight
    }
    if (refreshOptions?.silent !== true && snapshot.phase !== 'ready') publish({ ...snapshot, phase: 'loading' })
    const controller = waitSeconds > 0 ? new AbortController() : undefined
    if (controller !== undefined) waitAbort = controller
    const path = waitSeconds > 0 ? RUNTIME_STATUS_PATH + '?wait=' + String(waitSeconds) : RUNTIME_STATUS_PATH
    const run = (async () => {
      try {
        const value = await withBudget(
          requestedWait > 0 ? budgets.wait : budgets.status,
          (signal) => call<RuntimeStatusView>(path, { signal }),
          controller?.signal,
        )
        if (generation !== baseGeneration) return
        recordProjection(value, true)
        const servers: Record<string, RuntimeServerView> = {}
        for (const server of value.servers) {
          const row = projectServerRow(server)
          if (row !== undefined) servers[row.name] = row
        }
        if (requestedWait > 0) waitSupported = value.waited === true
        publish({
          phase: 'ready',
          at: value.at,
          servers,
          host: normalizeHost(value.host, value.at),
          ...(sessionTable === undefined ? {} : { actions: sessionTable }),
        })
        applyProjections()
      } catch (error) {
        // A failure learned against the PREVIOUS connection generation must not
        // paint the new one (its bases may be fine). An abort is a deliberate
        // cancellation (immediate refresh/action/reset), never a failure.
        if (generation !== baseGeneration) return
        if (controller?.signal.aborted === true) return
        if (requestedWait > 0) waitSupported = false
        const runtimeError = error instanceof RuntimeCallError ? error : new RuntimeCallError('error', String(error))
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
        if (!disposed) void refreshAll({ silent: true })
      }
    }
  }

  /**
   * One PER-SERVER pass: the host projects the requested server and the store
   * MERGES those entries into the current map. No loading flip and no failure
   * snapshot: a failure rejects with its RuntimeCallError and leaves the global
   * snapshot exactly as it was, so the asking detail can render its own error.
   * The budget is applied by the caller ({@link startSession} or a direct call).
   */
  async function refreshServerPass(server: string, signal?: AbortSignal): Promise<void> {
    const running = serverInFlight.get(server)
    if (running !== undefined) return running
    const generation = baseGeneration
    const run = (async () => {
      // The DEDUPED promise must itself be bounded: a caller's budget may fire
      // first (reset/abandon), but the shared pass must settle so a later caller
      // never joins a request that already lost its waiter.
      const value = await withBudget(
        budgets.status,
        (innerSignal) =>
          call<RuntimeStatusView>(RUNTIME_STATUS_PATH + '?server=' + encodeURIComponent(server), {
            signal: innerSignal,
          }),
        signal,
      )
      if (generation !== baseGeneration) return
      recordProjection(value, false)
      const servers: Record<string, RuntimeServerView> = { ...snapshot.servers }
      for (const entry of value.servers) {
        const row = projectServerRow(entry)
        if (row !== undefined) servers[row.name] = row
      }
      publish({
        ...snapshot,
        phase: snapshot.phase === 'loading' ? 'ready' : snapshot.phase,
        at: value.at,
        servers,
      })
      applyProjections()
    })()
    serverInFlight.set(server, run)
    try {
      await run
    } finally {
      if (serverInFlight.get(server) === run) serverInFlight.delete(server)
    }
  }

  /**
   * Remember the additive host evidence of one status answer. A per-server view
   * carries no chain (full views only), so it must not ERASE the chain health
   * learned by the last full pass.
   */
  function recordProjection(value: RuntimeStatusView, full: boolean): void {
    if (full) latestChain = projectChain(value.chain)
    for (const entry of value.servers) {
      const row = projectServerRow(entry)
      if (row === undefined) continue
      hostProjections.set(row.name, {
        at: value.at,
        ...(row.actions === undefined ? {} : { actions: row.actions }),
        ...(row.lastAction === undefined ? {} : { lastAction: row.lastAction }),
      })
    }
  }

  /**
   * Upgrade every timed-out mutating session whose exact action id now appears
   * in the host journal (a later status pass can prove the lost reply). Only an
   * exact id match patches: an absent/mismatched journal never claims terminal.
   */
  function applyProjections(): void {
    for (const lanes of sessionRecords.values()) {
      for (const record of lanes.values()) {
        if (record.state !== 'timed-out') continue
        if (record.lane !== 'control' && record.lane !== 'oauth') continue
        const hostAction = hostActionOf(hostProjections.get(record.server), record.actionId ?? record.id)
        if (hostAction === undefined) continue
        if (hostAction.state === 'queued' || hostAction.state === 'running') {
          patchSession(record, { hostState: hostAction.state })
          continue
        }
        patchSession(
          record,
          hostAction.state === 'settled'
            ? {
                state: 'reconciled',
                hostState: 'settled',
                code: hostAction.code,
                likely: undefined,
                ...(hostAction.phase === undefined ? {} : { phase: hostAction.phase }),
              }
            : {
                state: 'reconciled',
                hostState: 'failed',
                ...(hostAction.code === undefined ? {} : { code: hostAction.code }),
              },
        )
      }
    }
  }

  /** Refresh the runtime status (see {@link RuntimeStore.refresh}). */
  async function refresh(refreshOptions?: RuntimeRefreshOptions): Promise<void> {
    if (refreshOptions?.silent !== true) {
      // Explicit refresh re-arms discovery + dead bases (see call()).
      discoveryAttempts = 0
      deadBases.clear()
    }
    const server = refreshOptions?.server
    if (typeof server === 'string') return refreshServer(server)
    return refreshAll(refreshOptions)
  }

  /** One per-server pass through the 'refresh' session lane (single-flight). */
  function refreshServer(server: string): Promise<void> {
    return startSession<void>({
      server,
      lane: 'refresh',
      action: 'refresh',
      budgetMs: budgets.status,
      run: ({ signal }) => refreshServerPass(server, signal),
    })
  }

  /** The current host view of one server as a session baseline. */
  function baselineOf(server: string): SessionBaseline {
    const view = Object.hasOwn(snapshot.servers, server) ? snapshot.servers[server] : undefined
    return {
      phase: view?.phase,
      connectedAt: view?.connectedAt,
      syncedAt: view?.syncedAt,
      authorizationId: view?.authorization?.id,
    }
  }

  function sessionRecordOf(server: string, lane: RuntimeActionLane): SessionRecord | undefined {
    return sessionRecords.get(server)?.get(lane)
  }

  /** Freeze one mutable record into the published (read-only) view. */
  function freezeSession(record: SessionRecord): RuntimeActionSessionView {
    return {
      id: record.id,
      lane: record.lane,
      action: record.action,
      server: record.server,
      attempt: record.attempt,
      state: record.state,
      startedAt: record.startedAt,
      deadlineAt: record.deadlineAt,
      ...(record.settledAt === undefined ? {} : { settledAt: record.settledAt }),
      ...(record.code === undefined ? {} : { code: record.code }),
      ...(record.reason === undefined ? {} : { reason: record.reason }),
      ...(record.likely === undefined ? {} : { likely: record.likely }),
      ...(record.actionId === undefined ? {} : { actionId: record.actionId }),
      ...(record.outcome === undefined ? {} : { outcome: record.outcome }),
      ...(record.phase === undefined ? {} : { phase: record.phase }),
      ...(record.hostState === undefined ? {} : { hostState: record.hostState }),
      ...(record.attemptId === undefined ? {} : { attemptId: record.attemptId }),
    }
  }

  /** Publish the frozen session table if it actually changed. */
  function publishSessions(): void {
    const table: Record<string, ServerActionSessions> = {}
    let any = false
    for (const [server, lanes] of sessionRecords) {
      const row: Partial<Record<RuntimeActionLane, RuntimeActionSessionView>> = {}
      for (const [lane, record] of lanes) {
        row[lane] = freezeSession(record)
        any = true
      }
      table[server] = row
    }
    const next = any ? (table as RuntimeActionSessions) : undefined
    const unchanged =
      (next === undefined && sessionTable === undefined) ||
      (next !== undefined &&
        sessionTable !== undefined &&
        Object.keys(next).length === Object.keys(sessionTable).length &&
        Object.keys(next).every((server) => {
          const left = next[server]
          const right = sessionTable?.[server]
          if (left === undefined || right === undefined) return left === right
          const lanes: readonly RuntimeActionLane[] = ['control', 'test', 'oauth', 'tools', 'refresh']
          return lanes.every((lane) => sessionViewsEqual(left[lane], right[lane]))
        }))
    sessionTable = next
    if (disposed || unchanged) return
    publish({ ...snapshot, actions: sessionTable })
  }

  /** Apply one patch to a session record (only while it is still current). */
  function patchSession(record: SessionRecord, patch: Partial<SessionRecord>): void {
    if (sessionRecordOf(record.server, record.lane) !== record) return
    Object.assign(record, patch)
    if (record.state !== 'sent') record.promise = undefined
    publishSessions()
  }

  /** Move one sent session to a terminal state. */
  function completeSession(record: SessionRecord, patch: Partial<SessionRecord>): void {
    if (record.state !== 'sent') return
    patchSession(record, { ...patch, settledAt: clock() })
  }

  /** Find the host action view whose id matches this session, if any. */
  function hostActionOf(
    projection: HostProjection | undefined,
    actionId: string | undefined,
  ): ProjectedActionView | undefined {
    if (projection === undefined || actionId === undefined) return undefined
    if (projection.lastAction?.id === actionId) return projection.lastAction
    return projection.actions?.find((action) => action.id === actionId)
  }

  /**
   * Reconcile one timed-out session against ONE per-server status pass: exact
   * host evidence (the echoed actionId in lastAction/actions) wins; otherwise a
   * bounded chain/job match marks the session as still running, and a legacy
   * host (no journal at all) degrades to a relative "likely" hint. The session
   * never claims a terminal host state from a heuristic.
   */
  async function reconcileSession(record: SessionRecord, baseline: SessionBaseline): Promise<void> {
    if (sessionRecordOf(record.server, record.lane) !== record || record.state !== 'timed-out') return
    // Full pass first: it carries the scheduler chain and the per-server
    // `lastAction` echo (and joins the post-action refresh already in flight), so
    // an exact match can prove the lost reply without a second request. A
    // failure folds into the snapshot and leaves the session unknown.
    try {
      await refreshAll({ silent: true })
    } catch {
      /* keep the session unknown */
    }
    if (sessionRecordOf(record.server, record.lane) !== record || record.state !== 'timed-out') return
    // Then the per-server view: only it carries the bounded `actions` ring the
    // not-reached classification needs.
    try {
      await refreshServerPass(record.server)
    } catch {
      /* keep the session unknown */
    }
    if (sessionRecordOf(record.server, record.lane) !== record || record.state !== 'timed-out') return
    const projection = hostProjections.get(record.server)
    const hostAction = hostActionOf(projection, record.actionId ?? record.id)
    if (hostAction !== undefined) {
      if (hostAction.state === 'queued' || hostAction.state === 'running') {
        patchSession(record, { hostState: hostAction.state })
        return
      }
      if (hostAction.state === 'settled') {
        patchSession(record, {
          state: 'reconciled',
          hostState: 'settled',
          code: hostAction.code,
          likely: undefined,
          ...(hostAction.phase === undefined ? {} : { phase: hostAction.phase }),
        })
        return
      }
      patchSession(record, {
        state: 'reconciled',
        hostState: 'failed',
        ...(hostAction.code === undefined ? {} : { code: hostAction.code }),
      })
      return
    }
    // Chain health is independent evidence: a running job that carries this
    // action id means the host is still executing it (never a lost request).
    const running = latestChain?.running.find(
      (job) => job.server === record.server && job.actionId === (record.actionId ?? record.id),
    )
    if (running !== undefined) {
      patchSession(record, { hostState: 'running' })
      return
    }
    const journaled = projection !== undefined && (projection.actions !== undefined || projection.lastAction !== undefined)
    if (journaled) {
      // A not-full ring carries every action the host journaled for this
      // server, so an absent id means the request never reached the journal.
      if (projection?.actions !== undefined && projection.actions.length < ACTION_RING_CAP) {
        patchSession(record, { likely: 'not-reached' })
      }
      return
    }
    const likely = guessLikelihood(record.action, baseline, snapshot.servers[record.server])
    if (likely !== undefined) patchSession(record, { likely })
  }

  /**
   * Start one single-flight session. A second dispatch in the same lane joins
   * the sent session instead of delivering a second request. A manual retry of
   * a timed-out session reuses its action id so the host can join/replay the
   * journaled action (at-most-once within the host's bounded journal).
   */
  function startSession<T>(request: StartSessionOptions<T>): Promise<T> {
    const existing = sessionRecordOf(request.server, request.lane)
    if (existing !== undefined && existing.state === 'sent') {
      return (existing.promise ?? Promise.resolve(undefined as T)) as Promise<T>
    }
    const attempt = (existing?.attempt ?? 0) + 1
    const reuse =
      existing !== undefined &&
      existing.state === 'timed-out' &&
      existing.action === request.action &&
      (request.action !== 'cancel-authorization' || existing.attemptId === request.attemptId)
    const id = reuse && existing !== undefined ? existing.id : mintActionId()
    const startedAt = clock()
    const record: SessionRecord = {
      id,
      lane: request.lane,
      action: request.action,
      server: request.server,
      attempt,
      state: 'sent',
      startedAt,
      deadlineAt: startedAt + Math.max(1, request.budgetMs),
      actionId: id,
      ...(request.attemptId === undefined ? {} : { attemptId: request.attemptId }),
    }
    const baseline = baselineOf(request.server)
    const promise = (async (): Promise<T> => {
      try {
        const value = await withBudget(request.budgetMs, (signal) =>
          request.run({ actionId: id, attemptId: request.attemptId, signal }),
        )
        const result = value as { actionId?: unknown; outcome?: unknown; phase?: unknown }
        completeSession(record, {
          state: 'settled',
          actionId:
            typeof result?.actionId === 'string' && ACTION_ID_PATTERN.test(result.actionId) ? result.actionId : id,
          ...(result?.outcome === 'settled' || result?.outcome === 'replayed' ? { outcome: result.outcome } : {}),
          ...(typeof result?.phase === 'string' && HOST_PHASES.has(result.phase)
            ? { phase: result.phase as RuntimePhase }
            : {}),
        })
        return value
      } catch (error) {
        const failure = asRuntimeCallError(error)
        const kind = classifyCallFailure(failure)
        if (kind === 'unknown') {
          const timeoutReason: RuntimeActionTimeoutReason | undefined =
            failure.reason === 'budget' || failure.reason === 'reset' || failure.reason === 'dispose'
              ? failure.reason
              : undefined
          completeSession(record, {
            state: 'timed-out',
            code: failure.code,
            ...(timeoutReason === undefined ? {} : { reason: timeoutReason }),
          })
          // Only mutating server actions have a host-side outcome worth
          // reconciling; a read-only lane (test/tools/refresh) can be retried.
          if (request.lane === 'control' || request.lane === 'oauth') {
            void reconcileSession(record, baseline)
          }
        } else {
          completeSession(record, {
            state: 'failed',
            // A never-mounted route is a fixed `unavailable`; a business refusal
            // keeps its wire code.
            code: kind === 'unreachable' ? 'unavailable' : failure.code,
          })
        }
        throw error
      }
    })()
    record.promise = promise
    let lanes = sessionRecords.get(request.server)
    if (lanes === undefined) {
      lanes = new Map()
      sessionRecords.set(request.server, lanes)
    }
    lanes.set(request.lane, record)
    publishSessions()
    if (record.state !== 'sent') record.promise = undefined
    return promise
  }

  /** One bounded logical request: race the work against the local deadline. */
  async function withBudget<T>(
    budgetMs: number,
    run: (signal: AbortSignal) => Promise<T>,
    external?: AbortSignal,
  ): Promise<T> {
    const budget = Math.max(1, Math.floor(budgetMs))
    const call_: ActiveCall = {
      controller: new AbortController(),
      reason: 'budget',
      aborted: false,
      deadlineAt: clock() + budget,
    }
    activeCalls.add(call_)
    let settled = false
    let detachExternal: (() => void) | undefined
    try {
      return await new Promise<T>((resolve, reject) => {
        const finish = (complete: () => void): void => {
          if (settled) return
          settled = true
          if (call_.timer !== undefined) clearTimeout(call_.timer)
          complete()
        }
        const expire = (): void => {
          finish(() => {
            abortActive(call_, call_.reason)
            reject(new RuntimeCallError('timeout', TIMEOUT_MESSAGE, { status: 504, reason: call_.reason }))
          })
        }
        call_.expire = expire
        call_.timer = setTimeout(expire, budget)
        call_.timer.unref?.()
        if (external !== undefined) {
          const onExternalAbort = (): void => {
            abortActive(call_, 'wait-superseded')
            expire()
          }
          if (external.aborted) onExternalAbort()
          else {
            external.addEventListener('abort', onExternalAbort, { once: true })
            detachExternal = () => external.removeEventListener('abort', onExternalAbort)
          }
        }
        run(call_.controller.signal).then(
          (value) => finish(() => resolve(value)),
          (error: unknown) =>
            finish(() => {
              if (call_.aborted) {
                reject(new RuntimeCallError('timeout', TIMEOUT_MESSAGE, { status: 504, reason: call_.reason }))
              } else {
                reject(error)
              }
            }),
        )
      })
    } finally {
      activeCalls.delete(call_)
      detachExternal?.()
      if (call_.timer !== undefined) clearTimeout(call_.timer)
    }
  }

  /** Abort one bounded call (budget expiry, reset or dispose). */
  function abortActive(call_: ActiveCall, reason: RuntimeCallAbortReason): void {
    if (call_.aborted) return
    call_.aborted = true
    call_.reason = reason
    try {
      call_.controller.abort()
    } catch {
      /* already aborted */
    }
  }

  /** Fire every deadline that elapsed while a hidden tab throttled its timers. */
  function sweepDeadlines(): void {
    const at = clock()
    for (const call_ of [...activeCalls]) {
      if (at >= call_.deadlineAt) call_.expire?.()
    }
  }

  // Hidden-tab timer throttling must not stretch a budget: re-check every
  // deadline when the page becomes visible again. Bounded to the store's life.
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    const listener = (): void => {
      if (document.visibilityState === 'visible') sweepDeadlines()
    }
    document.addEventListener('visibilitychange', listener)
    detachVisibility = () => document.removeEventListener('visibilitychange', listener)
  }

  /**
   * The ONE action funnel: POST the action body (with the client idempotency
   * key), then refresh silently in `finally` (a fixed refusal can still change
   * host state — e.g. the cleanup guard or an attempt teardown). The POST itself
   * is never re-delivered: call() only falls through on an origin-level
   * route-missing 404.
   */
  async function callAction<T>(body: RuntimeActionRequest, actionId: string, signal: AbortSignal): Promise<T> {
    try {
      return await call<T>(RUNTIME_ACTION_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, actionId }),
        signal,
      })
    } finally {
      if (!disposed) void refresh({ silent: true })
    }
  }

  /** Drop every remembered base and re-arm discovery (see RuntimeStore.resetBases). */
  function resetBases(): void {
    baseGeneration += 1
    discoveryInFlight = undefined
    discoveryAbort?.abort()
    discoveryAbort = undefined
    waitAbort?.abort()
    waitAbort = undefined
    waitSupported = true
    serverInFlight.clear()
    fullInFlight = undefined
    deadBases.clear()
    recoveredBase = undefined
    pinnedBase = undefined
    discoveryAttempts = 0
    hasBase = false
    basePath = undefined
    hostProjections.clear()
    latestChain = undefined
    // Every in-flight request belongs to the previous connection generation:
    // abort it AND force-settle the caller (a request may ignore its signal).
    for (const call_ of [...activeCalls]) {
      abortActive(call_, 'reset')
      call_.expire?.()
    }
    for (const lanes of sessionRecords.values()) {
      for (const record of lanes.values()) {
        if (record.state === 'sent') {
          completeSession(record, { state: 'timed-out', code: 'timeout', reason: 'reset' })
        }
      }
    }
  }

  /** Fiber-owned teardown: abort in-flight work, clear timers and listeners. */
  function dispose(): void {
    if (disposed) return
    disposed = true
    for (const call_ of [...activeCalls]) {
      abortActive(call_, 'dispose')
      call_.expire?.()
    }
    activeCalls.clear()
    for (const lanes of sessionRecords.values()) {
      for (const record of lanes.values()) {
        if (record.state === 'sent') {
          record.state = 'timed-out'
          record.reason = 'dispose'
          record.promise = undefined
        }
      }
    }
    sessionRecords.clear()
    sessionTable = undefined
    hostProjections.clear()
    latestChain = undefined
    waitAbort?.abort()
    waitAbort = undefined
    discoveryInFlight = undefined
    discoveryAbort?.abort()
    discoveryAbort = undefined
    detachVisibility?.()
    detachVisibility = undefined
    // The fiber is being torn down: drop the terminal session table from the
    // snapshot without notifying (the listeners are released below).
    snapshot = { ...snapshot, actions: undefined }
    listeners.clear()
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    refresh,
    resetBases,
    dispose,
    act(name, action) {
      return startSession<RuntimeActionResult>({
        server: name,
        lane: 'control',
        action,
        budgetMs: budgets.action,
        run: ({ actionId, signal }) =>
          callAction<RuntimeActionResult>({ action, server: name }, actionId, signal),
      })
    },
    test(name, probe) {
      return startSession<RuntimeTestResult>({
        server: name,
        lane: 'test',
        action: 'test',
        budgetMs: budgets.test,
        run: ({ actionId, signal }) =>
          callAction<RuntimeTestResult>(
            { action: 'test', server: name, ...(probe === undefined ? {} : { probe }) },
            actionId,
            signal,
          ),
      })
    },
    authorize(name) {
      return startSession<RuntimeAuthorizeResult>({
        server: name,
        lane: 'oauth',
        action: 'authorize',
        budgetMs: budgets.authorize,
        run: ({ actionId, signal }) =>
          callAction<RuntimeAuthorizeResult>({ action: 'authorize', server: name }, actionId, signal),
      })
    },
    cancelAuthorization(name, attemptId) {
      return startSession<RuntimeActionResult>({
        server: name,
        lane: 'oauth',
        action: 'cancel-authorization',
        attemptId,
        budgetMs: budgets.action,
        run: ({ actionId, attemptId: cancelId, signal }) =>
          callAction<RuntimeActionResult>(
            { action: 'cancel-authorization', server: name, attemptId: cancelId as string },
            actionId,
            signal,
          ),
      })
    },
    signOut(name) {
      return startSession<RuntimeActionResult>({
        server: name,
        lane: 'oauth',
        action: 'sign-out',
        budgetMs: budgets.action,
        run: ({ actionId, signal }) =>
          callAction<RuntimeActionResult>({ action: 'sign-out', server: name }, actionId, signal),
      })
    },
    tools(name) {
      return startSession<ToolListView>({
        server: name,
        lane: 'tools',
        action: 'tools',
        budgetMs: budgets.tools,
        // Read-only user-visible Retry: re-arm dead bases (see call()).
        run: ({ signal }) =>
          call<ToolListView>(RUNTIME_TOOLS_PATH + '?server=' + encodeURIComponent(name), { signal }, true),
      })
    },
    async scanImports() {
      if (disposed) return { ok: false, code: 'unavailable' }
      try {
        const value = await withBudget(budgets.scan, (signal) => callScanRoute(signal))
        return { ok: true, value }
      } catch (error) {
        return { ok: false, code: scanFailureCode(error) }
      }
    },
    onCredentialRecordUpdated(key) {
      if (typeof key !== 'string' || !key.startsWith(MCP_CLIENT_KEY_PREFIX)) return
      // No key -> server map exists in the browser (the host key is a hash): one
      // full silent pass is the cheap, total refresh; the in-flight dedupe
      // coalesces a burst of record updates.
      if (!disposed) void refresh({ silent: true })
    },
  }
}
