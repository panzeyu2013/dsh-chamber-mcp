/**
 * Wire contract between the host half (routes / manager projection) and the
 * browser half of the mcp-scope settings namespace.
 *
 * **Zero imports — on purpose.** The browser bundle may only require react, so
 * every module reachable from `src/client/index.ts` must have no runtime
 * dependency (in particular no `@deepseek-ai/*` value import and no
 * `node:crypto`). This file is the single declaration of the four route
 * payloads and the runtime vocabulary; the host half imports it for typing and
 * the browser half re-exports the types, so the two halves cannot drift.
 *
 * Boundary rules:
 * - only fixed enums/codes and bounded sanitized display text (tool
 *   descriptions / probe `serverInfo`) cross the wire — never upstream
 *   diagnostic text, tokens, grants or credential values (upstream errors can
 *   embed secrets);
 * - the additive import route (`GET /api/mcp-scope.imports`) carries one
 *   explicitly bounded exception: `workspaceIds`, the allowlisted
 *   `ImportDefinitionView` (trimmed command/URL, already-validated args, raw
 *   Claude project cwd, or http(s) URL with no query/userinfo/fragment) and
 *   sanitized bounded display `path`/name/project; blocked items never carry
 *   a definition and item ids are bounded hashes;
 * - every payload is plain JSON (numbers, strings, booleans, arrays, objects);
 * - additive evolution only: a new phase/code is an explicit member here, so
 *   the host projection and the browser switch stay exhaustive at compile time.
 *
 * @module
 */

/** Exact Fetch path of the runtime status route (host route + browser runtime). */
export const MCP_SCOPE_STATUS_PATH = '/api/mcp-scope.status'

/** Exact Fetch path of the runtime action route (connect/disconnect/restart/test/OAuth). */
export const MCP_SCOPE_ACTION_PATH = '/api/mcp-scope.action'

/** Exact Fetch path of the per-server tool-list route. */
export const MCP_SCOPE_TOOLS_PATH = '/api/mcp-scope.tools'

/**
 * Credential-record namespace owned by this plugin: every stored record key
 * starts with this prefix. The browser uses it only to filter the
 * `credentials/record-updated` notification (it cannot derive the host's
 * hashed per-server key).
 */
export const MCP_CLIENT_KEY_PREFIX = 'mcp-client/'

/**
 * Frozen runtime phase vocabulary published on the status wire.
 *
 * `failed` always carries a fixed {@link RuntimeErrorCode} in
 * {@link ServerRuntimeView.error} — never a message copied from upstream.
 */
export type RuntimePhase =
  | 'connected'
  | 'connecting'
  | 'reconnecting'
  | 'waiting-credentials'
  | 'waiting-authorization'
  | 'failed'
  | 'stopped'
  | 'disabled'
  | 'unknown'

/**
 * Fixed failure codes of the runtime wire. These are the only failure
 * identities the browser ever sees; the host maps upstream text/records onto
 * this enum and drops everything else.
 */
export type RuntimeErrorCode =
  | 'gave-up'
  | 'reconnect-disabled'
  | 'generation-stuck'
  | 'forbidden'
  | 'timeout'
  | 'spawn-failed'
  | 'protocol'
  | 'connection-failed'
  | 'load'
  | 'cleanup'
  | 'conflict'
  | 'config'
  | 'seam'
  | 'invalid-credential'

/** Why a passive OAuth connection awaits explicit authorization (5 fixed reasons). */
export type RuntimeAuthorizationReason = 'missing' | 'expired' | 'binding' | 'rejected' | 'scope'

/** Observable phases of one browser authorization attempt (token-free by construction). */
export type RuntimeAuthorizationPhase =
  | 'starting'
  | 'waiting-browser'
  | 'exchanging'
  | 'committing'
  | 'authorized'
  | 'cancelled'
  | 'failed'

/**
 * Fixed failure identity of a `failed` attempt: `timeout` (the through-browser
 * deadline elapsed), `cleanup` (attempt cleanup did not confirm), `rejected`
 * (the server or authorization server refused the attempt) and `failed`
 * (anything else). Upstream failure text is whitelisted onto this enum and is
 * NEVER forwarded.
 */
export type RuntimeAuthorizationFailure = 'timeout' | 'cleanup' | 'rejected' | 'failed'

