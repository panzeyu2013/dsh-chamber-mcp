/**
 * Runtime-status HTTP routes of the mcp-scope host half.
 *
 * The browser half reads live server state, drives manual actions and scans the
 * two read-only Codex / Claude user config files through four small routes on
 * the SAME Connection carrier every official host feature uses
 * (`ctx.connection.fetch.register`, e.g. `/api/present.host`,
 * `/api/session.export`) — so the chamber gateway's reverse proxy, Host/Origin
 * fence and browser authentication all apply unchanged. Nothing else is added:
 * no new remote namespace, no new transport.
 *
 * Wire shape (versioned, additive; types frozen in {@link ./shared/wire.js}):
 *   GET  /api/mcp-scope.status            → { ok, value: RuntimeStatusView }
 *        [?server=NAME]                       (absent/empty = full view; NAME = that
 *                                             single entry; unknown = servers: [])
 *   POST /api/mcp-scope.action            → { ok, value: RuntimeActionResult |
 *                                              RuntimeTestResult }
 *                                              | { ok:false, error:{code,message} }
 *   GET  /api/mcp-scope.tools?server=NAME → { ok, value: ToolListView }
 *   GET  /api/mcp-scope.imports           → { ok, value: ImportScanView }
 *        (no query/path/body parameters; fixed error status map 400/413/503/500)
 *
 * The seven action kinds are all real: `connect`, `disconnect`, `restart`,
 * `test`, `authorize`, `cancel-authorization` and `sign-out`. `authorize`
 * answers the token-free attempt view (already at `waiting-browser` with the
 * page URL when the flow gets there within the manager's bounded wait), so the
 * browser opens it without polling.
 *
 * Failures are business results with HTTP status codes, never thrown into the
 * carrier. OAuth business failures answer 409 for not-configured/unavailable/
 * busy and 500 for failed/cleanup. Responses are `no-store` and never contain
 * credential material, upstream diagnostic text, attempt `lastError` or
 * tokens; an attempt id is never echoed back.
 *
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
// Type-only: merges `ctx.connection` (HostConnectionHandle) into this program.
import type {} from '@deepseek-ai/dsh-client-connection'
import { RuntimeActionError, type ManagerHandle } from './manager.js'
import { readHostFleet } from './fleet.js'
import type { HostImporter } from './import-host.js'
import { isImportScanView } from './shared/import-rules.js'
import type { HostLogger } from './log.js'
import { SERVER_NAME_PATTERN } from './shared/model.js'
import {
  MCP_SCOPE_ACTION_PATH,
  MCP_SCOPE_IMPORTS_PATH,
  RUNTIME_ACTION_KINDS,
  MCP_SCOPE_STATUS_PATH,
  MCP_SCOPE_TOOLS_PATH,
  type ImportErrorCode,
  type RuntimeActionKind,
  type RuntimeActionErrorCode,
  type RuntimeActionRequest,
  type RuntimeActionResult,
  type RuntimeProbeOptions,
  type RuntimeTestResult,
  type ToolListView,
} from './shared/wire.js'

/** Exact Fetch routes this plugin owns below `/api` (re-exported wire constants). */
export { MCP_SCOPE_STATUS_PATH, MCP_SCOPE_ACTION_PATH, MCP_SCOPE_TOOLS_PATH, MCP_SCOPE_IMPORTS_PATH }

const json = (value: unknown, status = 200): Response =>
  Response.json(value, { status, headers: { 'cache-control': 'no-store' } })

const failure = (code: string, message: string, status: number): Response =>
  json({ ok: false, error: { code, message } }, status)

/** One shared wording for every out-of-contract server-name field (body or query). */
const SERVER_NAME_ERROR_MESSAGE = 'server must be 1-32 chars of [A-Za-z0-9_-]'

/** One shared wording for every out-of-contract attempt id (opaque; never echoed). */
const ATTEMPT_ID_ERROR_MESSAGE = 'attemptId must be 1-64 chars of [A-Za-z0-9-]'

/**
 * Accepted attempt-id grammar: the upstream ids are opaque UUIDs, so the route
 * only bounds the shape (never parses or echoes it). A value outside this
 * grammar is a bad request, never a business no-op.
 */
const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/

