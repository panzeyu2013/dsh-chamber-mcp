/**
 * Bridge orchestrator (host half): owns one per-definition SEAT per configured
 * server and drives the official `@deepseek-ai/dsh-mcp-client` instance mounted
 * inside it — the connection layer (transport, supervisor, probe, reconnect,
 * instruction sections, credential reads) now belongs to that instance.
 *
 * Responsibilities kept here:
 * - **Document → lifecycle reconcile**: a server that vanishes is unmounted and
 *   its seat disposed; a changed definition is remounted on a fresh seat; a
 *   globally disabled server is never mounted; a manual `disconnect` latches
 *   the server off until `connect` or a definition change.
 * - **Capture publication**: every seat forwards its capture snapshot here; the
 *   manager coalesces a whole generation swap into ONE microtask and pushes
 *   `{epoch, capture}` to the applier ({@link ./agents.js}), which is the only
 *   per-agent fan-out owner.
 * - **Status projection**: the upstream `McpConnectionStatus` union is mapped
 *   onto the frozen wire phases/codes ({@link ./shared/wire.js}) by the pure
 *   projection/classifiers in {@link ./status.js}; upstream diagnostic text and
 *   credentials NEVER cross the wire.
 * - **Guards**: a same-name server on the official manager plane is a fixed
 *   `failed{conflict}` (pre-check + mount-race classification), and an
 *   unconfirmed instance cleanup blocks remounting (`failed{cleanup}`) until the
 *   plugin/Host restarts (D6).
 * - **Actions**: connect / disconnect / restart / test / authorize /
 *   cancel-authorization / sign-out (runtime actions are serialized on the
 *   target server's scheduler lane so a settings commit can never race a restart into
 *   overlapping instances; `test` probes through the seat host and never
 *   touches the live generation).
 * - **OAuth lifecycle**: the seat host is the one authorization owner of its
 *   server ({@link ./oauth-authorization.js}); this manager implements the
 *   lifecycle port (chain, fingerprint, mount/unmount). A globally disabled
 *   http+oauth row gets NO seat eagerly: the first authorization action
 *   provisions it lazily ({@link ensureOAuthBinding}), so `authorize`/sign-out
 *   work before a server is ever enabled without paying a child fiber + private
 *   host per disabled row. An already-provisioned disabled row keeps its seat
 *   (its attempt stays observable); a DISABLED row that stops being
 *   OAuth-capable retires that seat/owner on the next reconcile. Reconcile
 *   skips a NEVER-MOUNTED enabled row that carries an activation-failure marker
 *   (`loadError`), so a stale seat/owner on such a row retires on the next
 *   explicit action (connect / restart / removal) instead. No host-side grant
 *   listener exists: the mounted instance retries itself on
 *   `credentials/record-updated` and the browser refreshes through the
 *   forwarded event plus the action response.
 *
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
// Type merge: `domain/changed` event + storageDomain ctx (types only).
import type {} from '@deepseek-ai/dsh-storage-domain'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {
  Config as McpClientConfig,
  McpCloseResult,
  McpConnectionStatus,
  McpConnectionStatusHandle,
  McpProbeResult,
  McpServerInstance,
} from '@deepseek-ai/dsh-mcp-client'
import type {} from '@deepseek-ai/dsh-workspace'
import { RECONNECT_DEFAULTS, SERVER_DEFAULTS } from './shared/defaults.js'
import { safeErrorText, sanitizeLogText, type HostLogger } from './log.js'
import {
  capToolList,
  classifyActivationFailure,
  classifyProbeFailure,
  classifyTestFailure,
  definitionsByName,
  lastDefinitionOf,
  projectStatus,
  type StatusProjectionRecord,
} from './status.js'
import {
  type RuntimeActionKind,
  type RuntimeActionRequest,
  type RuntimeActionResult,
  type RuntimeActionErrorCode,
  type RuntimeActionState,
  type RuntimeActionView,
  type RuntimeAuthorizeResult,
  type RuntimeChainJobView,
  type RuntimeChainView,
  type RuntimeErrorCode,
  type RuntimePhase,
  type RuntimeProbeOptions,
  type RuntimeStatusView,
  type RuntimeTestResult,
  type ServerRuntimeView,
  type ToolListView,
} from './shared/wire.js'
import type { OAuthAttemptView } from './shared/oauth.js'
import { isServerDisabled, type McpScopeDoc, type ServerDef, type StreamableHttpServerDef } from './shared/model.js'
import {
  OAUTH_ACTION_MESSAGES,
  OAuthActionError,
  createOAuthRegistry,
  oauthDefinitionOf,
  type OAuthLifecyclePort,
  type OAuthRegistry,
  type ResolvedOAuthBinding,
} from './oauth-authorization.js'
import { createAgentApplier, type AgentApplier } from './agents.js'
import { type CaptureSnapshot } from './facade.js'
import {
  createServerSeat,
  type SeatDeps,
  type ServerSeat,
} from './server-fiber.js'
import {
  disposeServerInstance,
  fingerprintDefinition,
  loadUpstreamMcpClient,
  resolveDefinitionConfig,
  type UpstreamMcpClient,
} from './upstream.js'

/** Durable storage-domain identity of the workspace registry (dsh-workspace). */
const WORKSPACE_DOMAIN_NAME = 'workspace'

/**
 * Per-seam budgets and scheduler knobs of the host half (milliseconds). Every
 * default is derived from the live definition (upstream startup/close budgets)
 * and clamped to the hard ceilings of {@link DEFAULT_BUDGETS}; tests inject tiny
 * values to turn the fault-injection matrix into a fast permanent suite.
 */
export interface ManagerBudgets {
  /** Seat creation (upstream import + seat fiber activation). */
  readonly mountMs?: number
  /** One mounted-instance teardown. */
  readonly teardownMs?: number
  /** One seat-fiber teardown. */
  readonly seatDisposeMs?: number
  /** One OAuth authorization-owner teardown. */
  readonly oauthOwnerDisposeMs?: number
  /** OAuth `owner.start` (authorize action, inside its lane job). */
  readonly authorizeStartMs?: number
  /** OAuth `owner.cancel` (cancel-authorization action, inside its lane job). */
  readonly cancelMs?: number
  /** `credentials.deleteRecord` (sign-out, inside its lane job). */
  readonly deleteRecordMs?: number
  /** Drain of in-flight probes before a teardown. */
  readonly probeDrainMs?: number
  /** Overall plugin dispose cap (`manager.dispose`). */
  readonly pluginDisposeMs?: number
  /** A RUNNING job older than this logs `event=slow`. */
  readonly slowJobMs?: number
  /** A QUEUED job older than this logs the `blocked` heartbeat. */
  readonly blockedQueueMs?: number
  /** In-process action journal TTL (terminal entries). */
  readonly actionJournalTtlMs?: number
  /** Per-server action journal ring cap. */
  readonly actionJournalCap?: number
  /** Global concurrent-job limit (per-server lanes still serialize one server). */
  readonly maxConcurrentJobs?: number
  /** Per-server queued-job capacity before a fixed `conflict` business failure. */
  readonly laneCapacity?: number
  /**
   * Absolute queue-wait deadline; a job still queued then is abandoned. The
   * caller's rejection lands when the lane/slot next frees (the route reply
   * deadline caps the HTTP wait, so a slot held by a wedged job never becomes
   * a permanent pending reply).
   */
  readonly queueDeadlineMs?: number
}

/** Construction options of the bridge manager. */
export interface ManagerOptions {
  /** Plugin context: the manager's effects and every seat fiber live below it. */
  ctx: Context
  /** Logger (host-side diagnostics only; no wire text). */
  logger: HostLogger
  /** Read the current resolved settings document (never cached). */
  getDoc(): McpScopeDoc
  /**
   * Loader of the official MCP client host; defaults to the real dynamic import.
   * Tests inject a fake through this thunk.
   */
  upstream?: () => Promise<UpstreamMcpClient>
  /**
   * Names reserved by the official MCP manager plane (read-only conflict
   * pre-check). Absent/throwing degrades to no check (never blocks a mount).
   */
  managedNames?: () => readonly string[]
  /** Seat factory override (tests); defaults to {@link createServerSeat}. */
  seatFactory?: (deps: SeatDeps) => Promise<ServerSeat>
  /** Applier override (tests); defaults to the production per-agent applier. */
  applier?: AgentApplier
  /** Seam budget/scheduler overrides (tests inject tiny values). */
  budgets?: ManagerBudgets
  /** Wall-clock source (tests inject a deterministic clock). */
  now?: () => number
}

/** The bridge manager handle owned by the plugin entry. */
export interface ManagerHandle {
  /**
   * Diff the current document against the tracked servers and reconcile:
   * unmount vanished/changed/disabled servers, mount new/enabled ones (a
   * cleanup-failed record is retained as an orphan guard row), then re-judge
   * every live agent's tool set through the applier.
   */
  reconcile(): void
  /** Stop every instance/seat, quiesce the scheduler lanes, revoke registrations. */
  dispose(): Promise<void>
  /**
   * Runtime status. Called with no argument: every server the document names
   * (plus tracked orphan records) — the unchanged full view. Called with a
   * `serverName`: the same shape filtered to that single entry; an unknown /
   * untracked name yields `servers: []` (a normal view, never an error).
   */
  runtimeStatus(serverName?: string): RuntimeStatusView
  /** Committed tool identity of one server, capped for the wire. */
  toolList(serverName: string): ToolListView | undefined
  /** Manual reconnect: clears the manual-stop latch and mounts a fresh instance. */
  connect(serverName: string): Promise<RuntimeActionResult>
  /** Manual stop: revokes the server's tools and latches it off until changed. */
  disconnect(serverName: string): Promise<RuntimeActionResult>
  /** Remount the live definition (guarded by the cleanup latch). */
  restart(serverName: string): Promise<RuntimeActionResult>
  /** One-shot probe through the seat host (read-only while connected; disabled rows are probeable). */
  test(serverName: string, probe?: RuntimeProbeOptions, signal?: AbortSignal): Promise<RuntimeTestResult>
  /** Resolve after the next status/capture change, the timeout, or the abort. */
  waitForChange(signal: AbortSignal, timeoutMs: number): Promise<void>
  /**
   * Start (or report) explicit browser authorization for one OAuth server.
   * Works for globally disabled and manually stopped servers (the seat/host is
   * provisioned LAZILY by this action, never eagerly by reconcile); the
   * response carries the attempt view already at `waiting-browser` when the flow
   * gets there within a bounded wait, so the UI never has to poll for the
   * authorization URL.
   */
  authorize(serverName: string): Promise<RuntimeAuthorizeResult>
  /** Cancel the selected attempt; a stale id is a successful no-op. */
  cancelAuthorization(serverName: string, attemptId: string): Promise<RuntimeActionResult>
  /** Delete the stored grant and restart the server without it (upstream ordering). */
  signOut(serverName: string): Promise<RuntimeActionResult>
  /**
   * One action through the single route entry (the route calls this instead of
   * switching on the seven methods itself). Implementations add the action
   * journal/idempotency and scheduler bookkeeping here; the seven methods stay
   * usable for tests and internal callers. `options.signal` reports caller-gone
   * and never cancels an action that cannot be cancelled safely.
   */
  runAction(
    request: RuntimeActionRequest,
    options?: ManagerActionOptions,
  ): Promise<RuntimeActionResult | RuntimeTestResult>
}

/** Options of one {@link ManagerHandle.runAction} call (route-supplied). */
export interface ManagerActionOptions {
  /** Client-minted opaque idempotency key (validated by the route). */
  readonly actionId?: string
  /** Caller abort signal (the action may continue; see the route deadline). */
  readonly signal?: AbortSignal
}

/** Whole-probe budget of the manual test action (upstream default). */
const TEST_PROBE_TIMEOUT_MS = 10_000

/** Hard ceilings of the per-seam budgets (milliseconds). */
const SEAM_HARD_CAP_MS = 60_000
const MOUNT_MIN_MS = 5_000
const CANCEL_DEFAULT_MS = 10_000
const CANCEL_HARD_CAP_MS = 30_000
const DELETE_RECORD_DEFAULT_MS = 10_000
const DELETE_RECORD_HARD_CAP_MS = 30_000
const AUTHORIZE_START_DEFAULT_MS = 30_000
const AUTHORIZE_START_HARD_CAP_MS = 60_000
const PROBE_DRAIN_DEFAULT_MS = 2_000
const PROBE_DRAIN_HARD_CAP_MS = 5_000

/** Overall plugin-dispose cap (H5b). */
const PLUGIN_DISPOSE_MS = 60_000

/** Default scheduler knobs. */
const SLOW_JOB_MS = 5_000
const BLOCKED_QUEUE_MS = 30_000
const JOURNAL_TTL_MS = 600_000
const JOURNAL_CAP = 8
const MAX_CONCURRENT_JOBS = 4
const LANE_CAPACITY = 16
const QUEUE_DEADLINE_MS = 25_000

/** Scannable name of the action journal message prefix. */
const ACTION_LOG_PREFIX = 'mcp-scope(action): '

/** Scannable name of the chain-health message prefix. */
const CHAIN_LOG_PREFIX = 'mcp-scope(chain): '

/**
 * Process-wide cleanup-unknown latch: serverName -> definition fingerprint
 * (I5/D6). Once a teardown seam could not be confirmed, remounting the SAME
 * definition risks a second live host/instance on resources that were never
 * proven gone. The latch survives a plugin fiber reload on the same module
 * instance (a settings page reload / HMR fiber restart); a full module
 * re-import cannot be covered by module state — recorded as a known limitation,
 * never claimed as fixed.
 */
const PROCESS_CLEANUP_LATCH = new Map<string, string>()

/**
 * Bounded wait of the authorize action for the attempt to reach
 * `waiting-browser` (or a terminal phase), so the browser opens the page from
 * the action response itself. The wait runs OUTSIDE the scheduler lanes: a slow
 * authorization server must never block a settings write or a restart.
 */
const AUTHORIZE_WAIT_MS = 5_000

/** Poll period of the bounded authorize wait. */
const AUTHORIZE_POLL_MS = 25

/** Fixed message of the conflict business failure (host-generated English). */
const CONFLICT_MESSAGE = 'a server with this name is already managed by the official MCP manager'