/**
 * Token-free authorization attempt view: identity + phase + (while
 * `waiting-browser`) the authorization page URL + (while `failed`) the fixed
 * failure identity. No `lastError` text ever crosses the wire — `failure` is
 * the additive fixed identity (0.2.6 line); the current detail renders the
 * generic rejected status, while the status comparator consumes the field.
 */
export interface RuntimeAuthorizationView {
  /** Opaque attempt identity used by cancel-authorization (never echoed in errors). */
  readonly id: string
  /** Current attempt phase. */
  readonly phase: RuntimeAuthorizationPhase
  /** Authorization page to open; present only while `phase === 'waiting-browser'`. */
  readonly authorizationUrl?: string
  /** Fixed failure identity; present only while `phase === 'failed'` (reserved UI detail). */
  readonly failure?: RuntimeAuthorizationFailure
}

/** One server's capped runtime view (never carries credential material or upstream text). */
export interface ServerRuntimeView {
  /** Configured server name. */
  readonly name: string
  /** Frozen wire phase. */
  readonly phase: RuntimePhase
  /**
   * Whether the server is still named by the live settings document. A retained
   * row with `configured: false` is a cleanup-pending record removed from the
   * document but kept on screen until its teardown is confirmed.
   */
  readonly configured: boolean
  /** Tool count of the live generation (catalog size for on-demand servers). */
  readonly toolCount: number
  /** Consecutive failed attempts in the current outage (0 outside connecting/reconnecting). */
  readonly attempts: number
  /** Attempt budget per outage from the resolved reconnect policy. */
  readonly maxAttempts: number
  /** Epoch milliseconds when the next reconnect attempt fires (reconnecting only). */
  readonly nextRetryAt?: number
  /** Epoch milliseconds when connect + initial tool sync completed (connected only). */
  readonly connectedAt?: number
  /** Epoch milliseconds when the last capture generation was published (host-sourced). */
  readonly syncedAt?: number
  /** Why authorization is required (waiting-authorization only). */
  readonly authReason?: RuntimeAuthorizationReason
  /** Current/last token-free authorization attempt view. */
  readonly authorization?: RuntimeAuthorizationView
  /** Fixed failure identity (failed only). */
  readonly error?: RuntimeErrorView
  /** Most recent action recorded for this server (additive; present once an action was seen). */
  readonly lastAction?: RuntimeActionView
  /**
   * Bounded newest-first action ring for this server (additive, `?server=` views
   * only; capped at eight entries). Full views carry `lastAction` instead to
   * keep the payload bounded.
   */
  readonly actions?: readonly RuntimeActionView[]
}

/** Fixed failure identity of one runtime phase. */
export interface RuntimeErrorView {
  readonly code: RuntimeErrorCode
}

/** Read-only view of the official manager plane (never carries upstream text). */
export type HostPlaneReason = 'absent' | 'error'

/** One official-plane server, projected onto the fixed runtime vocabulary. */
export interface HostServerView {
  readonly name: string
  readonly configured: boolean
  readonly phase: RuntimePhase
  readonly toolCount?: number
  readonly attempts?: number
  readonly maxAttempts?: number
  readonly nextRetryAt?: number
  readonly connectedAt?: number
  readonly authReason?: RuntimeAuthorizationReason
  readonly authorizationPhase?: RuntimeAuthorizationPhase
  readonly error?: RuntimeErrorView
}

/** Read-only official-plane fleet view (cap 200 rows). */
export interface HostFleetView {
  readonly v: 1
  readonly at: number
  readonly available: boolean
  readonly reason?: HostPlaneReason
  readonly servers: readonly HostServerView[]
  readonly truncated: boolean
  readonly total: number
}

/** Whole-document runtime status response (`v` is the wire version). */
export interface RuntimeStatusView {
  readonly v: 1
  /** Epoch milliseconds the snapshot was produced. */
  readonly at: number
  readonly servers: readonly ServerRuntimeView[]
  /** Official-plane ledger; present on full views only, never on `?server=`. */
  readonly host?: HostFleetView
  /** Set when the response was produced by a wait request (long-poll). */
  readonly waited?: boolean
  /** Additive scheduler health (full views only). */
  readonly chain?: RuntimeChainView
}

/** One capped tool identity (eager definitions or nothing for a catalog-only view). */
export interface RuntimeToolEntry {
  /** Model-facing name (the upstream public name; the raw MCP name is not on the wire). */
  readonly publicName: string
  /** Sanitized first-line description, capped for the wire. */
  readonly description: string
}