/** Accepted action-id grammar (opaque, bounded; reused for the additive idempotency key). */
const ACTION_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/

/**
 * Per-action reply budgets of the action route (milliseconds), measured from
 * the route handler after the buffered body is decoded. They stay strictly below the chamber gateway's 45 s
 * non-long-RPC window while covering the legitimate upstream budgets: the test
 * probe may use up to 30 s plus a 5 s close, and authorize adds a 5 s bounded
 * wait to its start budget. A route timeout answers a fixed 504 and does NOT
 * cancel the action (an in-flight teardown cannot be cancelled safely).
 */
const DEFAULT_REPLY_BUDGET_MS: Readonly<Record<RuntimeActionKind, number>> = {
  connect: 30_000,
  disconnect: 30_000,
  restart: 30_000,
  test: 40_000,
  authorize: 35_000,
  'cancel-authorization': 30_000,
  'sign-out': 30_000,
}

/** Hard reply ceiling (kept below the gateway window with margin). */
const REPLY_HARD_MS = 40_000

/** Slow-action warning threshold. */
const SLOW_ACTION_MS = 5_000

/** Options of the runtime routes (budgets/clock are injectable for tests). */
export interface McpScopeRouteOptions {
  /** Per-action reply budget overrides (clamped to {@link REPLY_HARD_MS}). */
  readonly replyBudgetsMs?: Partial<Record<RuntimeActionKind, number>>
  /** Monotonic clock (tests inject a fake; defaults to Date.now). */
  readonly now?: () => number
  /** Slow-action warning threshold in milliseconds. */
  readonly slowMs?: number
  /** Unique host importer instance created in the plugin apply closure. */
  readonly importHost?: HostImporter
}

/** Fixed route status mapping for the import scan (never 404). */
const IMPORT_ERROR_STATUS: Readonly<Record<ImportErrorCode, number>> = {
  'bad-request': 400,
  'too-many': 413,
  unavailable: 503,
  internal: 500,
}

/** Fixed route messages of the import scan (never raw host/parser text). */
const IMPORT_ERROR_MESSAGE: Readonly<Record<ImportErrorCode, string>> = {
  'bad-request': 'invalid import scan request',
  'too-many': 'import scan result exceeds limits',
  unavailable: 'import scan is unavailable',
  internal: 'import scan failed',
}

/** Sentinel returned when the reply deadline wins the race. */
const REPLY_DEADLINE = Symbol('reply-deadline')

/** Await `work` or the reply deadline, whichever settles first (timer unref'd). */
function withReplyDeadline<T>(work: Promise<T>, budgetMs: number): Promise<T | typeof REPLY_DEADLINE> {
  return new Promise<T | typeof REPLY_DEADLINE>((resolve, reject) => {
    const timer = setTimeout(() => resolve(REPLY_DEADLINE), Math.max(1, budgetMs))
    timer.unref?.()
    work.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => { clearTimeout(timer); reject(error) },
    )
  })
}

/** The seven frozen action kinds accepted by the action route (wire table). */
const ACTION_KINDS: ReadonlySet<string> = new Set(Object.keys(RUNTIME_ACTION_KINDS))

/** Business failure of a server-name field outside the contract. */
const badServerName = (): Response => failure('bad-request', SERVER_NAME_ERROR_MESSAGE, 400)

/** Status code of one business failure code (default 500). */
function statusOf(code: RuntimeActionErrorCode): number {
  switch (code) {
    case 'bad-request':
      return 400
    case 'not-found':
      return 404
    case 'not-connected':
      return 409
    case 'disabled':
      return 409
    case 'conflict':
      return 409
    // The queued action's bound definition changed: retryable with a fresh id,
    // never the same-name conflict copy.
    case 'stale':
      return 409
    case 'cleanup':
      return 409
    case 'config':
      return 409
    case 'load':
      return 409
    case 'oauth-not-configured':
      return 409
    case 'oauth-unavailable':
      return 409
    case 'oauth-busy':
      return 409
    case 'oauth-required':
      return 409
    // A failed attempt and an unsettled cleanup are server-side failures (the
    // browser only gets the fixed code), matching the official manager.
    case 'oauth-failed':
    case 'oauth-cleanup':
      return 500
    // The route-level reply deadline fired while the action may still run.
    case 'timeout':
      return 504
    default:
      return 500
  }
}