/** Fixed message of the cleanup business failure (host-generated English). */
const CLEANUP_MESSAGE = 'server cleanup is incomplete; restart the Host to retry'

/** Business failure of a runtime action, carrying a stable wire code. */
export class RuntimeActionError extends Error {
  readonly code: RuntimeActionErrorCode

  constructor(code: RuntimeActionErrorCode, message: string) {
    super(message)
    this.name = 'RuntimeActionError'
    this.code = code
  }
}

/** One tracked server's seat, instance and lifecycle bookkeeping. */
interface ServerRecord {
  readonly serverName: string
  /** Fingerprint of the definition the live instance was started with. */
  defFingerprint: string
  /** Monotonic mount epoch (the applier's generation token). */
  epoch: number
  /** Seat creation in flight (never resolves to a disposed seat). */
  seat?: Promise<ServerSeat>
  seatRef?: ServerSeat
  /** Fingerprint of the definition the current seat was created for. */
  seatFingerprint?: string
  instance?: McpServerInstance
  handle?: McpConnectionStatusHandle
  detachStatus?: () => void
  status?: McpConnectionStatus
  /** The ONE resolved config per definition (mount/probe/authorization reuse). */
  config?: { fingerprint: string; value: McpClientConfig }
  publishedVersion?: number
  /**
   * Cheap capture version forwarded with the last capture notification (the
   * seat's notification counter). Compared with {@link publishedVersion}
   * BEFORE copying a snapshot: a status-only notification must not copy an
   * up-to-2000-entry capture. Undefined for a seat fake that cannot supply it.
   */
  captureVersion?: number
  captureCount: number
  truncated: boolean
  syncedAt?: number
  cleanupFailure?: McpCloseResult
  cleanupWarned?: boolean
  /**
   * Definition fingerprint the record's cleanup latch was materialised from the
   * PROCESS latch for. A definition change releases such a latch (new
   * resources); a latch from a real unconfirmed teardown is never cleared.
   */
  cleanupFromProcess?: string
  loadError?: RuntimeErrorCode
  seam?: { captured: number; reported: number }
  /** Instance is being torn down: late capture/status notifications must be ignored. */
  retired: boolean
  /**
   * The current instance finished activation and its status observer is
   * attached. Capture publications are held until then so a restart cannot
   * publish a half-registered generation (sections registered before the tool
   * sync) and revoke the previous generation prematurely.
   */
  attached: boolean
  /** In-flight probes: controller -> promise (aborted and drained on unmount). */
  probes: Map<AbortController, Promise<unknown>>
  /** A capture publish is already queued for this record. */
  publishQueued?: boolean
}

/**
 * Create the bridge manager. It owns its effects on `ctx` (workspace listener,
 * applier listeners, seat child fibers) and one per-definition seat per
 * configured server; disposing it stops every instance and seat.
 */