/**
 * Tool-list response mode: `definitions` lists the eager generation;
 * `catalog` marks an on-demand server whose definitions live behind the
 * loader (the entry list is empty, `total` carries the offered count).
 */
export type ToolListMode = 'definitions' | 'catalog'

/** Capped tool-list response for one server. */
export interface ToolListView {
  readonly mode: ToolListMode
  readonly tools: readonly RuntimeToolEntry[]
  /** Whether the response hit the wire entry cap. */
  readonly truncated: boolean
  /** Total committed tool count (>= tools.length when truncated). */
  readonly total: number
}

/** Probe options accepted by the `test` action (fixed bounds; absent = upstream defaults). */
export interface RuntimeProbeOptions {
  readonly timeoutMs?: number
  readonly maxPages?: number
  readonly maxToolNames?: number
  /** Open a fresh client even when the row is already connected (our test semantic; upstream probe is always fresh). */
  readonly fresh?: boolean
}

/** Sanitised server identity reported by a successful probe. */
export interface RuntimeProbeInfo {
  readonly name: string
  readonly version: string
}

/** Phase a probe failure is attributed to. */
type RuntimeTestStage = 'connect' | 'list'

/** Fixed probe failure codes (never the upstream message). */
export type RuntimeTestCode = RuntimeErrorCode | 'oauth-required' | 'internal'

/** Result of one manual connection test (probe). */
export interface RuntimeTestResult {
  readonly ok: boolean
  /** Advertised tool count when the probe succeeded. */
  readonly toolCount?: number
  /** Whether the advertised tool list was longer than the probe's return cap. */
  readonly truncated?: boolean
  /** Stage the failure was raised in (failed probes only). */
  readonly stage?: RuntimeTestStage
  /** Fixed failure identity (failed probes only). */
  readonly code?: RuntimeTestCode
  /** Wall-clock duration of the probe (success or failure). */
  readonly durationMs?: number
  /**
   * Sanitised server identity (success only): bounded 64 chars, control/bidi
   * characters stripped. This is the only peer-derived free text on the wire;
   * it never carries credentials, URLs, raw tool names or upstream errors.
   */
  readonly serverInfo?: RuntimeProbeInfo
}

/** Runtime phase after a successful action (the post-action projected state). */
export interface RuntimeActionResult {
  readonly name: string
  readonly phase: RuntimePhase
  /** Opaque action identity echoed when the host journaled the action (additive). */
  readonly actionId?: string
  /** Whether the result came from this execution or a replayed journal entry (additive). */
  readonly outcome?: 'settled' | 'replayed'
}

/** Result of one authorize action: the attempt view the browser opens without polling. */
export interface RuntimeAuthorizeResult extends RuntimeActionResult {
  /** Present while the attempt is still observable (starting/waiting-browser/…). */
  readonly authorization?: RuntimeAuthorizationView
}

/** The seven fixed runtime actions. */
export type RuntimeActionKind =
  | 'connect'
  | 'disconnect'
  | 'restart'
  | 'test'
  | 'authorize'
  | 'cancel-authorization'
  | 'sign-out'

/** One action request body (POST {@link MCP_SCOPE_ACTION_PATH}). */
export interface RuntimeActionRequest {
  readonly action: RuntimeActionKind
  /** Configured server name (validated against the name contract by the host). */
  readonly server: string
  /** Opaque attempt identity, required only for `cancel-authorization` (never echoed). */
  readonly attemptId?: string
  /** Optional probe budget/caps, accepted only for `test` (never upstream text). */
  readonly probe?: RuntimeProbeOptions
  /**
   * Optional client-minted opaque idempotency key (`[A-Za-z0-9-]{1,64}`). The
   * host binds it to (server, action, definition fingerprint) and joins/replays
   * the same action instead of executing it twice (at-most-once per process
   * within the bounded journal). Additive: an old host ignores it. The `host-`
   * prefix is RESERVED for host-minted ids: a client-supplied `host-` id is a
   * fixed 400. A queued/retried/joined action whose bound definition changed
   * answers the additive 409 `stale` code (retry with a fresh id).
   */
  readonly actionId?: string
}

/** Lifecycle state of one runtime action (additive, wire v1). */
export type RuntimeActionState = 'queued' | 'running' | 'settled' | 'failed'