/** Fold one thrown action failure into the wire's business result. */
function actionFailure(error: unknown): Response {
  if (error instanceof RuntimeActionError) return failure(error.code, error.message, statusOf(error.code))
  return failure('internal', 'action failed', 500)
}

/**
 * Validate one action id against {@link ATTEMPT_ID_PATTERN}: opaque, bounded and
 * never echoed back (upstream attempt ids are branded opaque values).
 */
function isAttemptId(value: unknown): value is string {
  return typeof value === 'string' && ATTEMPT_ID_PATTERN.test(value)
}

/** Decode the JSON action body without letting a bad body reject the route. */
async function readActionBody(request: Request): Promise<RuntimeActionRequest | Response> {
  let parsed: unknown
  try {
    parsed = await request.json()
  } catch {
    return failure('bad-request', 'invalid JSON body', 400)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return failure('bad-request', 'body must be a JSON object', 400)
  }
  const body = parsed as { action?: unknown; server?: unknown; attemptId?: unknown; probe?: unknown; actionId?: unknown }
  if (typeof body.server !== 'string' || !SERVER_NAME_PATTERN.test(body.server)) {
    return badServerName()
  }
  if (typeof body.action !== 'string' || !ACTION_KINDS.has(body.action)) {
    return failure('bad-request', 'unknown action', 400)
  }
  const action = body.action as RuntimeActionRequest['action']
  if (body.actionId !== undefined) {
    if (typeof body.actionId !== 'string' || !ACTION_ID_PATTERN.test(body.actionId)) {
      return failure('bad-request', 'actionId must be 1-64 chars of [A-Za-z0-9-]', 400)
    }
  }
  if (body.attemptId !== undefined && !isAttemptId(body.attemptId)) {
    return failure('bad-request', ATTEMPT_ID_ERROR_MESSAGE, 400)
  }
  if (body.actionId !== undefined && body.actionId.startsWith('host-')) {
    // Host-minted ids live in their own namespace; a client-supplied `host-N`
    // could otherwise join/replay an unrelated action.
    return failure('bad-request', 'actionId prefix "host-" is reserved', 400)
  }
  if (action === 'cancel-authorization' && body.attemptId === undefined) {
    return failure('bad-request', 'cancel-authorization requires an attemptId', 400)
  }
  let probe: RuntimeProbeOptions | undefined
  if (body.probe !== undefined) {
    if (action !== 'test') return failure('bad-request', 'probe is accepted only for test', 400)
    const parsedProbe = readProbeOptions(body.probe)
    if (parsedProbe instanceof Response) return parsedProbe
    probe = parsedProbe
  }
  return {
    action,
    server: body.server,
    ...(body.attemptId === undefined ? {} : { attemptId: body.attemptId }),
    ...(probe === undefined ? {} : { probe }),
    ...(body.actionId === undefined ? {} : { actionId: body.actionId }),
  }
}

/** Fixed probe-option bounds (never forwarded unvalidated). */
const PROBE_LIMITS = {
  // 30 s: the chamber gateway's non-long-RPC header window is 45 s, so a
  // A probe longer than 30 s could be cut before the upstream probe finishes.
  timeoutMs: { min: 1, max: 30_000 },
  maxPages: { min: 1, max: 512 },
  maxToolNames: { min: 1, max: 4096 },
} as const

/** Parse the optional long-poll wait (seconds, 1..25); absent means immediate. */
function parseWait(value: string | null): number | Response {
  if (value === null || value === '') return 0
  if (!/^\d{1,2}$/.test(value)) return failure('bad-request', 'wait must be 1-25 seconds', 400)
  const seconds = Number(value)
  if (seconds < 1 || seconds > 25) return failure('bad-request', 'wait must be 1-25 seconds', 400)
  return seconds * 1000
}