export function createManager(options: ManagerOptions): ManagerHandle {
  const { ctx, logger } = options
  let disposed = false
  const records = new Map<string, ServerRecord>()
  /** Host-side single-flight: two panels must not probe/drop the same seat. */
  const probeInFlight = new Set<string>()
  /**
   * Scheduler state (B/C2): per-server serial lanes plus one bounded global
   * concurrency slot. A wedged server occupies only its own lane; the 0.2.7
   * global chain (one non-settling await blocked every server) is gone.
   */
  const lanes = new Map<string, Lane>()
  const queuedJobs = new Set<ChainJob>()
  const runningJobs = new Set<ChainJob>()
  /** Pending seat teardowns per server (H2b: a probe must not open a second seat). */
  const seatTeardowns = new Map<string, Promise<void>>()
  /** Coalesced reconcile intents (latest-wins: the job re-reads the document). */
  const reconcileQueued = new Set<string>()
  /** In-process action journal: actionId -> bounded progress record. */
  const journal = new Map<string, JournalEntry>()
  /** Newest-first per-server action ring (cap 8) behind the status projection. */
  const journalByServer = new Map<string, JournalEntry[]>()
  /** Global slot waiters (FIFO, no starvation of a lane). */
  const slotWaiters: Array<() => void> = []
  let activeJobs = 0
  let nextJobId = 0
  let nextHostActionSeq = 0
  /** Outstanding coalesced reconcile intents (applier re-judge after the last one). */
  let pendingReconciles = 0
  let ambientAction: ActionAmbient | undefined
  let blockedTimer: ReturnType<typeof setInterval> | undefined
  /** Wall-clock source (injectable in tests). */
  const now = options.now ?? ((): number => Date.now())
  const budgets = options.budgets ?? {}
  const maxConcurrentJobs = Math.max(1, budgets.maxConcurrentJobs ?? MAX_CONCURRENT_JOBS)
  const laneCapacity = Math.max(1, budgets.laneCapacity ?? LANE_CAPACITY)
  const queueDeadlineMs = budgets.queueDeadlineMs ?? QUEUE_DEADLINE_MS
  const slowJobMs = budgets.slowJobMs ?? SLOW_JOB_MS
  const blockedQueueMs = budgets.blockedQueueMs ?? BLOCKED_QUEUE_MS
  const journalTtlMs = budgets.actionJournalTtlMs ?? JOURNAL_TTL_MS
  const journalCap = Math.max(1, budgets.actionJournalCap ?? JOURNAL_CAP)
  const pluginDisposeMs = budgets.pluginDisposeMs ?? PLUGIN_DISPOSE_MS
  /**
   * Manual-stop latch: serverName → definition fingerprint it was stopped at.
   * A reconcile with the SAME fingerprint leaves the server off (a settings
   * commit must not silently revive it); a fingerprint change clears the latch.
   */
  const manualStopped = new Map<string, string>()
  /**
   * Per-serverName monotonic epoch allocator, kept across record removal so a
   * re-added server can never reuse an epoch the applier has already floored.
   */
  const epochs = new Map<string, number>()
  /** Seat-generation sequence (registry keys only; never crosses the wire). */
  const seatEpochs = new Map<string, number>()
  /** Wake callbacks of long-poll status readers (route-level `?wait=`). */
  const statusWaiters = new Set<() => void>()
  /** Status waiters are bounded: excess readers get an immediate answer. */
  const STATUS_WAITERS_MAX = 64

  /** Wake every pending long-poll reader once; each waiter removes itself. */
  function notifyStatusWaiters(): void {
    if (statusWaiters.size === 0) return
    const waiters = [...statusWaiters]
    statusWaiters.clear()
    for (const wake of waiters) wake()
  }

  /**
   * Resolve on the next status/capture change, the timeout, or the caller's abort.
   * The route reads the current view first and then waits; a change landing in
   * that gap just makes this wait take the full timeout (bounded, never lost
   * forever).
   */
  function waitForChange(signal: AbortSignal, timeoutMs: number): Promise<void> {
    if (disposed || signal.aborted || timeoutMs <= 0 || statusWaiters.size >= STATUS_WAITERS_MAX) {
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        statusWaiters.delete(wake)
        signal.removeEventListener('abort', onAbort)
        resolve()
      }
      const wake = (): void => finish()
      const onAbort = (): void => finish()
      const timer = setTimeout(finish, timeoutMs)
      statusWaiters.add(wake)
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) finish()
    })
  }

  // Upstream push is used as a WAKE SOURCE only: each official manager list
  // change wakes a pending long-poll, but no upstream text/field is copied into
  // our wire. An absent/unsupported watch is silently ignored (headless).
  ctx.inject(['mcpManager'], (scope) => {
    scope.effect(() => {
      const service = (() => {
        try {
          return scope.get('mcpManager') as
            | { watch?(signal: AbortSignal): AsyncIterable<unknown> }
            | undefined
        } catch {
          return undefined
        }
      })()
      const watch = service?.watch
      if (service === undefined || typeof watch !== 'function') return () => {}
      const controller = new AbortController()
      void (async () => {
        try {
          for await (const _ of watch.call(service, controller.signal)) notifyStatusWaiters()
        } catch {
          // Watch is an optional accelerant; absent/broken streams just fall
          // back to the status wait timeout.
        }
      })()
      return () => controller.abort()
    })
  })

  const nextEpoch = (serverName: string): number => {
    const epoch = (epochs.get(serverName) ?? 0) + 1
    epochs.set(serverName, epoch)
    return epoch
  }

  const nextSeatEpoch = (serverName: string): number => {
    const epoch = (seatEpochs.get(serverName) ?? 0) + 1
    seatEpochs.set(serverName, epoch)
    return epoch
  }

  /** Live agent lookup from a scope key (the Agent object IS the scope key). */
  const agentOf = (scope: ScopeKey): Agent | undefined => {
    try {
      const candidate = scope as unknown as { id?: unknown }
      if (candidate === null || typeof candidate !== 'object' || typeof candidate.id !== 'string') return undefined
      const live = ctx.agents.get(candidate.id as SessionId)
      return live !== undefined && (live as unknown) === (scope as unknown) ? live : undefined
    } catch {
      return undefined
    }
  }

  /** Adapter narrowing the live services to the applier's needs. */
  const applier: AgentApplier = options.applier ?? createAgentApplier({
    ctx,
    logger,
    agents: {
      list: () => [...ctx.agents.list()],
      get: (id: SessionId) => ctx.agents.get(id),
    },
    workspaceRegistry: {
      list: () => [...ctx.workspaceRegistry.list()],
    },
    overrides: () => options.getDoc().overrides,
    disabled: () => options.getDoc().disabled ?? {},
  })

  /** The REAL credential provider, captured by constructor injection into a seat (S4). */
  const realCredentials = (): CredentialProvider => {
    const credentials = ctx.get('credentials')
    if (credentials === undefined) throw new Error('mcp-scope: the credentials service is unavailable')
    return credentials
  }

  // ---------------------------------------------------------------------------
  // Scheduler + action journal + seam budgets (0.2.8 B/C1/C2)
  // ---------------------------------------------------------------------------

  /** One job's scheduling metadata (supplied by an action method or a reconcile intent). */
  interface JobMeta {
    readonly kind: 'action' | 'reconcile'
    readonly action?: RuntimeActionKind
    readonly actionId?: string
  }

  /** One queued/running scheduler job (the wire chain projection's source). */
  interface ChainJob {
    readonly id: number
    readonly kind: 'action' | 'reconcile'
    readonly serverName: string
    readonly action?: RuntimeActionKind
    readonly actionId?: string
    readonly enqueuedAt: number
    startedAt?: number
    abandoned?: boolean
  }

  /** One per-server serial lane (FIFO; at most one running job). */
  interface Lane {
    tail: Promise<void>
    queued: number
  }

  /** The action waiting ambient: lets a dispatch pass its id into the lane enqueue. */
  interface ActionAmbient {
    readonly action: RuntimeActionKind
    readonly actionId: string
    readonly journalId: string
  }

  /** One bounded action-journal record (in-process; cleared on Host restart). */
  interface JournalEntry {
    readonly id: string
    readonly action: RuntimeActionKind
    readonly serverName: string
    readonly defFingerprint: string
    state: RuntimeActionState
    readonly enqueuedAt: number
    startedAt?: number
    settledAt?: number
    phase?: RuntimePhase
    code?: RuntimeActionErrorCode
    abandonedAt?: number
    result?: RuntimeActionResult | RuntimeTestResult
    failure?: RuntimeActionError
    promise: Promise<RuntimeActionResult | RuntimeTestResult>
    signal?: AbortSignal
    onAbort?: () => void
  }

  /** Symbol returned by {@link withBudget} when the seam misses its budget. */
  const BUDGET_EXPIRED = Symbol('mcp-scope.budget-expired')

  /**
   * Await `work` or `budgetMs`, whichever settles first. The timer is unref'd
   * so a test process is never kept alive by a seam budget. The loser stays
   * running (Promises are not cancellable) — callers MUST route late results
   * through {@link contain} and a token/late-reaper, never through record writes.
   */
  function withBudget<T>(work: Promise<T>, budgetMs: number): Promise<T | typeof BUDGET_EXPIRED> {
    if (!Number.isFinite(budgetMs) || budgetMs <= 0) return work
    return new Promise<T | typeof BUDGET_EXPIRED>((resolve, reject) => {
      const timer = setTimeout(() => resolve(BUDGET_EXPIRED), budgetMs)
      timer.unref?.()
      work.then(
        (value) => { clearTimeout(timer); resolve(value) },
        (error: unknown) => { clearTimeout(timer); reject(error) },
      )
    })
  }

  /** Attach a no-op handler so an abandoned seam can never surface as unhandled. */
  function contain(work: Promise<unknown>): void {
    void work.then(() => undefined, () => undefined)
  }

  /** Clamp one derived budget into the seam contract's [min,max] window. */
  function clampBudget(value: number, min: number, max: number): number {
    if (!Number.isFinite(value)) return min
    return Math.min(max, Math.max(min, Math.round(value)))
  }

  /** Upstream startup budget of the live definition (mount seam). */
  function startupOf(serverName: string): number {
    return liveDefinition(serverName)?.startupTimeoutMs ?? SERVER_DEFAULTS.startupTimeoutMs
  }

  /** Upstream transport-closure budget of the live definition (teardown seams). */
  function closeOf(serverName: string): number {
    return liveDefinition(serverName)?.closeTimeoutMs ?? SERVER_DEFAULTS.closeTimeoutMs
  }

  /** Budget of one seat creation (upstream import + seat fiber activation). */
  function mountBudget(serverName: string): number {
    return Math.max(1, budgets.mountMs ?? clampBudget(startupOf(serverName), MOUNT_MIN_MS, SEAM_HARD_CAP_MS))
  }

  /** Budget of one mounted-instance teardown (closeTimeoutMs + 2 s, clamped). */
  function teardownBudget(serverName: string): number {
    return Math.max(1, budgets.teardownMs ?? clampBudget(closeOf(serverName) + 2_000, MOUNT_MIN_MS, SEAM_HARD_CAP_MS))
  }

  /** Budget of one seat-fiber teardown (cordis disposers are awaited upstream). */
  function seatDisposeBudget(serverName: string): number {
    return Math.max(1, budgets.seatDisposeMs ?? clampBudget(closeOf(serverName) + 2_000, MOUNT_MIN_MS, SEAM_HARD_CAP_MS))
  }

  /** Budget of one OAuth owner teardown. */
  function ownerDisposeBudget(serverName: string): number {
    return Math.max(1, budgets.oauthOwnerDisposeMs ?? clampBudget(closeOf(serverName) + 2_000, MOUNT_MIN_MS, SEAM_HARD_CAP_MS))
  }

  /** Budget of `owner.start` inside the authorize lane job. */
  function authorizeStartBudget(): number {
    return Math.min(AUTHORIZE_START_HARD_CAP_MS, Math.max(1, budgets.authorizeStartMs ?? AUTHORIZE_START_DEFAULT_MS))
  }

  /** Budget of `owner.cancel` inside the cancel lane job. */
  function cancelBudget(): number {
    return Math.min(CANCEL_HARD_CAP_MS, Math.max(1, budgets.cancelMs ?? CANCEL_DEFAULT_MS))
  }

  /** Budget of `credentials.deleteRecord` inside the sign-out lane job. */
  function deleteRecordBudget(): number {
    return Math.min(DELETE_RECORD_HARD_CAP_MS, Math.max(1, budgets.deleteRecordMs ?? DELETE_RECORD_DEFAULT_MS))
  }

  /** Budget of the pre-teardown probe drain. */
  function probeDrainBudget(): number {
    return Math.min(PROBE_DRAIN_HARD_CAP_MS, Math.max(1, budgets.probeDrainMs ?? PROBE_DRAIN_DEFAULT_MS))
  }

  /** Budget of one manual probe wait (probe timeout + close + margin, capped). */
  function probeWaitBudget(serverName: string, probeTimeoutMs: number): number {
    return Math.max(1, Math.min(SEAM_HARD_CAP_MS, probeTimeoutMs + closeOf(serverName) + 5_000))
  }

  /** The lane of one server (created lazily; FIFO). */
  function laneOf(serverName: string): Lane {
    let lane = lanes.get(serverName)
    if (lane === undefined) {
      lane = { tail: Promise.resolve(), queued: 0 }
      lanes.set(serverName, lane)
    }
    return lane
  }

  /** Take one global concurrency slot (waits FIFO while K jobs run). */
  function acquireJobSlot(): Promise<void> {
    if (activeJobs < maxConcurrentJobs) {
      activeJobs += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => { slotWaiters.push(resolve) })
  }

  /** Release the slot and hand it to the oldest waiter (never drops it). */
  function releaseJobSlot(): void {
    activeJobs = Math.max(0, activeJobs - 1)
    const next = slotWaiters.shift()
    if (next !== undefined) {
      activeJobs += 1
      next()
    }
  }

  /** One structured action log line (fixed enums/numbers/validated names only). */
  function logActionEvent(job: ChainJob, event: string, extra = ''): void {
    if (job.kind !== 'action' && event !== 'slow') return
    const action = job.action === undefined ? '' : ' action=' + job.action
    const id = job.actionId === undefined ? '' : ' id=' + job.actionId
    const message = ACTION_LOG_PREFIX + 'event=' + event + action + ' server=' + job.serverName + id +
      (extra === '' ? '' : ' ' + extra)
    if (event === 'failed' || event === 'abandoned' || event === 'slow') logger.warn(message)
    else logger.info(message)
  }

  /** Promote the journal entry of a job that just left the queue. */
  function markJournalRunning(job: ChainJob): void {
    if (job.actionId === undefined) return
    const entry = journal.get(job.actionId)
    if (entry === undefined || entry.state !== 'queued') return
    entry.state = 'running'
    entry.startedAt = job.startedAt ?? now()
    notifyStatusWaiters()
  }

  /** Age of the oldest QUEUED job (undefined while the queue is empty). */
  function oldestQueuedAgeMs(): number | undefined {
    if (queuedJobs.size === 0) return undefined
    let oldest = Number.POSITIVE_INFINITY
    for (const job of queuedJobs) oldest = Math.min(oldest, job.enqueuedAt)
    return Math.max(0, now() - oldest)
  }

  /** Lazily run the blocked-queue heartbeat (~1 line / blockedQueueMs, never per job). */
  function armBlockedHeartbeat(): void {
    if (blockedTimer !== undefined) return
    blockedTimer = setInterval(() => {
      if (queuedJobs.size === 0) {
        if (blockedTimer !== undefined) clearInterval(blockedTimer)
        blockedTimer = undefined
        return
      }
      const age = oldestQueuedAgeMs() ?? 0
      if (age < blockedQueueMs) return
      logger.warn(
        CHAIN_LOG_PREFIX + 'event=blocked queued=' + String(queuedJobs.size) +
        ' oldestQueuedAgeMs=' + String(Math.round(age)) + ' running=' + String(runningJobs.size),
      )
    }, Math.max(1_000, Math.min(30_000, blockedQueueMs)))
    blockedTimer.unref?.()
  }

  /**
   * Run one job on the server's serial lane. Jobs on DIFFERENT servers run in
   * parallel up to the global K; jobs on the same server keep FIFO order. Every
   * job has a queue deadline and every seam it awaits has a budget, so the lane
   * tail always advances.
   */
  function enqueueLane<T>(serverName: string, meta: JobMeta, work: () => Promise<T>): Promise<T> {
    if (disposed) return Promise.reject(new RuntimeActionError('internal', 'the manager is disposed'))
    const lane = laneOf(serverName)
    if (lane.queued >= laneCapacity) {
      return Promise.reject(new RuntimeActionError('conflict', 'the server action queue is full'))
    }
    const job: ChainJob = {
      id: (nextJobId += 1),
      kind: meta.kind,
      serverName,
      ...(meta.action === undefined ? {} : { action: meta.action }),
      ...(meta.actionId === undefined ? {} : { actionId: meta.actionId }),
      enqueuedAt: now(),
    }
    lane.queued += 1
    queuedJobs.add(job)
    armBlockedHeartbeat()
    logActionEvent(job, 'queued', 'queue=' + String(queuedJobs.size))
    let queueTimer: ReturnType<typeof setTimeout> | undefined
    if (queueDeadlineMs > 0) {
      queueTimer = setTimeout(() => {
        if (job.startedAt !== undefined) return
        job.abandoned = true
        logActionEvent(job, 'abandoned', 'reason=queue-timeout waitedMs=' + String(now() - job.enqueuedAt))
      }, queueDeadlineMs)
      queueTimer.unref?.()
    }
    const previous = lane.tail
    /** Read the mutable abandonment flag without narrowing it to a literal. */
    const isAbandoned = (): boolean => job.abandoned === true
    /** Leave the visible queue exactly once (timer + counters + projection). */
    const leaveQueue = (): void => {
      if (queueTimer !== undefined) {
        clearTimeout(queueTimer)
        queueTimer = undefined
      }
      lane.queued -= 1
      queuedJobs.delete(job)
    }
    const run = previous.then(async (): Promise<T> => {
      if (isAbandoned()) {
        leaveQueue()
        // The queue deadline fired before this job even started: no resource was
        // touched, so it can be abandoned safely.
        throw new RuntimeActionError('timeout', 'the action left the queue before the host budget')
      }
      if (meta.kind === 'action') {
        // C2/quarantine: a server that became unconfirmed while this job waited
        // rejects its still-queued actions with the fixed cleanup code instead
        // of executing a lifecycle step against quarantined resources. This
        // check stays BEFORE the slot is acquired so no throw can leak a slot.
        const queuedFor = records.get(serverName)
        if (queuedFor !== undefined && queuedFor.cleanupFailure !== undefined) {
          leaveQueue()
          throw new RuntimeActionError('cleanup', CLEANUP_MESSAGE)
        }
      }
      // Keep the job visible and queue-deadline-bound while it waits for a
      // global slot: a slot starved by wedged lanes is still a queue wait.
      try {
        await acquireJobSlot()
      } catch (error) {
        leaveQueue()
        throw error
      }
      leaveQueue()
      if (isAbandoned()) {
        releaseJobSlot()
        throw new RuntimeActionError('timeout', 'the action left the queue before the host budget')
      }
      job.startedAt = now()
      runningJobs.add(job)
      markJournalRunning(job)
      const slowTimer = setTimeout(() => {
        logActionEvent(job, 'slow', 'runMs=' + String(now() - (job.startedAt ?? now())))
      }, Math.max(1, slowJobMs))
      slowTimer.unref?.()
      logActionEvent(job, 'started', 'waitMs=' + String(job.startedAt - job.enqueuedAt))
      try {
        const value = await work()
        logActionEvent(
          job,
          'settled',
          'runMs=' + String(now() - (job.startedAt ?? now())) + ' totalMs=' + String(now() - job.enqueuedAt),
        )
        return value
      } catch (error) {
        const code = error instanceof RuntimeActionError ? error.code : 'internal'
        logActionEvent(
          job,
          'failed',
          'code=' + code + ' runMs=' + String(now() - (job.startedAt ?? now())),
        )
        throw error
      } finally {
        clearTimeout(slowTimer)
        runningJobs.delete(job)
        releaseJobSlot()
      }
    })
    lane.tail = run.then(() => undefined, () => undefined)
    return run
  }

  /** Wait until every job currently queued on one server's lane settles. */
  function flushLane(serverName: string): Promise<void> {
    return laneOf(serverName).tail
  }

  /** Job metadata of one action (the runAction ambient supplies the journal id). */
  function actionJobMeta(fallback: RuntimeActionKind): JobMeta {
    const ambient = ambientAction
    return {
      kind: 'action',
      action: ambient?.action ?? fallback,
      ...(ambient?.journalId === undefined ? {} : { actionId: ambient.journalId }),
    }
  }

  /** Enqueue one coalesced reconcile intent (latest-wins: the job re-reads the doc). */
  function enqueueReconcileIntent(serverName: string): void {
    if (disposed || reconcileQueued.has(serverName)) return
    reconcileQueued.add(serverName)
    void enqueueLane(serverName, { kind: 'reconcile' }, async () => {
      reconcileQueued.delete(serverName)
      pendingReconciles += 1
      try {
        if (!disposed) await reconcileServer(serverName)
      } finally {
        pendingReconciles -= 1
        // Old semantics: one applier membership re-judge after the pass settles.
        if (pendingReconciles === 0) safeApplierReconcile()
      }
    }).catch((error: unknown) => {
      reconcileQueued.delete(serverName)
      reportContained(error)
    })
  }

  // --- Action journal --------------------------------------------------------

  /** Newest-first journal ring of one server. */
  function journalRing(serverName: string): JournalEntry[] {
    return journalByServer.get(serverName) ?? []
  }

  /** Drop terminal entries past the TTL (bounded memory; never a live action). */
  function pruneJournal(): void {
    if (journal.size === 0) return
    const threshold = now() - journalTtlMs
    for (const [id, entry] of journal) {
      if (entry.settledAt === undefined || entry.settledAt > threshold) continue
      journal.delete(id)
      const ring = journalByServer.get(entry.serverName)
      if (ring === undefined) continue
      const next = ring.filter((candidate) => candidate.id !== id)
      if (next.length === 0) journalByServer.delete(entry.serverName)
      else journalByServer.set(entry.serverName, next)
    }
  }

  /** Project one journal entry onto the additive wire view (fixed fields only). */
  function actionViewOf(entry: JournalEntry): RuntimeActionView {
    const basis = entry.startedAt ?? entry.enqueuedAt
    return {
      id: entry.id,
      action: entry.action,
      state: entry.state,
      ...(entry.phase === undefined ? {} : { phase: entry.phase }),
      ...(entry.code === undefined ? {} : { code: entry.code }),
      ...(entry.startedAt === undefined ? {} : { startedAt: entry.startedAt }),
      ...(entry.settledAt === undefined ? {} : { settledAt: entry.settledAt }),
      ...(entry.settledAt === undefined ? {} : { durationMs: Math.max(0, entry.settledAt - basis) }),
      ...(entry.abandonedAt === undefined ? {} : { abandonedAt: entry.abandonedAt }),
    }
  }

  /** Record a new action in the per-server ring, enforcing the cap on terminal entries. */
  function insertJournalEntry(entry: JournalEntry): void {
    journal.set(entry.id, entry)
    const ring = journalRing(entry.serverName)
    ring.unshift(entry)
    journalByServer.set(entry.serverName, ring)
    let index = ring.length - 1
    while (ring.length > journalCap && index >= journalCap) {
      const candidate = ring[index]
      if (candidate !== undefined && candidate.state !== 'queued' && candidate.state !== 'running') {
        ring.splice(index, 1)
        journal.delete(candidate.id)
      }
      index -= 1
    }
  }

  /** Move one journal entry to its terminal state and wake status waiters. */
  function settleJournal(
    entry: JournalEntry,
    result?: RuntimeActionResult | RuntimeTestResult,
    failure?: RuntimeActionError,
  ): void {
    entry.settledAt = now()
    if (entry.signal !== undefined && entry.onAbort !== undefined) {
      entry.signal.removeEventListener('abort', entry.onAbort)
    }
    if (failure === undefined) {
      entry.state = 'settled'
      entry.result = result
      entry.phase = result !== undefined && 'phase' in result ? result.phase : projectedPhase(entry.serverName)
    } else {
      entry.state = 'failed'
      entry.code = failure.code
      entry.failure = failure
      entry.phase = projectedPhase(entry.serverName)
    }
    notifyStatusWaiters()
  }

  /**
   * Record caller-gone on a journal entry. This is NOT a cancel: the action may
   * still run and settle; only the HTTP waiter left (route deadline / transport
   * close). The record is what lets `?server=` reconcile the unknown outcome.
   */
  function watchAbandon(entry: JournalEntry, signal: AbortSignal | undefined): void {
    if (signal === undefined) return
    const mark = (): void => {
      if (entry.state !== 'queued' && entry.state !== 'running') return
      if (entry.abandonedAt !== undefined) return
      entry.abandonedAt = now()
      logger.warn(
        ACTION_LOG_PREFIX + 'event=abandoned action=' + entry.action + ' server=' + entry.serverName +
        ' id=' + entry.id + ' reason=caller-gone',
      )
      notifyStatusWaiters()
    }
    entry.signal = signal
    entry.onAbort = mark
    if (signal.aborted) mark()
    else signal.addEventListener('abort', mark, { once: true })
  }

  /** Most recent action recorded for one server (queued/running included). */
  function lastActionViewOf(serverName: string): RuntimeActionView | undefined {
    pruneJournal()
    const entry = journalRing(serverName)[0]
    return entry === undefined ? undefined : actionViewOf(entry)
  }

  /** Bounded newest-first action ring of one server (`?server=` views only). */
  function actionViewsOf(serverName: string): readonly RuntimeActionView[] | undefined {
    pruneJournal()
    const ring = journalRing(serverName)
    if (ring.length === 0) return undefined
    return ring.slice(0, journalCap).map(actionViewOf)
  }

  /** Additive scheduler health projection (full views only). */
  function chainView(): RuntimeChainView {
    const running: RuntimeChainJobView[] = []
    for (const job of runningJobs) {
      if (running.length >= 8) break
      running.push({
        kind: job.kind,
        ...(job.serverName === '' ? {} : { server: job.serverName }),
        ...(job.action === undefined ? {} : { action: job.action }),
        ...(job.actionId === undefined ? {} : { actionId: job.actionId }),
        elapsedMs: Math.max(0, now() - (job.startedAt ?? job.enqueuedAt)),
      })
    }
    const oldest = oldestQueuedAgeMs()
    return {
      queued: queuedJobs.size,
      ...(oldest === undefined ? {} : { oldestQueuedAgeMs: Math.round(oldest) }),
      running,
      blocked: running.some((job) => job.elapsedMs > slowJobMs),
    }
  }


  /** Deferred, contained capture publication (D2: never re-enters upstream sync). */
  const schedulePublish = (rec: ServerRecord): void => {
    if (rec.publishQueued === true) return
    rec.publishQueued = true
    queueMicrotask(() => {
      rec.publishQueued = false
      publishCaptures(rec)
    })
  }

  /** Publish the current capture generation to the applier (idempotent by version). */
  function publishCaptures(rec: ServerRecord): void {
    if (disposed || rec.retired || !rec.attached) return
    // A failed seam canary keeps the server degraded until a connected status
    // agrees again; re-publishing a generation would re-arm the inconsistent
    // table behind the failure phase.
    if (rec.seam !== undefined) return
    const seat = rec.seatRef
    if (seat === undefined || !seat.alive) return
    // Cheap version FIRST: the seat forwards its notification counter with every
    // capture change, so an unchanged generation (status-only wake-up, duplicate
    // notification) is a no-op without copying the snapshot map. A seat without
    // the counter (test fakes) falls back to the snapshot version below.
    if (rec.captureVersion !== undefined && rec.captureVersion === rec.publishedVersion) return
    let capture: CaptureSnapshot
    try {
      capture = seat.capture()
    } catch (error) {
      logger.warn('mcp-scope(' + rec.serverName + '): capture snapshot failed: ' + safeErrorText(error))
      return
    }
    if (capture.version === rec.publishedVersion) return
    rec.publishedVersion = capture.version
    rec.captureCount = capture.tools.size
    rec.truncated = capture.truncated
    rec.syncedAt = Date.now()
    try {
      applier.syncServerState(rec.serverName, { epoch: rec.epoch, capture })
      notifyStatusWaiters()
    } catch (error) {
      // The applier is synchronous and total; a throw must not escape into a
      // façade (upstream) path or a status observer.
      logger.error('mcp-scope(' + rec.serverName + '): could not publish the captured generation: ' + safeErrorText(error))
    }
  }

  /** Merge one cleanup result into the record; false when cleanup is unconfirmed. */
  function mergeCleanupFailure(rec: ServerRecord, result: McpCloseResult | undefined): boolean {
    if (result === undefined) return rec.cleanupFailure === undefined
    const confirmed = result.closeConfirmed && result.cleanupError === undefined
    if (confirmed) return rec.cleanupFailure === undefined
    const previous = rec.cleanupFailure
    const closeConfirmed = result.closeConfirmed && (previous === undefined || previous.closeConfirmed)
    const cleanupError = previous?.cleanupError ?? result.cleanupError
    rec.cleanupFailure = { closeConfirmed, ...(cleanupError === undefined ? {} : { cleanupError }) }
    return false
  }

  /** Whether the process latch still blocks the CURRENT definition of one server. */
  function processCleanupBlocked(serverName: string): boolean {
    const latched = PROCESS_CLEANUP_LATCH.get(serverName)
    if (latched === undefined) return false
    const def = liveDefinition(serverName)
    if (def === undefined) return false
    // A latch recorded while the row was absent (empty fingerprint) has no
    // definition to compare: a later re-add must not mount over resources the
    // abandoned teardown may still own. Only a Host restart clears it.
    if (latched === '') return true
    if (latched === fingerprintDefinition(def)) return true
    // A changed definition names new resources: the stale latch no longer applies.
    PROCESS_CLEANUP_LATCH.delete(serverName)
    return false
  }

  /** Latch one server whose teardown could not be confirmed (module-level). */
  function markProcessCleanupUnknown(serverName: string): void {
    const def = liveDefinition(serverName)
    PROCESS_CLEANUP_LATCH.set(serverName, def === undefined ? '' : fingerprintDefinition(def))
  }

  /**
   * Materialise the process latch onto a record. Returns true when the CURRENT
   * definition is blocked. A definition change releases a latch that only ever
   * came from the process map (see {@link ServerRecord.cleanupFromProcess}); a
   * latch established by a real unconfirmed teardown stays terminal (D6).
   */
  function materializeProcessLatch(rec: ServerRecord): boolean {
    if (!processCleanupBlocked(rec.serverName)) return false
    const def = liveDefinition(rec.serverName)
    mergeCleanupFailure(rec, { closeConfirmed: false })
    rec.cleanupFromProcess = def === undefined ? '' : fingerprintDefinition(def)
    warnCleanup(rec)
    return true
  }

  /** Warn once about a record whose teardown is unconfirmed (D6 guard row). */
  function warnCleanup(rec: ServerRecord): void {
    if (rec.cleanupWarned === true) return
    rec.cleanupWarned = true
    logger.warn('mcp-scope(' + rec.serverName + '): cleanup is incomplete; the server is blocked from remounting until the plugin or Host restarts')
  }

  /** Current tool-loading mode of a record (resolved config first). */
  function toolLoadingOf(rec: ServerRecord, def?: ServerDef): 'eager' | 'on-demand' {
    return rec.config?.value.toolLoading ?? def?.toolLoading ?? SERVER_DEFAULTS.toolLoading
  }

  /** Resolved reconnect policy of a record (for attempts/maxAttempts projection). */
  function maxAttemptsOf(rec: ServerRecord): number {
    return rec.config?.value.reconnect?.maxAttempts ?? RECONNECT_DEFAULTS.maxAttempts
  }

  /** The ONE resolved config per definition: mount/probe/authorization reuse it (S6). */
  function resolveClientConfig(rec: ServerRecord, def: ServerDef, seat: ServerSeat): McpClientConfig {
    const fp = fingerprintDefinition(def)
    const cached = rec.config
    if (cached !== undefined && cached.fingerprint === fp) return cached.value
    const value = resolveDefinitionConfig(def, seat.host, { warn: (message) => logger.warn(message) })
    rec.config = { fingerprint: fp, value }
    return value
  }

  /**
   * Create (once) and return the live seat of one record. Bounded by the mount
   * budget: the upstream import and the seat-fiber activation are both raceed;
   * an abandoned seat is reaped the moment it settles (never mounted, never
   * recorded) and a pending seat teardown is awaited first (H2b: no second live
   * seat/host for one serverName).
   */
  async function ensureSeat(rec: ServerRecord): Promise<ServerSeat> {
    const name = rec.serverName
    const budgetMs = mountBudget(name)
    const pendingTeardown = seatTeardowns.get(name)
    if (pendingTeardown !== undefined) {
      const settled = await withBudget(pendingTeardown, budgetMs)
      if (settled === BUDGET_EXPIRED) {
        throw new RuntimeActionError('cleanup', 'the previous seat teardown did not settle before the host budget')
      }
    }
    if (rec.cleanupFailure !== undefined) {
      warnCleanup(rec)
      throw new RuntimeActionError('cleanup', CLEANUP_MESSAGE)
    }
    if (processCleanupBlocked(name)) {
      if (materializeProcessLatch(rec)) throw new RuntimeActionError('cleanup', CLEANUP_MESSAGE)
    }
    if (rec.seatRef !== undefined && rec.seatRef.alive) return rec.seatRef
    if (rec.seat !== undefined) {
      const pending = rec.seat
      const outcome = await withBudget(pending.then((seat) => seat, () => undefined), budgetMs)
      if (outcome === BUDGET_EXPIRED) {
        throw new RuntimeActionError('timeout', 'the server seat did not settle before the host budget')
      }
      const seat = outcome
      if (seat !== undefined && seat.alive) {
        rec.seatRef = seat
        return seat
      }
      // The failed promise is dropped so the next action retries, but only if
      // no later caller installed a fresh creation meanwhile.
      if (rec.seat === pending) {
        rec.seat = undefined
        if (rec.seatRef === undefined) rec.seatRef = undefined
      }
    }
    if (disposed) throw new Error('mcp-scope: the manager is disposed')
    // Single-flight the WHOLE creation: two callers (a probe lease and a lane
    // mount) must never create two seat fibers for one serverName. The promise
    // is installed synchronously before the first await; a caller that arrives
    // later joins it through the `rec.seat` branch above.
    let creation: Promise<ServerSeat> | undefined = rec.seat as Promise<ServerSeat> | undefined
    if (creation === undefined) {
      creation = (async (): Promise<ServerSeat> => {
        const upstreamPending = (options.upstream ?? loadUpstreamMcpClient)()
        const loaded = await withBudget(upstreamPending, budgetMs)
        if (loaded === BUDGET_EXPIRED) {
          contain(upstreamPending)
          throw new RuntimeActionError('load', 'the official MCP client host did not load before the host budget')
        }
        if (disposed) throw new Error('mcp-scope: the manager is disposed')
        const upstream = loaded
        const seatEpoch = nextSeatEpoch(name)
        const deps: SeatDeps = {
          ctx,
          upstream,
          credentials: realCredentials(),
          logger,
          serverName: name,
          epoch: seatEpoch,
          onCaptureChanged: (_peek, version) => {
            // The cheap version travels with the notification; publishCaptures
            // compares it before copying the snapshot (H5).
            if (version !== undefined) rec.captureVersion = version
            schedulePublish(rec)
          },
          hooks: {
            agentOf: (scope) => agentOf(scope),
            admit: (agent, definition) => applier.admit(agent, definition),
            isApplied: (agent, serverName) => applier.isApplied(agent, serverName),
            ...(liveDefinition(name)?.maxSyncTools === undefined
              ? {}
              : { maxSyncTools: liveDefinition(name)!.maxSyncTools }),
          },
        }
        const factory = options.seatFactory ?? createServerSeat
        return await factory(deps)
      })()
      rec.seat = creation
    }
    const pendingSeat: Promise<ServerSeat> = creation
    const outcome = await withBudget<ServerSeat | undefined>(pendingSeat.then((seat) => seat, () => undefined), budgetMs)
    if (outcome === BUDGET_EXPIRED) {
      // Late reaper: the abandoned seat must never enter the record or live on,
      // unless another caller adopted the same creation in the meantime.
      contain(pendingSeat.then((seat) => {
        if (rec.seatRef === seat) {
          if (rec.seat === creation) rec.seat = undefined
          return
        }
        if (rec.seat === creation) rec.seat = undefined
        if (rec.instance !== undefined || !seat.alive) return
        logger.warn('mcp-scope(' + name + '): a late seat settled after its mount budget and is being reaped')
        void seat.disposeSeat().catch(() => undefined)
      }, () => {
        if (rec.seat === creation) rec.seat = undefined
      }))
      throw new RuntimeActionError('timeout', 'the server seat did not settle before the host budget')
    }
    const seat = outcome
    if (seat === undefined) {
      if (rec.seat === creation) rec.seat = undefined
      throw new Error('mcp-scope: the server seat did not become usable')
    }
    try {
      if (!seat.alive) {
        rec.seat = undefined
        throw new Error('mcp-scope: the server seat was disposed before it became usable')
      }
      rec.seatRef = seat
      return seat
    } catch (error) {
      rec.seat = undefined
      throw error
    }
  }

  /**
   * Dispose the current seat (all capture/instance/host effects die with its
   * fiber). Every seam is bounded (probe drain, OAuth owner, pending seat, seat
   * fiber); an unconfirmed seam converts to the per-server cleanup latch
   * (failed{cleanup}) and the late settlement is only logged (I5: no automatic
   * recovery). Concurrent calls coalesce on ONE teardown promise (H2b).
   */
  async function dropSeat(rec: ServerRecord): Promise<void> {
    const name = rec.serverName
    const running = seatTeardowns.get(name)
    if (running !== undefined) {
      await running
      return
    }
    const teardown = dropSeatInternal(rec)
    seatTeardowns.set(name, teardown)
    try {
      await teardown
    } finally {
      if (seatTeardowns.get(name) === teardown) seatTeardowns.delete(name)
    }
  }

  /** The actual seat teardown (caller owns the per-server coalescing promise). */
  async function dropSeatInternal(rec: ServerRecord): Promise<void> {
    const name = rec.serverName
    // Detach the seat BEFORE awaiting anything. A settings write can enable the
    // row while disposeOwner is pending; if rec.seatRef stayed set, beginMount
    // would reuse this seat and the later dispose would kill the fresh mount
    // (leaving rec.instance pointing at a dead instance = false connected).
    const pendingSeat = rec.seat
    const seat = rec.seatRef
    rec.seat = undefined
    rec.seatRef = undefined
    rec.seatFingerprint = undefined
    rec.publishedVersion = undefined
    const pendingProbes = [...rec.probes.values()]
    for (const controller of [...rec.probes.keys()]) controller.abort()
    rec.probes.clear()
    const drained = await withBudget(Promise.allSettled(pendingProbes).then(() => undefined), probeDrainBudget())
    if (drained === BUDGET_EXPIRED) {
      // Bounded drain: a probe that ignores its abort must not wedge the teardown.
      contain(Promise.allSettled(pendingProbes))
      logger.warn('mcp-scope(' + name + '): the probe drain exceeded its budget during seat teardown; continuing')
    }
    // The OAuth owner's attempt effects (callback listener, flow registration)
    // live on the seat fiber: retire and dispose it while the fiber is still
    // live, otherwise its effect disposers abort the attempt but lose the
    // bounded cleanup result the lifecycle owes the manager.
    try {
      const ownerPending = oauth.disposeOwner(name)
      const ownerOutcome = await withBudget(ownerPending, ownerDisposeBudget(name))
      if (ownerOutcome === BUDGET_EXPIRED) {
        contain(ownerPending)
        mergeCleanupFailure(rec, { closeConfirmed: false })
        markProcessCleanupUnknown(name)
        warnCleanup(rec)
        logger.warn('mcp-scope(' + name + '): the OAuth owner cleanup exceeded its budget during seat teardown')
      } else if (ownerOutcome !== undefined && (!ownerOutcome.closeConfirmed || ownerOutcome.cleanupError !== undefined)) {
        mergeCleanupFailure(rec, ownerOutcome)
        warnCleanup(rec)
      }
    } catch (error) {
      logger.warn('mcp-scope(' + name + '): the OAuth owner could not be disposed: ' + safeErrorText(error))
    }
    let target = seat
    if (target === undefined && pendingSeat !== undefined) {
      const outcome = await withBudget(pendingSeat.catch((): undefined => undefined), mountBudget(name))
      if (outcome === BUDGET_EXPIRED) {
        mergeCleanupFailure(rec, { closeConfirmed: false })
        markProcessCleanupUnknown(name)
        warnCleanup(rec)
        logger.warn('mcp-scope(' + name + '): a pending seat did not settle before its teardown budget')
        return
      }
      target = outcome
    }
    if (target === undefined) return
    const seatPending = target.disposeSeat()
    const seatOutcome = await withBudget(seatPending, seatDisposeBudget(name))
    if (seatOutcome === BUDGET_EXPIRED) {
      contain(seatPending)
      mergeCleanupFailure(rec, { closeConfirmed: false })
      markProcessCleanupUnknown(name)
      warnCleanup(rec)
      logger.warn('mcp-scope(' + name + '): the seat fiber teardown exceeded its budget; the server is quarantined')
    } else {
      // A throwing seat teardown was already contained by the promise above.
      contain(seatPending)
    }
  }

  /** Read the live document row of one server (last duplicate wins). */
  function liveDefinition(serverName: string): ServerDef | undefined {
    return lastDefinitionOf(options.getDoc().servers, serverName)
  }

  /**
   * Shared D6 cleanup guard of every action: the record latch OR the process
   * latch (materialised onto the record) blocks with the fixed 409 cleanup code.
   * Never mounts, never retries: only a plugin/Host restart or a changed
   * definition releases it (I5).
   */
  function cleanupGuard(serverName: string): void {
    if (records.get(serverName)?.cleanupFailure === undefined && !processCleanupBlocked(serverName)) return
    const target = records.get(serverName) ?? ensureRecord(serverName)
    if (target.cleanupFailure === undefined) materializeProcessLatch(target)
    warnCleanup(target)
    throw new RuntimeActionError('cleanup', CLEANUP_MESSAGE)
  }

  /**
   * The live OAuth row of one server, or a fixed business failure. The three
   * OAuth actions validate against the DOCUMENT (not a runtime record): a
   * globally disabled or never-mounted server must still be authorizable.
   */
  function requireOAuthDefinition(serverName: string): StreamableHttpServerDef {
    const def = liveDefinition(serverName)
    if (def === undefined) throw new RuntimeActionError('not-found', 'server is not configured')
    const oauthDef = oauthDefinitionOf(def)
    if (oauthDef === undefined) {
      throw new RuntimeActionError('oauth-not-configured', OAUTH_ACTION_MESSAGES['oauth-not-configured'])
    }
    cleanupGuard(serverName)
    return oauthDef
  }

  /**
   * The live OAuth binding of one server: the SEAT's own host reference (never a
   * second host), the ONE resolved config shared with mount/probe (S6), and the
   * definition fingerprint the binding is valid for. Any mismatch reads as "no
   * binding" so a stale owner can never serve a view.
   */
  function oauthBinding(serverName: string): ResolvedOAuthBinding | undefined {
    if (disposed) return undefined
    const rec = records.get(serverName)
    const seat = rec?.seatRef
    if (rec === undefined || seat === undefined || !seat.alive) return undefined
    const def = oauthDefinitionOf(liveDefinition(serverName))
    if (def === undefined) return undefined
    const fingerprint = fingerprintDefinition(def)
    const cached = rec.config
    if (cached === undefined || cached.fingerprint !== fingerprint) return undefined
    const config = cached.value
    if (config.transport !== 'streamable-http' || config.oauth === undefined) return undefined
    // The SAME resolved config object mount/probe use (S6); the narrowing above
    // is what establishes the OAuth block, the assertion only carries it.
    return { serverName, host: seat.host, config: config as ResolvedOAuthBinding['config'], fingerprint }
  }

  /**
   * Ensure the seat and its ONE resolved configuration for a definition without
   * mounting an instance. This is the LAZY provisioning path of the authorize
   * action (a globally disabled or never-mounted OAuth row): reconcile never
   * creates a seat for a disabled row.
   */
  async function provisionSeat(rec: ServerRecord, def: ServerDef): Promise<ServerSeat> {
    if (disposed) throw new Error('mcp-scope: the manager is disposed')
    const fingerprint = fingerprintDefinition(def)
    if (rec.seatRef !== undefined && rec.seatFingerprint !== undefined && rec.seatFingerprint !== fingerprint) {
      // A changed definition replaces the seat (which retires its OAuth owner).
      await dropSeat(rec)
    }
    const seat = await ensureSeat(rec)
    resolveClientConfig(rec, def, seat)
    rec.seatFingerprint = fingerprint
    return seat
  }

  /**
   * The lazy authorize provisioning: make sure a live binding exists before the
   * registry starts a flow (the ONLY place a globally disabled OAuth row gets a
   * seat + private host). A provisioning failure degrades to a fixed code (the
   * cause stays host-side) — the route never sees an activation message.
   */
  async function ensureOAuthBinding(serverName: string, def: StreamableHttpServerDef): Promise<void> {
    if (oauthBinding(serverName) !== undefined) return
    const rec = ensureRecord(serverName)
    cleanupGuard(serverName)
    try {
      await provisionSeat(rec, def)
    } catch (error) {
      rec.loadError = classifyActivationFailure(error)
      logger.error('mcp-scope(' + serverName + '): the OAuth seat could not be provisioned: ' + safeErrorText(error))
      throw new RuntimeActionError('oauth-unavailable', OAUTH_ACTION_MESSAGES['oauth-unavailable'])
    }
    if (oauthBinding(serverName) === undefined) {
      throw new RuntimeActionError('oauth-unavailable', OAUTH_ACTION_MESSAGES['oauth-unavailable'])
    }
    // F1: a FAILED lazy provision leaves the activation-failure marker that makes
    // reconcile skip a never-mounted row. A later SUCCESSFUL authorize must clear
    // it, or the row stays failed{load} forever and an enable never auto-mounts
    // (only an explicit connect would recover). beginMount clears it again on an
    // activated mount.
    rec.loadError = undefined
  }

  /** Mount a fresh instance when the server should hold one (the lifecycle port's mount verb). */
  async function mountLive(serverName: string): Promise<void> {
    if (disposed) return
    const doc = options.getDoc()
    const def = liveDefinition(serverName)
    if (def === undefined || isServerDisabled(doc, serverName) || manualStopped.has(serverName)) return
    const rec = records.get(serverName)
    if (rec === undefined || rec.cleanupFailure !== undefined || rec.instance !== undefined) return
    await beginMount(rec, def)
  }

  /** Terminal-enough phases of an authorization attempt (the bounded wait stops here). */
  function authorizationSettled(phase: OAuthAttemptView['phase']): boolean {
    return phase === 'waiting-browser' || phase === 'authorized' || phase === 'cancelled' || phase === 'failed'
  }

  /**
   * Bounded wait for the attempt to leave `starting` (the UI opens the page from
   * the action response; ADR-8 forbids a fast browser poll). Runs outside the
   * lanes and never waits past {@link AUTHORIZE_WAIT_MS}.
   */
  async function awaitAuthorizationView(serverName: string, initial: OAuthAttemptView): Promise<OAuthAttemptView> {
    let view = initial
    const deadline = Date.now() + AUTHORIZE_WAIT_MS
    while (!authorizationSettled(view.phase) && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, AUTHORIZE_POLL_MS)
      })
      if (disposed) break
      const next = oauth.attemptView(serverName)
      if (next === undefined) break
      view = next
    }
    return view
  }

  /** Update the seam canary on a connected status (eager generations only). */
  function checkSeam(rec: ServerRecord, status: Extract<McpConnectionStatus, { state: 'connected' }>): void {
    const seat = rec.seatRef
    if (seat === undefined || !seat.alive) return
    let capture: CaptureSnapshot
    try {
      capture = seat.capture()
    } catch (error) {
      logger.warn('mcp-scope(' + rec.serverName + '): seam canary could not read the capture: ' + safeErrorText(error))
      return
    }
    if (toolLoadingOf(rec) !== 'eager') {
      // On-demand counts the loader plus the catalog, so a count mismatch is not
      // a capture defect (invariant 7 exemption).
      if (rec.seam !== undefined) rec.seam = undefined
      return
    }
    const captured = capture.tools.size
    if (!capture.truncated && status.toolCount !== captured) {
      const firstMismatch = rec.seam === undefined
      rec.seam = { captured, reported: status.toolCount }
      if (firstMismatch) {
        logger.error('mcp-scope(' + rec.serverName + '): the captured tool generation (' + captured + ') disagrees with the instance (' + status.toolCount + '); degrading to failed/seam')
        // Explicit degradation (invariant 7): never serve a silent empty table.
        try {
          applier.removeServer(rec.serverName)
        } catch (error) {
          logger.error('mcp-scope(' + rec.serverName + '): could not revoke the mismatched generation: ' + safeErrorText(error))
        }
      }
      return
    }
    if (rec.seam !== undefined) {
      rec.seam = undefined
      // Force one re-publish even if the capture version did not move.
      rec.publishedVersion = undefined
      logger.info('mcp-scope(' + rec.serverName + '): the captured tool generation agrees with the instance again')
      schedulePublish(rec)
    }
  }

  /** Store one upstream status and react to the transitions that own guards/canaries. */
  function onUpstreamStatus(rec: ServerRecord, status: McpConnectionStatus): void {
    if (disposed || rec.retired) return
    rec.status = status
    notifyStatusWaiters()
    if (status.state === 'failed' && status.reason === 'unclosed-generation') {
      mergeCleanupFailure(rec, rec.handle?.closure())
    }
    if (status.state === 'connected') checkSeam(rec, status)
    schedulePublish(rec)
  }

  /** Attach the status observer of a settled instance (ready continuation). */
  function attachStatus(rec: ServerRecord, instance: McpServerInstance, handle: McpConnectionStatusHandle): void {
    if (disposed || rec.retired || rec.instance !== instance) return
    rec.attached = true
    rec.handle = handle
    try {
      rec.detachStatus = handle.onChange((status) => onUpstreamStatus(rec, status))
    } catch (error) {
      logger.warn('mcp-scope(' + rec.serverName + '): status observer could not be attached: ' + safeErrorText(error))
    }
    onUpstreamStatus(rec, handle.current())
    schedulePublish(rec)
  }

  /** Record an activation rejection: fixed code, capture reset, cleanup result drained. */
  function onActivationFailure(rec: ServerRecord, instance: McpServerInstance, error: unknown): void {
    if (disposed || rec.retired || rec.instance !== instance) return
    // The late cleanup result below runs after this instance is detached; a
    // remount in the meantime owns a fresh epoch/instance, so its record must
    // never absorb the old activation's cleanup result.
    const failureEpoch = rec.epoch
    rec.attached = false
    rec.instance = undefined
    rec.handle = undefined
    rec.detachStatus?.()
    rec.detachStatus = undefined
    rec.status = undefined
    rec.loadError = classifyActivationFailure(error)
    notifyStatusWaiters()
    // The resolved config is kept: it is defined by the definition alone, and
    // mount/probe/authorization must keep sharing ONE validation result until
    // the definition changes (S6).
    rec.captureCount = 0
    rec.truncated = false
    rec.publishedVersion = undefined
    rec.seam = undefined
    try {
      rec.seatRef?.resetCapture()
    } catch (resetError) {
      logger.warn('mcp-scope(' + rec.serverName + '): capture reset after activation failure failed: ' + safeErrorText(resetError))
    }
    logger.error('mcp-scope(' + rec.serverName + '): server activation failed (' + rec.loadError + '): ' + safeErrorText(error))
    void instance.dispose().then(
      (result) => {
        // H4: the ready continuation must NOT wait behind a busy lane/chain —
        // the merge is synchronous record bookkeeping, but a remounted record
        // (new epoch or a live instance) must never absorb the stale result.
        if (disposed || rec.retired || rec.epoch !== failureEpoch || rec.instance !== undefined) return
        mergeCleanupFailure(rec, result)
        notifyStatusWaiters()
      },
      (disposeError: unknown) => {
        logger.warn('mcp-scope(' + rec.serverName + '): instance disposal after activation failure failed: ' + safeErrorText(disposeError))
      },
    )
  }

  /** Ready continuation: attach the status observer or record the classified failure. */
  function observeReady(rec: ServerRecord, instance: McpServerInstance): void {
    void instance.ready.then(
      (handle) => {
        // H4: attach DIRECTLY (guarded by disposed/retired/instance identity).
        // Enqueuing this continuation made a ready instance stay `connecting`
        // for as long as another server's teardown held the global chain.
        attachStatus(rec, instance, handle)
      },
      (error: unknown) => {
        onActivationFailure(rec, instance, error)
      },
    )
  }

  /**
   * Mount one fresh instance of `def` (caller holds the server's lane).
   * Definition changes replace the seat; a same-name official-plane server is a
   * fixed conflict (pre-check + mount-race classification).
   */
  async function beginMount(rec: ServerRecord, def: ServerDef): Promise<void> {
    if (disposed) return
    if (rec.cleanupFailure !== undefined) {
      warnCleanup(rec)
      return
    }
    if (processCleanupBlocked(rec.serverName)) {
      // A previous plugin generation could not confirm this server's teardown:
      // never mount the same definition again (I5); a changed definition clears
      // the stale latch inside processCleanupBlocked.
      materializeProcessLatch(rec)
      return
    }
    const fp = fingerprintDefinition(def)
    if (rec.seatRef !== undefined && rec.seatFingerprint !== undefined && rec.seatFingerprint !== fp) {
      await dropSeat(rec)
    }
    let seat: ServerSeat
    try {
      seat = await ensureSeat(rec)
    } catch (error) {
      rec.loadError = classifyActivationFailure(error)
      logger.error('mcp-scope(' + rec.serverName + '): the server seat failed to activate: ' + safeErrorText(error))
      return
    }
    // NOTE: rec.retired is intentionally true here on a remount (the previous
    // instance was just unmounted); only a manager dispose aborts the mount.
    if (disposed) return
    const conflict = assertNoManagedConflict(rec.serverName)
    if (conflict !== undefined) {
      rec.loadError = 'conflict'
      throw conflict
    }
    let config: McpClientConfig
    try {
      config = resolveClientConfig(rec, def, seat)
    } catch (error) {
      rec.loadError = classifyActivationFailure(error)
      logger.error('mcp-scope(' + rec.serverName + '): the server configuration was refused: ' + safeErrorText(error))
      return
    }
    rec.retired = false
    rec.attached = false
    rec.seatFingerprint = fp
    rec.defFingerprint = fp
    rec.loadError = undefined
    rec.seam = undefined
    rec.cleanupWarned = undefined
    rec.epoch = nextEpoch(rec.serverName)
    let instance: McpServerInstance
    try {
      instance = seat.mount(config)
    } catch (error) {
      rec.loadError = classifyActivationFailure(error)
      logger.error('mcp-scope(' + rec.serverName + '): the server could not be mounted: ' + safeErrorText(error))
      return
    }
    rec.instance = instance
    // Optimistic seed: the card shows `connecting` while the handshake settles.
    rec.status = { state: 'connecting', attempt: 0 }
    notifyStatusWaiters()
    logger.info('mcp-scope(' + rec.serverName + '): server started (' + (def.transport === 'stdio' ? 'stdio' : 'streamable-http') + ')')
    observeReady(rec, instance)
  }

  /**
   * Stop one instance and revoke (optionally) its published generation.
   * Idempotent and total: it never throws, merges cleanup failures, and returns
   * whether cleanup is confirmed (unconfirmed blocks remounting until restart).
   */
  async function unmount(rec: ServerRecord, revokeFirst: boolean): Promise<boolean> {
    rec.retired = true
    rec.attached = false
    const pendingProbes = [...rec.probes.values()]
    for (const controller of [...rec.probes.keys()]) controller.abort()
    rec.probes.clear()
    // Drain before disposing the seat/host the probe uses (upstream allSettled).
    // Bounded (H3): a probe that ignores its abort must not wedge the teardown;
    // the late result is discarded (the caller's test already returned timeout).
    const drained = await withBudget(Promise.allSettled(pendingProbes).then(() => undefined), probeDrainBudget())
    if (drained === BUDGET_EXPIRED) {
      contain(Promise.allSettled(pendingProbes))
      logger.warn('mcp-scope(' + rec.serverName + '): the probe drain exceeded its budget; continuing the teardown')
    }
    rec.detachStatus?.()
    rec.detachStatus = undefined
    const instance = rec.instance
    rec.instance = undefined
    rec.handle = undefined
    // Bounded instance teardown (upstream closeTimeoutMs is only the connection
    // cleanup; its outer fiber disposal is unbounded). An expired budget is an
    // unconfirmed cleanup -> per-server quarantine (I5), never a silent continue.
    const disposal = disposeServerInstance(instance)
    const disposalOutcome = await withBudget(disposal, teardownBudget(rec.serverName))
    if (disposalOutcome === BUDGET_EXPIRED) {
      contain(disposal.then((result) => {
        if (result !== undefined && result.closeConfirmed && result.cleanupError === undefined) {
          // Late confirmation is only logged: no auto-recovery out of quarantine.
          logger.warn('mcp-scope(' + rec.serverName + '): the instance teardown confirmed after its budget; the cleanup latch is retained')
        }
      }))
      mergeCleanupFailure(rec, { closeConfirmed: false })
      markProcessCleanupUnknown(rec.serverName)
      warnCleanup(rec)
    } else {
      mergeCleanupFailure(rec, disposalOutcome)
    }
    try {
      rec.seatRef?.resetCapture()
    } catch (error) {
      logger.warn('mcp-scope(' + rec.serverName + '): capture reset during stop failed: ' + safeErrorText(error))
    }
    rec.status = undefined
    rec.publishedVersion = undefined
    rec.captureCount = 0
    notifyStatusWaiters()
    rec.truncated = false
    rec.syncedAt = undefined
    rec.seam = undefined
    if (revokeFirst) {
      try {
        applier.removeServer(rec.serverName)
      } catch (error) {
        logger.error('mcp-scope(' + rec.serverName + '): could not revoke the server: ' + safeErrorText(error))
      }
    }
    if (instance !== undefined) logger.info('mcp-scope(' + rec.serverName + '): server stopped')
    return rec.cleanupFailure === undefined
  }

  /** Unmount then mount the live definition (manual restart / definition change). */
  async function remount(rec: ServerRecord): Promise<void> {
    const clean = await unmount(rec, false)
    if (!clean) {
      warnCleanup(rec)
      return
    }
    if (disposed) return
    const doc = options.getDoc()
    const live = doc.servers.find((entry) => entry.serverName === rec.serverName)
    if (live === undefined || isServerDisabled(doc, rec.serverName)) return
    await beginMount(rec, live)
  }

  /** Manual-latch clearing rule: only a definition change revives a stopped server. */
  function latchBlocks(serverName: string, fp: string): boolean {
    const stoppedAt = manualStopped.get(serverName)
    if (stoppedAt === undefined) return false
    if (stoppedAt === fp) return true
    manualStopped.delete(serverName)
    return false
  }

  /** Conflict pre-check against the read-only official manager plane (ADR-6). */
  function assertNoManagedConflict(serverName: string): RuntimeActionError | undefined {
    if (options.managedNames === undefined) return undefined
    try {
      const names = options.managedNames()
      return names.includes(serverName) ? new RuntimeActionError('conflict', CONFLICT_MESSAGE) : undefined
    } catch (error) {
      // Absent/broken official manager degrades to no pre-check; the mount-race
      // classification still catches a real collision.
      logger.warn('mcp-scope: the official manager plane could not be read: ' + safeErrorText(error))
      return undefined
    }
  }

  /** Create or return the tracked record of one serverName. */
  function ensureRecord(serverName: string): ServerRecord {
    let rec = records.get(serverName)
    if (rec === undefined) {
      rec = {
        serverName,
        defFingerprint: '',
        epoch: 0,
        retired: false,
        attached: false,
        captureCount: 0,
        truncated: false,
        probes: new Map<AbortController, Promise<unknown>>(),
      }
      records.set(serverName, rec)
      // Re-materialise a process latch left by an earlier plugin generation so
      // the row reports failed{cleanup} and every action answers 409 cleanup
      // until the Host (or a changed definition) releases it.
      materializeProcessLatch(rec)
    }
    return rec
  }

  /** Guard shared by every action: configured, not globally disabled, cleanup confirmed. */
  function assertActionable(serverName: string): ServerDef {
    const def = liveDefinition(serverName)
    if (def === undefined) throw new RuntimeActionError('not-found', 'server is not configured')
    const doc = options.getDoc()
    if (isServerDisabled(doc, serverName)) throw new RuntimeActionError('disabled', 'server is disabled')
    cleanupGuard(serverName)
    return def
  }

  /**
   * Guard for probe/test actions: configured and cleanup-confirmed, but a
   * globally disabled or manually stopped row is PROBEABLE (official manager
   * parity: test before enabling). Connect/restart keep {@link assertActionable}.
   */
  function assertProbeable(serverName: string): ServerDef {
    const def = liveDefinition(serverName)
    if (def === undefined) throw new RuntimeActionError('not-found', 'server is not configured')
    cleanupGuard(serverName)
    return def
  }

  /** Display-only server identity: control chars stripped, 64-char cap. */
  function probeInfoOf(info: { name?: unknown; version?: unknown } | undefined): { name: string; version: string } | undefined {
    if (info === undefined) return undefined
    const name = typeof info.name === 'string' ? sanitizeLogText(info.name, 64) : ''
    const version = typeof info.version === 'string' ? sanitizeLogText(info.version, 64) : ''
    if (name === '' && version === '') return undefined
    return { name, version }
  }

  /** Fold one thrown action failure into the wire's business failure. */
  function asActionError(error: unknown): RuntimeActionError {
    if (error instanceof RuntimeActionError) return error
    // The OAuth registry reports fixed business codes only; its cause is a
    // host-side diagnostic that never crosses the wire.
    if (error instanceof OAuthActionError) return new RuntimeActionError(error.code, error.message)
    // Fixed wire message: the cause (host/upstream text) stays host-side.
    void error
    return new RuntimeActionError('internal', 'action failed')
  }

  /** Projected phase of one server (used as the action result). */
  function projectedPhase(serverName: string): RuntimePhase {
    const view = runtimeStatus(serverName)
    return view.servers[0]?.phase ?? 'unknown'
  }

  /** Plain-value projection of one tracked record (the pure projector's input). */
  function statusRecordOf(rec: ServerRecord | undefined): StatusProjectionRecord | undefined {
    if (rec === undefined) return undefined
    return {
      maxAttempts: maxAttemptsOf(rec),
      cleanupFailure: rec.cleanupFailure !== undefined,
      loadError: rec.loadError,
      seam: rec.seam,
      status: rec.status,
      syncedAt: rec.syncedAt,
      captureCount: rec.captureCount,
    }
  }

  /**
   * Project one live document row (or tracked orphan) onto the frozen wire view,
   * including the additive action journal: `lastAction` on every row and the
   * bounded `actions` ring only on a `?server=` (single) view.
   */
  function projectRow(
    serverName: string,
    oauthConfigured: boolean,
    disabled: boolean,
    configured: boolean,
    includeActions = false,
  ): ServerRuntimeView {
    const row = projectStatus({
      serverName,
      record: statusRecordOf(records.get(serverName)),
      oauthConfigured,
      disabled,
      configured,
      manualStopped: manualStopped.has(serverName),
      authorization: oauthConfigured ? oauth.attemptView(serverName) : undefined,
    })
    const lastAction = lastActionViewOf(serverName)
    const actions = includeActions ? actionViewsOf(serverName) : undefined
    return {
      ...row,
      ...(lastAction === undefined ? {} : { lastAction }),
      ...(actions === undefined ? {} : { actions }),
    }
  }

  /** Whole-document status projection (pure read of live doc + tracked records). */
  function runtimeStatus(serverName?: string): RuntimeStatusView {
    const doc = options.getDoc()
    const servers: ServerRuntimeView[] = []
    const inDoc = new Set<string>()
    const single = serverName !== undefined
    for (const def of doc.servers) {
      inDoc.add(def.serverName)
      const oauthConfigured = def.transport === 'streamable-http' && def.oauth !== undefined
      servers.push(projectRow(def.serverName, oauthConfigured, isServerDisabled(doc, def.serverName), true, single))
    }
    for (const rec of records.values()) {
      if (inDoc.has(rec.serverName)) continue
      // Retained orphan row: no longer named by the document, kept only while
      // its teardown is unconfirmed (E7/D6).
      servers.push(projectRow(rec.serverName, false, false, false, single))
    }
    const filtered = single ? servers.filter((entry) => entry.name === serverName) : servers
    return {
      v: 1,
      at: now(),
      servers: filtered,
      // Additive chain health is a full-view field only (payload stays bounded).
      ...(single ? {} : { chain: chainView() }),
    }
  }

  /** Dispose one OAuth owner under the owner-teardown budget (late settlement logged). */
  async function disposeOwnerBounded(serverName: string): Promise<McpCloseResult | undefined> {
    const pending = oauth.disposeOwner(serverName)
    const outcome = await withBudget(pending, ownerDisposeBudget(serverName))
    if (outcome === BUDGET_EXPIRED) {
      contain(pending)
      markProcessCleanupUnknown(serverName)
      logger.warn('mcp-scope(' + serverName + '): the OAuth owner cleanup exceeded its budget during reconcile')
      return { closeConfirmed: false }
    }
    return outcome
  }

  /**
   * One reconcile pass for ONE server (runs on that server's serial lane, so a
   * wedged server can never delay another server's settings commit or action).
   * The document is re-read at execution time: a coalesced intent always acts on
   * the LATEST committed document (latest-wins).
   */
  async function reconcileServer(serverName: string): Promise<void> {
    if (disposed) return
    const doc = options.getDoc()
    const def = lastDefinitionOf(doc.servers, serverName)
    const rec = records.get(serverName)
    // 1. Removal: no live row. A cleanup-failed record is retained as an orphan
    // guard row (D6): it must never be remounted until the plugin/Host restarts.
    if (def === undefined) {
      manualStopped.delete(serverName)
      if (rec === undefined) return
      if (rec.instance === undefined && rec.cleanupFailure !== undefined) {
        // The row is gone but its teardown never confirmed: retire the OAuth
        // owner now (its effects must not outlive the row) and keep the guard.
        const cleanup = await disposeOwnerBounded(serverName)
        if (cleanup !== undefined && (!cleanup.closeConfirmed || cleanup.cleanupError !== undefined)) {
          mergeCleanupFailure(rec, cleanup)
        }
        warnCleanup(rec)
        return
      }
      const clean = await unmount(rec, true)
      if (clean) {
        await dropSeat(rec)
        if (records.get(serverName) === rec) records.delete(serverName)
      } else {
        warnCleanup(rec)
      }
      return
    }
    // 2. Disabled row: no instance; lazy OAuth provisioning keeps an existing
    // seat until the row stops being OAuth-capable (in-flight attempt stays
    // observable), then the seat/owner retire.
    if (isServerDisabled(doc, serverName)) {
      manualStopped.delete(serverName)
      if (rec === undefined) return
      if (rec.instance !== undefined || rec.status !== undefined) await unmount(rec, true)
      const disabledOAuth = oauthDefinitionOf(def)
      if (disabledOAuth === undefined) {
        // H2: the definition switched to stdio (or dropped its OAuth block):
        // retire the stale OAuth owner and dispose the seat/host it used. The
        // record itself is kept (removal + cleanup guards still apply).
        if (rec.seatRef !== undefined || rec.seat !== undefined || rec.seatFingerprint !== undefined) {
          await dropSeat(rec)
        }
        return
      }
      if (rec.seatRef !== undefined && (!rec.seatRef.alive || rec.seatFingerprint !== fingerprintDefinition(disabledOAuth))) {
        // A disabled row's existing seat no longer matches its OAuth definition:
        // retire it now; the next authorize re-provisions lazily.
        await dropSeat(rec)
      }
      return
    }
    // 3. Enabled row: latch, cleanup guard, definition change, mount.
    const fp = fingerprintDefinition(def)
    if (latchBlocks(serverName, fp)) return
    if (
      rec !== undefined &&
      rec.cleanupFromProcess !== undefined &&
      rec.cleanupFromProcess !== fp
    ) {
      // The latch came only from the process map for the PREVIOUS definition;
      // the changed definition names new resources, so the guard is released
      // (a latch established by a real teardown has no provenance and stays).
      rec.cleanupFailure = undefined
      rec.cleanupFromProcess = undefined
      rec.cleanupWarned = undefined
    }
    if (rec !== undefined && rec.cleanupFailure !== undefined) {
      warnCleanup(rec)
      return
    }
    if (rec !== undefined && processCleanupBlocked(serverName)) {
      materializeProcessLatch(rec)
      return
    }
    if (rec === undefined) {
      const fresh = ensureRecord(serverName)
      try {
        await beginMount(fresh, def)
      } catch (error) {
        reportContained(error)
      }
      return
    }
    if (rec.instance !== undefined) {
      if (rec.defFingerprint !== fp) {
        try {
          await remount(rec)
        } catch (error) {
          reportContained(error)
        }
      }
      return
    }
    // No instance: a failed activation waits for an explicit connect, while a
    // never-mounted / re-enabled record mounts on this pass.
    if (rec.loadError !== undefined) return
    try {
      await beginMount(rec, def)
    } catch (error) {
      reportContained(error)
    }
  }

  /** Log one contained reconcile failure (business conflicts included, not thrown). */
  function reportContained(error: unknown): void {
    if (error instanceof RuntimeActionError) {
      logger.warn('mcp-scope: ' + error.message)
      return
    }
    logger.error('mcp-scope: a queued server operation failed: ' + safeErrorText(error))
  }

  /** Re-judge applier membership (synchronous, total: a throw never escapes). */
  function safeApplierReconcile(): void {
    try {
      applier.reconcile()
    } catch (error) {
      logger.error('mcp-scope: applier reconcile failed: ' + safeErrorText(error))
    }
  }

  /** Dispatch one action request onto the seven manager methods (the ONLY route entry). */
  function dispatchAction(
    request: RuntimeActionRequest,
    options?: ManagerActionOptions,
  ): Promise<RuntimeActionResult | RuntimeTestResult> {
    switch (request.action) {
      case 'connect':
        return manager.connect(request.server)
      case 'disconnect':
        return manager.disconnect(request.server)
      case 'restart':
        return manager.restart(request.server)
      case 'test':
        return manager.test(request.server, request.probe, options?.signal)
      case 'authorize':
        return manager.authorize(request.server)
      case 'cancel-authorization': {
        if (request.attemptId === undefined) {
          throw new RuntimeActionError('bad-request', 'cancel-authorization requires an attemptId')
        }
        return manager.cancelAuthorization(request.server, request.attemptId)
      }
      case 'sign-out':
        return manager.signOut(request.server)
      default:
        throw new RuntimeActionError('bad-request', 'unknown action')
    }
  }

  /** Start the pseudo job of a probe (it runs outside the lane but is observed). */
  function beginProbeJob(serverName: string, actionId: string): ChainJob {
    const job: ChainJob = {
      id: (nextJobId += 1),
      kind: 'action',
      serverName,
      action: 'test',
      actionId,
      enqueuedAt: now(),
      startedAt: now(),
    }
    runningJobs.add(job)
    markJournalRunning(job)
    logActionEvent(job, 'started', 'waitMs=0')
    return job
  }

  /** Settle the probe pseudo job (success or fixed failure). */
  function endProbeJob(job: ChainJob, failure?: RuntimeActionError): void {
    runningJobs.delete(job)
    const runMs = String(now() - (job.startedAt ?? now()))
    if (failure === undefined) {
      logActionEvent(job, 'settled', 'runMs=' + runMs + ' totalMs=' + String(now() - job.enqueuedAt))
      return
    }
    logActionEvent(job, 'failed', 'code=' + failure.code + ' runMs=' + runMs)
  }

  /** Stamp the additive action identity onto a plain action result. */
  function stampActionResult(
    result: RuntimeActionResult | RuntimeTestResult,
    actionId: string,
  ): RuntimeActionResult | RuntimeTestResult {
    // A probe result is a different wire type (no additive action fields); the
    // journal still records it and the chain projection still names it.
    if ('ok' in result) return result
    return { ...result, actionId, outcome: 'settled' }
  }


  // Workspace registry changes (create/delete/rename/membership): re-judge live
  // agent membership so a deleted workspace revokes its sessions' tools promptly
  // instead of waiting for the next settings event. No server mutation.
  ctx.effect(() => {
    const off = ctx.on('domain/changed', (change) => {
      if (disposed) return
      if (change.domain !== WORKSPACE_DOMAIN_NAME || change.table !== 'workspaces') return
      // H4-adjacent: this is pure membership bookkeeping (synchronous, total)
      // and must never queue behind a busy server lane.
      try {
        applier.reconcile()
      } catch (error) {
        logger.error('mcp-scope: applier reconcile failed: ' + safeErrorText(error))
      }
    })
    return () => off()
  }, 'mcp-scope.workspace-domain()')

  /**
   * The OAuth lifecycle port — the ONLY seam between the registry and this
   * manager. It exposes the lane-exclusive section, the serialized
   * definition fingerprint, and instance unmount/mount; the registry never
   * touches records, seats or hosts itself.
   */
  const oauthLifecycle: OAuthLifecyclePort = {
    exclusive<T>(serverName: string, work: () => Promise<T>): Promise<T> {
      const ambient = ambientAction
      return enqueueLane(serverName, {
        kind: 'action',
        action: ambient?.action ?? 'sign-out',
        ...(ambient?.journalId === undefined ? {} : { actionId: ambient.journalId }),
      }, work)
    },
    fingerprint(serverName: string): string | undefined {
      const def = liveDefinition(serverName)
      return def === undefined ? undefined : fingerprintDefinition(def)
    },
    wantsInstance(serverName: string): boolean {
      const doc = options.getDoc()
      return liveDefinition(serverName) !== undefined
        && !isServerDisabled(doc, serverName)
        && !manualStopped.has(serverName)
    },
    async unmount(serverName: string): Promise<boolean> {
      const rec = records.get(serverName)
      if (rec === undefined) return true
      const clean = await unmount(rec, true)
      if (!clean) warnCleanup(rec)
      return clean
    },
    mount(serverName: string): void {
      // C2: the remount queued by sign-out runs on the SAME server lane (it is
      // ordered after the exclusive sign-out work), never on a global chain.
      void enqueueLane(serverName, { kind: 'reconcile' }, async () => {
        try {
          await mountLive(serverName)
        } catch (error) {
          reportContained(error)
        }
      }).catch((error: unknown) => { reportContained(error) })
    },
  }

  /**
   * The plugin-level authorization registry. Its owners are cached per live
   * binding fingerprint; the credentials verb is the manager's real provider
   * (never the seat's capture façade) for the sign-out record deletion.
   */
  const oauth: OAuthRegistry = createOAuthRegistry({
    ctx,
    logger,
    credentials: {
      deleteRecord: async (key) => {
        await realCredentials().deleteRecord(key)
      },
    },
    getDoc: () => options.getDoc(),
    bindings: { get: (serverName) => oauthBinding(serverName) },
    lifecycle: oauthLifecycle,
    budget: (serverName, seam) => (seam === 'deleteRecord'
      ? deleteRecordBudget()
      : ownerDisposeBudget(serverName)),
    onAttemptChanged: () => notifyStatusWaiters(),
  })

  const manager: ManagerHandle = {
    reconcile(): void {
      if (disposed) return
      // Doc diff is synchronous; the per-server work is enqueued NOW so a
      // command issued right after this call is ordered AFTER the pass on the
      // same lane (the settings-then-action ordering invariant).
      const doc = options.getDoc()
      const names = new Set<string>()
      for (const def of doc.servers) names.add(def.serverName)
      for (const rec of records.keys()) names.add(rec)
      for (const name of names) enqueueReconcileIntent(name)
      if (names.size === 0) safeApplierReconcile()
    },

    async connect(serverName: string): Promise<RuntimeActionResult> {
      assertActionable(serverName)
      manualStopped.delete(serverName)
      try {
        await enqueueLane(serverName, actionJobMeta('connect'), async () => {
          if (disposed) return
          const rec = ensureRecord(serverName)
          const status = rec.status
          const running = rec.instance !== undefined && (status === undefined || status.state !== 'failed') && rec.loadError === undefined
          if (running) return
          if (rec.instance !== undefined) {
            const clean = await unmount(rec, false)
            if (!clean) {
              warnCleanup(rec)
              return
            }
          }
          if (disposed || manualStopped.has(serverName)) return // a racing disconnect won
          const doc = options.getDoc()
          const def = doc.servers.find((entry) => entry.serverName === serverName)
          if (def === undefined || isServerDisabled(doc, serverName)) return
          await beginMount(rec, def)
        })
      } catch (error) {
        throw asActionError(error)
      }
      return { name: serverName, phase: projectedPhase(serverName) }
    },

    async disconnect(serverName: string): Promise<RuntimeActionResult> {
      const def = assertActionable(serverName)
      manualStopped.set(serverName, fingerprintDefinition(def))
      try {
        await enqueueLane(serverName, actionJobMeta('disconnect'), async () => {
          if (disposed) return
          const rec = records.get(serverName)
          if (rec === undefined) return
          const clean = await unmount(rec, true)
          if (!clean) warnCleanup(rec)
        })
      } catch (error) {
        throw asActionError(error)
      }
      return { name: serverName, phase: projectedPhase(serverName) }
    },

    async restart(serverName: string): Promise<RuntimeActionResult> {
      assertActionable(serverName)
      manualStopped.delete(serverName)
      try {
        await enqueueLane(serverName, actionJobMeta('restart'), async () => {
          if (disposed) return
          const doc = options.getDoc()
          const live = doc.servers.find((entry) => entry.serverName === serverName)
          if (live === undefined || isServerDisabled(doc, serverName)) return
          const rec = ensureRecord(serverName)
          if (rec.cleanupFailure !== undefined) {
            warnCleanup(rec)
            return
          }
          if (processCleanupBlocked(serverName)) {
            materializeProcessLatch(rec)
            return
          }
          await remount(rec)
        })
      } catch (error) {
        throw asActionError(error)
      }
      return { name: serverName, phase: projectedPhase(serverName) }
    },

    async test(serverName: string, probe?: RuntimeProbeOptions, signal?: AbortSignal): Promise<RuntimeTestResult> {
      if (probeInFlight.has(serverName)) {
        throw new RuntimeActionError('internal', 'a probe is already running for this server')
      }
      probeInFlight.add(serverName)
      try {
      const def = assertProbeable(serverName)
      const activeAttempt = oauth.attemptView(serverName)
      if (
        activeAttempt !== undefined &&
        (activeAttempt.phase === 'starting' ||
          activeAttempt.phase === 'waiting-browser' ||
          activeAttempt.phase === 'exchanging' ||
          activeAttempt.phase === 'committing')
      ) {
        throw new RuntimeActionError('oauth-busy', OAUTH_ACTION_MESSAGES['oauth-busy'])
      }
      const doc = options.getDoc()
      const disabled = isServerDisabled(doc, serverName)
      const rec = ensureRecord(serverName)
      const status = rec.status
      // A live generation is tested read-only: never open a second connection.
      // A disabled row skips this branch: the point is a real probe before enabling.
      // An explicit probe budget means the caller wants a real probe; the only
      // no-network shortcut is the bare Test on a connected row.
      const wantsProbe =
        probe?.fresh === true ||
        probe?.timeoutMs !== undefined ||
        probe?.maxPages !== undefined ||
        probe?.maxToolNames !== undefined
      if (rec.instance !== undefined && status?.state === 'connected' && !disabled && !wantsProbe) {
        return { ok: true, toolCount: status.toolCount }
      }
      let seat: ServerSeat
      let config: McpClientConfig
      try {
        seat = await ensureSeat(rec)
        // The record may have been removed while the seat was starting (test is
        // not serialized on the lane): never leak a seat for a name the
        // manager no longer tracks.
        if (records.get(serverName) !== rec) {
          void seat.disposeSeat().catch(() => undefined)
          return { ok: false, stage: 'connect', code: 'internal' }
        }
        config = resolveClientConfig(rec, def, seat)
      } catch (error) {
        return { ok: false, stage: 'connect', code: classifyTestFailure(error) }
      }
      const controller = new AbortController()
      const onExternalAbort = (): void => controller.abort()
      if (signal?.aborted === true) controller.abort()
      else signal?.addEventListener('abort', onExternalAbort, { once: true })
      rec.probes.set(controller, Promise.resolve())
      // A disabled/manual-stopped non-OAuth row got this seat only for the probe:
      // release it here. Reconcile has no timer, so "next reconcile" would keep
      // it alive until a settings change. OAuth rows are exempt: their seat owns
      // a possible authorization attempt/owner and must not be disposed here.
      const transientSeat =
        rec.instance === undefined &&
        (disabled || manualStopped.has(serverName)) &&
        !(def.transport === 'streamable-http' && def.oauth !== undefined)
      let result: McpProbeResult
      try {
        const probePromise = seat.probe(config, {
          timeoutMs: probe?.timeoutMs ?? TEST_PROBE_TIMEOUT_MS,
          ...(probe?.maxPages === undefined ? {} : { maxPages: probe.maxPages }),
          ...(probe?.maxToolNames === undefined ? {} : { maxToolNames: probe.maxToolNames }),
          signal: controller.signal,
        })
        rec.probes.set(controller, probePromise)
        // B1 seam budget around the probe: the upstream probe timeout is not a
        // hard bound (a wedged transport or a host that ignores abort stays
        // pending), so the caller's wait is bounded here too.
        const probeOutcome = await withBudget(probePromise, probeWaitBudget(serverName, probe?.timeoutMs ?? TEST_PROBE_TIMEOUT_MS))
        if (probeOutcome === BUDGET_EXPIRED) {
          controller.abort()
          contain(probePromise)
          logger.warn('mcp-scope(' + serverName + '): the manual probe exceeded its wait budget; answering timeout')
          return { ok: false, stage: 'connect', code: 'timeout' }
        }
        result = probeOutcome
      } catch (error) {
        return { ok: false, stage: 'connect', code: classifyTestFailure(error) }
      } finally {
        rec.probes.delete(controller)
        signal?.removeEventListener('abort', onExternalAbort)
        if (transientSeat) {
          // Re-check at DROP time: a settings write can enable the row while the
          // probe is pending; reconcile then mounts on this same seat and a blind
          // drop would dispose the fresh instance while leaving rec.instance
          // pointing at it (falsely connected, never remounted). Only release the
          // seat when the row is still stopped and no instance took it over.
          const currentDoc = options.getDoc()
          const stillStopped =
            isServerDisabled(currentDoc, serverName) || manualStopped.has(serverName)
          if (stillStopped && rec.instance === undefined && rec.seatRef === seat) {
            try {
              await dropSeat(rec)
            } catch (error) {
              logger.warn('mcp-scope(' + serverName + '): temporary probe seat cleanup failed: ' + safeErrorText(error))
            }
          }
        }
      }
      const clean = result.closeConfirmed && result.cleanupError === undefined
      if (!clean) {
        mergeCleanupFailure(rec, result)
        warnCleanup(rec)
      }
      const durationMs = Number.isFinite(result.durationMs) ? Math.max(0, Math.round(result.durationMs)) : undefined
      if (!clean) {
        // A successful protocol exchange with unconfirmed cleanup is NOT a
        // successful test result; the row stays failed{cleanup} and the wire
        // must say so through the fixed code (upstream keeps closeConfirmed on
        // its richer result, but our wire is code-only).
        return {
          ok: false,
          ...(result.ok ? {} : { stage: result.stage }),
          code: 'cleanup',
          ...(durationMs === undefined ? {} : { durationMs }),
        }
      }
      if (result.ok) {
        const serverInfo = probeInfoOf(result.serverInfo)
        return {
          ok: true,
          toolCount: result.toolNames.length,
          truncated: result.truncated,
          ...(durationMs === undefined ? {} : { durationMs }),
          ...(serverInfo === undefined ? {} : { serverInfo }),
        }
      }
      return {
        ok: false,
        stage: result.stage,
        code: clean ? classifyProbeFailure(result.message) : 'cleanup',
        ...(durationMs === undefined ? {} : { durationMs }),
      }
      } finally {
        probeInFlight.delete(serverName)
      }
    },

    async authorize(serverName: string): Promise<RuntimeAuthorizeResult> {
      requireOAuthDefinition(serverName)
      let attempt: OAuthAttemptView
      try {
        attempt = await enqueueLane(serverName, actionJobMeta('authorize'), async () => {
          if (disposed) throw new RuntimeActionError('internal', 'the manager is disposed')
          // B1 seam budget INSIDE the lane job: a wedged seat provisioning or
          // owner.start throws within budget so the lane tail always advances.
          const work = (async (): Promise<OAuthAttemptView> => {
            // Re-read on the lane: a settings commit may have landed while this
            // action queued, and only the live row may authorize.
            const def = requireOAuthDefinition(serverName)
            // A deployment without the browser-authorization services can never
            // start a flow: fail with the fixed code BEFORE lazily provisioning a
            // seat for a disabled row (the eager path used to hide this cost).
            if (!oauth.available()) {
              throw new RuntimeActionError('oauth-unavailable', OAUTH_ACTION_MESSAGES['oauth-unavailable'])
            }
            await ensureOAuthBinding(serverName, def)
            return await oauth.authorize(serverName)
          })()
          const budget = Math.min(SEAM_HARD_CAP_MS, authorizeStartBudget() + mountBudget(serverName))
          const outcome = await withBudget(work, budget)
          if (outcome === BUDGET_EXPIRED) {
            contain(work)
            throw new RuntimeActionError('timeout', 'authorization did not start before the host budget')
          }
          return outcome
        })
      } catch (error) {
        throw asActionError(error)
      }
      // Bounded wait OUTSIDE the chain: the browser opens the page from the
      // action response, and a slow authorization server must never block a
      // settings write or a restart (ADR-8: no fast browser poll).
      const view = await awaitAuthorizationView(serverName, attempt)
      return { name: serverName, phase: projectedPhase(serverName), authorization: view }
    },

    async cancelAuthorization(serverName: string, attemptId: string): Promise<RuntimeActionResult> {
      requireOAuthDefinition(serverName)
      try {
        await enqueueLane(serverName, actionJobMeta('cancel-authorization'), async () => {
          if (disposed) return
          const pending = oauth.cancel(serverName, attemptId)
          const outcome = await withBudget(pending, cancelBudget())
          if (outcome === BUDGET_EXPIRED) {
            contain(pending)
            throw new RuntimeActionError('timeout', 'authorization cancellation did not settle before the host budget')
          }
        })
      } catch (error) {
        throw asActionError(error)
      }
      return { name: serverName, phase: projectedPhase(serverName) }
    },

    async signOut(serverName: string): Promise<RuntimeActionResult> {
      requireOAuthDefinition(serverName)
      try {
        // The registry owns the exclusive section (a job on THIS server's lane)
        // AND the remount scheduling; a second enqueue here would deadlock.
        await oauth.signOut(serverName)
        // Flush the queued remount so the result reports the fresh phase.
        const flushed = await withBudget(flushLane(serverName), Math.min(SEAM_HARD_CAP_MS, mountBudget(serverName) + teardownBudget(serverName)))
        if (flushed === BUDGET_EXPIRED) {
          logger.warn('mcp-scope(' + serverName + '): the sign-out remount did not settle before its budget; the phase may lag')
        }
      } catch (error) {
        const failure = asActionError(error)
        if (failure.code === 'oauth-cleanup') {
          // Grant kept, remount blocked: retain the unconfirmed cleanup so the
          // row reports failed{cleanup} until the plugin/Host restarts (D6).
          const rec = records.get(serverName)
          if (rec !== undefined) {
            mergeCleanupFailure(rec, { closeConfirmed: false })
            warnCleanup(rec)
          }
        }
        throw failure
      }
      return { name: serverName, phase: projectedPhase(serverName) }
    },

    async runAction(
      request: RuntimeActionRequest,
      options?: ManagerActionOptions,
    ): Promise<RuntimeActionResult | RuntimeTestResult> {
      pruneJournal()
      const def = liveDefinition(request.server)
      const defFingerprint = def === undefined ? '' : fingerprintDefinition(def)
      const actionId = request.actionId ?? options?.actionId ?? ('host-' + String((nextHostActionSeq += 1)))
      const existing = journal.get(actionId)
      if (existing !== undefined) {
        // I7: the id is bound to (server, action, definition fingerprint). A
        // different binding is a fixed conflict; the same LIVE action is joined
        // (one execution, both waiters see its result); a terminal entry is
        // replayed without executing anything again.
        if (
          existing.serverName !== request.server ||
          existing.action !== request.action ||
          existing.defFingerprint !== defFingerprint
        ) {
          throw new RuntimeActionError('conflict', 'actionId is already bound to a different action')
        }
        if (existing.state === 'queued' || existing.state === 'running') {
          logger.info(ACTION_LOG_PREFIX + 'event=joined action=' + request.action + ' server=' + request.server + ' id=' + actionId)
          return await existing.promise
        }
        logger.info(ACTION_LOG_PREFIX + 'event=replayed action=' + request.action + ' server=' + request.server + ' id=' + actionId)
        if (existing.failure !== undefined) throw existing.failure
        const stored = existing.result
        if (stored === undefined) {
          return { name: request.server, phase: projectedPhase(request.server), actionId, outcome: 'replayed' }
        }
        if ('ok' in stored) return stored
        return { ...stored, actionId, outcome: 'replayed' }
      }
      const entry: JournalEntry = {
        id: actionId,
        action: request.action,
        serverName: request.server,
        defFingerprint,
        state: 'queued',
        enqueuedAt: now(),
        // Replaced synchronously below; the placeholder never escapes.
        promise: Promise.resolve({ name: request.server, phase: 'unknown' as RuntimePhase }),
      }
      insertJournalEntry(entry)
      watchAbandon(entry, options?.signal)
      const probeJob = request.action === 'test' ? beginProbeJob(request.server, actionId) : undefined
      let dispatched: Promise<RuntimeActionResult | RuntimeTestResult>
      try {
        // The ambient id travels with the synchronous dispatch into the lane
        // enqueue (the action methods stay callable directly for tests).
        ambientAction = { action: request.action, actionId, journalId: actionId }
        dispatched = dispatchAction(request, options)
      } catch (error) {
        ambientAction = undefined
        if (probeJob !== undefined) endProbeJob(probeJob, asActionError(error))
        const failure = asActionError(error)
        settleJournal(entry, undefined, failure)
        throw failure
      }
      ambientAction = undefined
      const promise = (async (): Promise<RuntimeActionResult | RuntimeTestResult> => {
        try {
          const result = await dispatched
          if (probeJob !== undefined) endProbeJob(probeJob)
          const stamped = stampActionResult(result, actionId)
          settleJournal(entry, stamped)
          return stamped
        } catch (error) {
          const failure = asActionError(error)
          if (probeJob !== undefined) endProbeJob(probeJob, failure)
          settleJournal(entry, undefined, failure)
          throw failure
        }
      })()
      entry.promise = promise
      return await promise
    },

    runtimeStatus(serverName?: string): RuntimeStatusView {
      return runtimeStatus(serverName)
    },

    waitForChange(signal: AbortSignal, timeoutMs: number): Promise<void> {
      return waitForChange(signal, timeoutMs)
    },

    toolList(serverName: string): ToolListView | undefined {
      const def = liveDefinition(serverName)
      if (def === undefined) throw new RuntimeActionError('not-found', 'server is not configured')
      const rec = records.get(serverName)
      if (rec === undefined) return undefined
      const status = rec.status
      // Never synced (connecting / down) or currently failed is NOT an empty
      // list: the route answers not-connected; a connected empty list stays 200.
      if (status === undefined || status.state !== 'connected') return undefined
      if (toolLoadingOf(rec, def) === 'on-demand') {
        // On-demand definitions live behind the upstream loader: the wire marks
        // the mode and carries the offered count only.
        return { mode: 'catalog', tools: [], truncated: false, total: status.toolCount }
      }
      let capture: CaptureSnapshot | undefined
      try {
        capture = rec.seatRef?.capture()
      } catch (error) {
        logger.warn('mcp-scope(' + serverName + '): tool list could not read the capture: ' + safeErrorText(error))
      }
      return capToolList(capture?.tools ?? new Map<string, ToolDefinition>())
    },

    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      if (blockedTimer !== undefined) {
        clearInterval(blockedTimer)
        blockedTimer = undefined
      }
      const startedAt = now()
      logger.info(
        'mcp-scope(dispose): event=start queued=' + String(queuedJobs.size) + ' running=' + String(runningJobs.size),
      )
      // B3/H5b: the whole plugin teardown is capped. Cordis awaits this method
      // during fiber unload, so an unbounded await here hangs profile reload/HMR.
      const teardown = (async (): Promise<void> => {
        // Let every lane settle first. Queued jobs observe `disposed` and return
        // without touching records; a RUNNING job continues to its own seam
        // budgets (that is exactly what this plugin-level cap covers).
        await Promise.allSettled([...lanes.values()].map((lane) => lane.tail))
        // OAuth owners first: their attempt effects live on the seat fibers, so
        // retire/dispose them while those fibers are still live (a fiber unload
        // would abort the attempt but lose the bounded cleanup result).
        try {
          await oauth.disposeAll()
        } catch (error) {
          logger.warn('mcp-scope: OAuth authorization owners failed to dispose: ' + safeErrorText(error))
        }
        const pending: Promise<void>[] = []
        for (const rec of [...records.values()]) {
          pending.push((async () => {
            await unmount(rec, true)
            await dropSeat(rec)
          })().catch(() => {}))
        }
        await Promise.allSettled(pending)
      })()
      const outcome = await withBudget(teardown, pluginDisposeMs)
      if (outcome === BUDGET_EXPIRED) {
        contain(teardown)
        // The abandoned teardown may still own a live instance/seat — or have
        // reached dropSeat, which clears instance/seatRef BEFORE awaiting the
        // seat fiber. Latch EVERY tracked record (not only the ones that still
        // look live), or a new plugin generation could mount the same
        // serverName over a teardown that is still running. Host restart (or a
        // definition change) clears a latched fingerprint.
        for (const rec of records.values()) {
          markProcessCleanupUnknown(rec.serverName)
        }
        logger.warn(
          'mcp-scope(dispose): event=abandoned durationMs=' + String(now() - startedAt) + ' budgetMs=' + String(pluginDisposeMs),
        )
      } else {
        logger.info('mcp-scope(dispose): event=settled durationMs=' + String(now() - startedAt))
      }
      try {
        applier.dispose()
      } catch (error) {
        logger.warn('mcp-scope: the applier failed to dispose: ' + safeErrorText(error))
      }
      records.clear()
      manualStopped.clear()
      epochs.clear()
      seatEpochs.clear()
    },
  }

  return manager
}