/**
 * One action's bounded progress view (additive). Records only fixed enums,
 * numbers and ids: no upstream text, no credential material, no URLs.
 */
export interface RuntimeActionView {
  /** Opaque action identity (host echo of the client key or a host-minted id). */
  readonly id: string
  readonly action: RuntimeActionKind
  readonly state: RuntimeActionState
  /** Post-action projected phase (settled/failed only). */
  readonly phase?: RuntimePhase
  /** Fixed business failure code (failed only). */
  readonly code?: RuntimeActionErrorCode
  readonly startedAt?: number
  readonly settledAt?: number
  readonly durationMs?: number
  /** The HTTP waiter left while the action may still be running (not a cancel). */
  readonly abandonedAt?: number
}

/** One running scheduler job in the additive chain-health projection. */
export interface RuntimeChainJobView {
  readonly kind: 'action' | 'reconcile'
  readonly server?: string
  readonly action?: RuntimeActionKind
  readonly actionId?: string
  readonly elapsedMs: number
}

/** Additive scheduler health projection (fixed numbers only). */
export interface RuntimeChainView {
  readonly queued: number
  /** Age of the oldest queued job; absent while `queued === 0`. */
  readonly oldestQueuedAgeMs?: number
  /** Currently running jobs (capped at eight). */
  readonly running: readonly RuntimeChainJobView[]
  /** True when at least one running job exceeded the slow-job threshold. */
  readonly blocked: boolean
}

/**
 * Fixed business failure codes of a runtime action. The route layer maps them
 * to HTTP statuses; the browser never parses the accompanying message beyond
 * a host-fixed fallback. `stale` is the ADDITIVE code of a queued action whose
 * bound definition changed before it ran (retry with a fresh action id; it is
 * deliberately not the same-name `conflict`).
 */
export type RuntimeActionErrorCode =
  | 'bad-request'
  | 'not-found'
  | 'not-connected'
  | 'disabled'
  | 'conflict'
  | 'stale'
  | 'cleanup'
  | 'load'
  | 'config'
  | 'oauth-not-configured'
  | 'oauth-unavailable'
  | 'oauth-busy'
  | 'oauth-required'
  | 'oauth-failed'
  | 'oauth-cleanup'
  | 'timeout'
  | 'internal'

/**
 * Closed-enumeration tables for the phase / attempt / reason / kind / state
 * vocabularies. Every member of those unions has an entry here, so adding one
 * without updating its table is a compile error (the browser validates with
 * `Object.keys(...)`). Runtime ERROR codes are deliberately NOT table-driven:
 * the wire keeps them as a closed union for the host, while an unknown code
 * degrades to a generic action-failure copy in the browser.
 */
export const RUNTIME_PHASES = {
  connected: true,
  connecting: true,
  reconnecting: true,
  'waiting-credentials': true,
  'waiting-authorization': true,
  failed: true,
  stopped: true,
  disabled: true,
  unknown: true,
} satisfies Record<RuntimePhase, true>

export const RUNTIME_AUTHORIZATION_PHASES = {
  starting: true,
  'waiting-browser': true,
  exchanging: true,
  committing: true,
  authorized: true,
  cancelled: true,
  failed: true,
} satisfies Record<RuntimeAuthorizationPhase, true>

export const RUNTIME_AUTHORIZATION_REASONS = {
  missing: true,
  expired: true,
  binding: true,
  rejected: true,
  scope: true,
} satisfies Record<RuntimeAuthorizationReason, true>

export const RUNTIME_ACTION_KINDS = {
  connect: true,
  disconnect: true,
  restart: true,
  test: true,
  authorize: true,
  'cancel-authorization': true,
  'sign-out': true,
} satisfies Record<RuntimeActionKind, true>

export const RUNTIME_ACTION_STATES = {
  queued: true,
  running: true,
  settled: true,
  failed: true,
} satisfies Record<RuntimeActionState, true>

export const RUNTIME_CHAIN_JOB_KINDS = {
  action: true,
  reconcile: true,
} satisfies Record<RuntimeChainJobView['kind'], true>

/** Exact Fetch path of the additive read-only MCP config scan route. */
export const MCP_SCOPE_IMPORTS_PATH = '/api/mcp-scope.imports'