/** Validate the optional probe options object; a bad value is a 400. */
function readProbeOptions(value: unknown): RuntimeProbeOptions | Response {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return failure('bad-request', 'probe must be an object', 400)
  }
  const record = value as Record<string, unknown>
  const out: { timeoutMs?: number; maxPages?: number; maxToolNames?: number; fresh?: boolean } = {}
  for (const key of ['timeoutMs', 'maxPages', 'maxToolNames'] as const) {
    const raw = record[key]
    if (raw === undefined) continue
    const limits = PROBE_LIMITS[key]
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < limits.min || raw > limits.max) {
      return failure('bad-request', key + ' must be an integer in [' + limits.min + ',' + limits.max + ']', 400)
    }
    out[key] = raw
  }
  if (record.fresh !== undefined) {
    if (typeof record.fresh !== 'boolean') return failure('bad-request', 'fresh must be a boolean', 400)
    out.fresh = record.fresh
  }
  const unknown = Object.keys(record).filter(
    (key) => !['timeoutMs', 'maxPages', 'maxToolNames', 'fresh'].includes(key),
  )
  if (unknown.length > 0) return failure('bad-request', 'unknown probe option', 400)
  return out
}

/**
 * Register the runtime routes (status/action/tools plus the read-only import
 * scan) when the Connection carrier is present.
 * The nested `ctx.inject` keeps headless hosts (no web carrier) fully
 * functional: the routes simply never mount and the browser UI degrades to
 * "runtime status unavailable". Disposers are fiber-owned (HMR-safe).
 */