/** Ordered user-level configuration sources for host scans. */
export const IMPORT_SOURCE_KINDS = [
  'codex', 'claude-code', 'kimi-code', 'zcode', 'antigravity', 'cursor', 'vscode', 'opencode',
] as const
export type ImportSourceKind = typeof IMPORT_SOURCE_KINDS[number]

/** Closed skip reasons reported for an import item that was not written. */
export type ImportSkipCode = 'gone' | 'changed' | 'blocked' | 'name-taken' | 'invalid' | 'duplicate'

/** Closed reasons a found source entry cannot be imported. */
export type ImportBlockKind =
  | 'already-imported'
  | 'app-entry'
  | 'template'
  | 'directory'
  | 'credential'
  | 'transport'
  | 'environment'
  | 'entry'
  | 'name-invalid'
  | 'reserved'
  | 'name-taken'
  | 'limit'

/** Fixed detail vocabulary for an {@link ImportBlockView}. */
export interface ImportBlockView {
  readonly kind: ImportBlockKind
  readonly detail?: string
}

/** The exact final values the client writes for a server definition. */
export type ImportDefinitionView =
  | {
      readonly transport: 'stdio'
      readonly command: string
      readonly args?: readonly string[]
      readonly cwd?: string
    }
  | {
      readonly transport: 'streamable-http'
      readonly url: string
    }

/** One scanned server entry; blocked items never carry a definition. */
export interface ImportItemView {
  readonly id: string
  readonly digest: string
  readonly name: string
  readonly project?: string
  readonly disabled: boolean
  readonly blocked?: ImportBlockView
  readonly definition?: ImportDefinitionView
}

/** One configuration source's state and candidate items. */
export type ImportSourceView =
  | { readonly kind: ImportSourceKind; readonly path: string; readonly state: 'missing' }
  | {
      readonly kind: ImportSourceKind
      readonly path: string
      readonly state: 'unreadable'
      readonly reason: 'access' | 'syntax' | 'limit'
    }
  | {
      readonly kind: ImportSourceKind
      readonly path: string
      readonly state: 'read'
      readonly servers: readonly ImportItemView[]
    }

/** Successful scan response payload: sources in IMPORT_SOURCE_KINDS order. */
export interface ImportScanView {
  readonly v: 1
  readonly workspaceIds: readonly string[]
  readonly sources: readonly ImportSourceView[]
}

/** Fixed route failure codes of the scan route. */
export type ImportErrorCode = 'bad-request' | 'unavailable' | 'too-many' | 'internal'

/** Fixed browser-side scan failure codes (route codes plus local timeout). */
export type ImportClientFailureCode = ImportErrorCode | 'timeout'

/** Result of the browser runtime's scan call; never throws raw host text. */
export type ScanResult =
  | { readonly ok: true; readonly value: ImportScanView }
  | { readonly ok: false; readonly code: ImportClientFailureCode }

/** One definition the controller is asked to import. */
export interface ImportServerInput {
  readonly id: string
  readonly name: string
  readonly definition: ImportDefinitionView
}

/** One per-input import outcome (imported carries no code; skipped requires one). */
export type ImportResultView =
  | { readonly id: string; readonly name: string; readonly status: 'imported' }
  | { readonly id: string; readonly name: string; readonly status: 'skipped'; readonly code: ImportSkipCode }

/** Result of the controller's atomic import write. */
export type ImportSaveOutcome =
  | { readonly ok: true; readonly results: readonly ImportResultView[]; readonly enabledWorkspaces: number }
  | {
      readonly ok: false
      readonly reason: 'invalid' | 'conflict' | 'save-failed' | 'transport'
      readonly uncertain?: true
    }

/** Closed tables used by the browser runtime's DTO validation. */
export const IMPORT_BLOCK_KINDS = {
  'already-imported': true,
  'app-entry': true,
  template: true,
  directory: true,
  credential: true,
  transport: true,
  environment: true,
  entry: true,
  'name-invalid': true,
  reserved: true,
  'name-taken': true,
  limit: true,
} satisfies Record<ImportBlockKind, true>

export const IMPORT_SKIP_CODES = {
  gone: true,
  changed: true,
  blocked: true,
  'name-taken': true,
  invalid: true,
  duplicate: true,
} satisfies Record<ImportSkipCode, true>

export const IMPORT_CLIENT_FAILURE_CODES = {
  'bad-request': true,
  unavailable: true,
  'too-many': true,
  timeout: true,
  internal: true,
} satisfies Record<ImportClientFailureCode, true>