export function registerMcpScopeRoutes(
  ctx: Context,
  manager: ManagerHandle,
  logger?: HostLogger,
  options: McpScopeRouteOptions = {},
): void {
  const now = options.now ?? ((): number => Date.now())
  const slowMs = options.slowMs ?? SLOW_ACTION_MS
  const importHost = options.importHost
  ctx.inject(['connection'], (scope) => {
    scope.effect(() => {
      const dispatchers = [
        scope.connection.fetch.register({
          path: MCP_SCOPE_STATUS_PATH,
          methods: ['GET'],
          requestBody: 'buffered',
          fetch: async (request) => {
            // A repeated param resolves to its first value (URLSearchParams.get)
            // deterministically. Absent or empty 'server' keeps the untouched
            // full-document view.
            const url = new URL(request.url)
            const server = url.searchParams.get('server')
            const full = server === null || server === ''
            if (!full && !SERVER_NAME_PATTERN.test(server)) return badServerName()
            const waitMs = parseWait(url.searchParams.get('wait'))
            if (waitMs instanceof Response) return waitMs
            if (!full && waitMs > 0) return failure('bad-request', 'wait is supported only on the full view', 400)
            try {
              if (waitMs > 0) await manager.waitForChange(request.signal, waitMs)
              const value: unknown = full
                ? { ...manager.runtimeStatus(), host: readHostFleet(ctx), ...(waitMs > 0 ? { waited: true } : {}) }
                : manager.runtimeStatus(server)
              return json({ ok: true, value })
            } catch (error) {
              // Never throw into the carrier: a failed read folds into the same
              // business envelope every other route uses.
              return actionFailure(error)
            }
          },
        }),
        scope.connection.fetch.register({
          path: MCP_SCOPE_ACTION_PATH,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: async (request) => {
            const body = await readActionBody(request)
            if (body instanceof Response) return body
            const startedAt = now()
            const idSuffix = body.actionId === undefined ? '' : ' id=' + body.actionId
            const target = ' action=' + body.action + ' server=' + body.server
            logger?.info('mcp-scope(action): event=received' + target + idSuffix)
            const budgetMs = Math.min(
              options.replyBudgetsMs?.[body.action] ?? DEFAULT_REPLY_BUDGET_MS[body.action],
              REPLY_HARD_MS,
            )
            let work: Promise<RuntimeActionResult | RuntimeTestResult>
            try {
              work = manager.runAction(body, {
                ...(body.actionId === undefined ? {} : { actionId: body.actionId }),
                signal: request.signal,
              })
            } catch (error) {
              return actionFailure(error)
            }
            try {
              const outcome = await withReplyDeadline(work, budgetMs)
              const totalMs = Math.max(0, now() - startedAt)
              if (outcome === REPLY_DEADLINE) {
                // The action may still run; the loser is contained and never
                // cancels a teardown that cannot be cancelled safely.
                void work.catch(() => {})
                logger?.warn(
                  'mcp-scope(action): event=abandoned' + target + idSuffix +
                  ' waitedMs=' + String(totalMs) + ' budgetMs=' + String(budgetMs),
                )
                return failure('timeout', 'action did not settle before the host deadline', 504)
              }
              logger?.info('mcp-scope(action): event=settled' + target + idSuffix + ' durationMs=' + String(totalMs))
              if (totalMs > slowMs) {
                logger?.warn('mcp-scope(action): event=slow' + target + idSuffix + ' durationMs=' + String(totalMs))
              }
              return json({ ok: true, value: outcome })
            } catch (error) {
              const totalMs = Math.max(0, now() - startedAt)
              const code = error instanceof RuntimeActionError ? error.code : 'internal'
              logger?.warn(
                'mcp-scope(action): event=failed' + target + idSuffix +
                ' code=' + code + ' durationMs=' + String(totalMs),
              )
              return actionFailure(error)
            }
          },
        }),
        scope.connection.fetch.register({
          path: MCP_SCOPE_TOOLS_PATH,
          methods: ['GET'],
          requestBody: 'buffered',
          fetch: (request) => {
            const server = new URL(request.url).searchParams.get('server') ?? ''
            if (!SERVER_NAME_PATTERN.test(server)) {
              return Promise.resolve(badServerName())
            }
            try {
              const listed: ToolListView | undefined = manager.toolList(server)
              if (listed === undefined) {
                return Promise.resolve(failure('not-connected', 'no tool list synced for this server', 409))
              }
              return Promise.resolve(json({ ok: true, value: listed }))
            } catch (error) {
              return Promise.resolve(actionFailure(error))
            }
          },
        }),
        scope.connection.fetch.register({
          path: MCP_SCOPE_IMPORTS_PATH,
          methods: ['GET'],
          requestBody: 'buffered',
          fetch: async (request) => {
            let url: URL
            try {
              url = new URL(request.url)
            } catch {
              logger?.warn('mcp-scope(import): event=rejected code=bad-request')
              return failure('bad-request', IMPORT_ERROR_MESSAGE['bad-request'], IMPORT_ERROR_STATUS['bad-request'])
            }
            try {
              const requestBody = (request as { body?: unknown }).body
              const hasBody =
                (requestBody !== null && requestBody !== undefined) ||
                (() => {
                  const length = request.headers.get('content-length')
                  return (length !== null && length !== '0') || request.headers.get('transfer-encoding') !== null
                })()
              if (
                request.method !== 'GET' ||
                request.url.includes('?') ||
                url.search !== '' ||
                url.hash !== '' ||
                [...url.searchParams.keys()].length > 0 ||
                hasBody
              ) {
                logger?.warn('mcp-scope(import): event=rejected code=bad-request')
                return failure('bad-request', IMPORT_ERROR_MESSAGE['bad-request'], IMPORT_ERROR_STATUS['bad-request'])
              }
              if (importHost === undefined) {
                logger?.warn('mcp-scope(import): event=unavailable')
                return failure('unavailable', IMPORT_ERROR_MESSAGE.unavailable, IMPORT_ERROR_STATUS.unavailable)
              }
              const outcome = await importHost.scan()
              if (!outcome.ok) {
                const code = typeof outcome.code === 'string' && Object.hasOwn(IMPORT_ERROR_STATUS, outcome.code)
                  ? outcome.code
                  : 'internal'
                logger?.warn('mcp-scope(import): event=failed code=' + code)
                return failure(code, IMPORT_ERROR_MESSAGE[code], IMPORT_ERROR_STATUS[code])
              }
              if (!isImportScanView(outcome.value)) {
                logger?.warn('mcp-scope(import): event=failed code=internal')
                return failure('internal', IMPORT_ERROR_MESSAGE.internal, IMPORT_ERROR_STATUS.internal)
              }
              return json({ ok: true, value: outcome.value })
            } catch {
              logger?.warn('mcp-scope(import): event=failed code=internal')
              return failure('internal', IMPORT_ERROR_MESSAGE.internal, IMPORT_ERROR_STATUS.internal)
            }
          },
        }),
      ]
      logger?.info('mcp-scope: runtime routes mounted (/api/mcp-scope.status|action|tools|imports)')
      return () => {
        for (const dispose of dispatchers) void dispose()
      }
    }, 'mcp-scope: runtime routes')
  })
}
