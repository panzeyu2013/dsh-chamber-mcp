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
 *   Host process restarts — not a plugin fiber reload (D6).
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
import { PLUGIN_CREDENTIAL_KEY_PATTERN, RECONNECT_DEFAULTS, SERVER_DEFAULTS } from './shared/defaults.js'
import { safeErrorText, sanitizeLogText, type HostLogger } from './log.js'
import {
  capToolList,
  classifyActivationFailure,
  classifyProbeFailure,
  classifyTestFailure,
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
  effectiveCredentialKey,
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
 * production defaults are snapshotted per generation: the seat budgets
 * (mount/seat/owner) when the seat is created and the instance teardown budget
 * at mount, clamped to the hard ceilings; a later document edit never rewrites
 * them. Tests inject tiny values to keep the fault-injection matrix fast.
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
  /** Process-wide cleanup-latch names (may outlive a plugin fiber reload). */
  cleanupLatchNames?(): readonly string[]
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

/** Cause of one unconfirmed teardown (diagnostic only; release is quiescence-gated). */
type CleanupCause =
  | 'upstream-unconfirmed'
  | 'teardown-budget'
  | 'seat-budget'
  | 'owner-budget'
  | 'plugin-dispose'

/**
 * Worst-first ranking used for the diagnostic `cause` of one server's merged
 * latch. It is LOG identity only; the recovery gate is {@link CleanupEntry.ownerRecovery}.
 */
const CLEANUP_CAUSE_RANK: Readonly<Record<CleanupCause, number>> = {
  'upstream-unconfirmed': 4,
  'plugin-dispose': 3,
  'owner-budget': 2,
  'seat-budget': 1,
  'teardown-budget': 0,
}

/** One process-wide cleanup latch entry (single source; no record copy). */
interface CleanupEntry {
  /** Fingerprint of the generation whose teardown was abandoned (empty for an absent row). */
  readonly fingerprint: string
  /**
   * The document row was already gone when the latch was recorded. Absent-row
   * latches have no fingerprint to compare against, so they are terminal.
   */
  readonly absentRow: boolean
  /** Worst cause observed (log identity; recovery permission is ownerRecovery). */
  readonly cause: CleanupCause
  /**
   * True only while EVERY cause ever merged into this entry is `owner-budget`
   * and the row is not absent. This is the sign-out quarantine bypass gate: a
   * mixed latch (owner + instance/seat/teardown) never deletes the grant.
   */
  readonly ownerRecovery: boolean
  /** Resolves true only when EVERY abandoned seam confirmed its cleanup. */
  readonly quiescent: Promise<boolean>
  warned?: boolean
}

/**
 * Process-wide cleanup-unknown store: serverName -> latch entry (I5/D6).
 *
 * One unconfirmed teardown blocks remounting that name until the Host process
 * restarts. A definition change can release it ONLY after the abandoned seams
 * report quiescence (proved cleanup), never merely because the row changed.
 * The map survives a plugin fiber reload on the same module instance; a full
 * module re-import cannot be covered by module state — recorded as a known
 * limitation, never claimed as fixed. One application root per process is a
 * documented premise (see `activeRoots` in src/index.ts).
 */
const PROCESS_CLEANUP = new Map<string, CleanupEntry>()

/** Bounded wait at mount time for an abandoned teardown to prove quiescence. */
const CLEANUP_RELEASE_WAIT_MS = 250

/**
 * Bounded re-enqueue schedule of one coalesced reconcile intent that was
 * abandoned at the queue deadline or rejected at lane capacity. A wake that
 * cannot be delivered by the coalescing pass must not be lost.
 */
const RECONCILE_RETRY_DELAYS_MS = [50, 100, 200] as const

/** Test seam: drop every latch between suites that reuse server names. */
export function resetCleanupLatchesForTests(): void {
  PROCESS_CLEANUP.clear()
}

/**
 * Test seam: seed an ABSENT-ROW latch (no generation identity) with proven
 * quiescence. After SF6 every transient/pending seat records a creation
 * fingerprint, so production reaches this state only for a never-bound lease
 * whose row disappeared; the never-release gate is pinned here directly.
 */
export function seedAbsentRowCleanupForTests(serverName: string): void {
  PROCESS_CLEANUP.set(serverName, {
    fingerprint: '',
    absentRow: true,
    cause: 'seat-budget',
    ownerRecovery: false,
    quiescent: Promise.resolve(true),
    warned: true,
  })
}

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

/** Seat-generation budgets, derived once from the definition that created the seat. */
interface SeatBudgets {
  readonly mountMs: number
  readonly seatDisposeMs: number
  readonly ownerDisposeMs: number
  readonly probeDrainMs: number
}

/**
 * Pure seat-budget derivation (exported for the regression suite). One
 * derivation per seat generation; a later document edit must not change it.
 */
export function deriveSeatBudgets(def: ServerDef | undefined, overrides: ManagerBudgets = {}): SeatBudgets {
  const close = def?.closeTimeoutMs ?? SERVER_DEFAULTS.closeTimeoutMs
  const clamp = (value: number): number => Math.min(SEAM_HARD_CAP_MS, Math.max(MOUNT_MIN_MS, Math.round(value)))
  return {
    mountMs: Math.max(1, overrides.mountMs ?? clamp(def?.startupTimeoutMs ?? SERVER_DEFAULTS.startupTimeoutMs)),
    seatDisposeMs: Math.max(1, overrides.seatDisposeMs ?? clamp(close + 2_000)),
    ownerDisposeMs: Math.max(1, overrides.oauthOwnerDisposeMs ?? clamp(close + 2_000)),
    probeDrainMs: Math.min(PROBE_DRAIN_HARD_CAP_MS, Math.max(1, overrides.probeDrainMs ?? PROBE_DRAIN_DEFAULT_MS)),
  }
}

/** Pure mount-generation teardown budget (exported for the regression suite). */
export function deriveInstBudget(def: ServerDef | undefined, overrides: ManagerBudgets = {}): number {
  const close = def?.closeTimeoutMs ?? SERVER_DEFAULTS.closeTimeoutMs
  const clamped = Math.min(SEAM_HARD_CAP_MS, Math.max(MOUNT_MIN_MS, Math.round(close + 2_000)))
  return Math.max(1, overrides.teardownMs ?? clamped)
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
  /**
   * Fingerprint of the definition that CREATED the current seat (pending or
   * live). Unlike {@link seatFingerprint} (bound only after a mount/provision),
   * this is recorded before the seat fiber exists, so a pending-seat/transient
   * teardown latch can name its TRUE generation instead of re-reading the live
   * document.
   */
  seatCreationFingerprint?: string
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
  loadError?: RuntimeErrorCode
  seam?: { captured: number; reported: number }
  /** Instance is being torn down: late capture/status notifications must be ignored. */
  retired: boolean
  /**
   * The current instance finished activation and its status observer is
   * attached. Capture publications are held until then so a restart cannot
   * publish a half-registered generation (sections registered before the tool
   * sync) or expose tools the instance cannot back.
   */
  attached: boolean
  /** In-flight probes: controller -> promise (aborted and drained on unmount). */
  probes: Map<AbortController, Promise<unknown>>
  /** A capture publish is already queued for this record. */
  publishQueued?: boolean
  /** Seat-generation budgets, snapshotted when the seat is created (I2). */
  seatBudgets?: SeatBudgets
  /** Mount-generation teardown budget, snapshotted when the instance is mounted. */
  instBudgetMs?: number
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
  /** A wake landed while an intent was already queued (re-arm after it settles/abandons). */
  const reconcileWanted = new Set<string>()
  /** Per-server bounded reconcile retry: attempts since the last started pass + at most one timer. */
  const reconcileRetry = new Map<string, { attempt: number; timer?: ReturnType<typeof setTimeout> }>()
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
    /** Sign-out recovery channel: the lane's pre-run cleanup guard is skipped. */
    readonly allowQuarantined?: boolean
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

  /**
   * Seat-generation budgets, derived ONCE from the definition that creates the
   * seat (I2). A later row edit/removal must never change these: the resources
   * were created with the old startup/close budgets.
   */
  function seatBudgetsOf(def: ServerDef | undefined): SeatBudgets {
    return deriveSeatBudgets(def, budgets)
  }

  /** Mount-generation teardown budget, derived ONCE from the mounted definition. */
  function instBudgetOf(def: ServerDef | undefined): number {
    return deriveInstBudget(def, budgets)
  }

  /** Seat budgets of one tracked record, or a definition fallback. */
  function seatBudgetsFor(serverName: string): SeatBudgets {
    const rec = records.get(serverName)
    if (rec?.seatBudgets !== undefined) return rec.seatBudgets
    return seatBudgetsOf(liveDefinition(serverName))
  }

  /** Seat-creation budget (upstream import + seat fiber activation). */
  function mountBudget(serverName: string): number {
    return seatBudgetsFor(serverName).mountMs
  }

  /** Mounted-instance teardown budget (snapshot first, live definition fallback). */
  function teardownBudget(serverName: string): number {
    const rec = records.get(serverName)
    if (rec?.instBudgetMs !== undefined) return rec.instBudgetMs
    return instBudgetOf(liveDefinition(serverName))
  }

  /** Seat-fiber teardown budget (snapshot first). */
  function seatDisposeBudget(serverName: string): number {
    return seatBudgetsFor(serverName).seatDisposeMs
  }

  /** OAuth owner teardown budget (snapshot first). */
  function ownerDisposeBudget(serverName: string): number {
    return seatBudgetsFor(serverName).ownerDisposeMs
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

  /** Budget of one manual probe wait (probe timeout + the definition close + margin). */
  function probeWaitBudget(closeTimeoutMs: number, probeTimeoutMs: number): number {
    return Math.max(1, Math.min(SEAM_HARD_CAP_MS, probeTimeoutMs + closeTimeoutMs + 5_000))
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
    // A reconcile intent is coalesced (at most ONE queued per server) and must
    // never be refused by the ACTION capacity: that rejection would drop a late
    // quiescence wake on the floor.
    if (meta.kind !== 'reconcile' && lane.queued >= laneCapacity) {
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
        // The allowQuarantined flag is only the OWNER-budget recovery switch and
        // is re-evaluated HERE: a latch recorded while the sign-out waited on the
        // lane must still close the bypass (request-time evaluation is stale).
        const bypass = meta.allowQuarantined === true && ownerRecoveryOf(serverName)
        if (cleanupBlocked(serverName) && !bypass) {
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
        // Journal binding honesty: the action was enqueued for the definition
        // that was live at request time. Running it under a different live
        // definition would make a later same-id retry join the wrong binding.
        if (meta.kind === 'action' && job.actionId !== undefined) {
          const entry = journal.get(job.actionId)
          if (entry !== undefined) {
            const live = liveDefinition(serverName)
            const fp = live === undefined ? '' : fingerprintDefinition(live)
            if (entry.defFingerprint !== fp) {
              // Additive fixed code: the UI must not read "same-name server already
              // running" for a definition change, and 409 is retryable with a new id.
              throw new RuntimeActionError('stale', 'the definition changed while the action was queued')
            }
          }
        }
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
    if (disposed) return
    if (reconcileQueued.has(serverName)) {
      // A late quiescence confirmation must not be swallowed by a queued intent
      // that is later abandoned at the queue deadline: remember the wake and
      // re-arm once that intent leaves the queue.
      reconcileWanted.add(serverName)
      return
    }
    reconcileQueued.add(serverName)
    /** Re-arm ONE follow-up pass when a wake landed after this intent started. */
    const rearm = (): void => {
      if (disposed) {
        reconcileWanted.delete(serverName)
        return
      }
      if (!reconcileWanted.delete(serverName)) return
      enqueueReconcileIntent(serverName)
    }
    void enqueueLane(serverName, { kind: 'reconcile' }, async () => {
      reconcileQueued.delete(serverName)
      // The wake that enqueued this pass is consumed by it; only a later wake
      // sets the flag again for the re-arm.
      reconcileWanted.delete(serverName)
      // The pass actually started: zero the bounded retry budget.
      clearReconcileRetry(serverName)
      pendingReconciles += 1
      try {
        if (!disposed) await reconcileServer(serverName)
      } finally {
        pendingReconciles -= 1
        // Old semantics: one applier membership re-judge after the pass settles.
        if (pendingReconciles === 0) safeApplierReconcile()
      }
    }).then(rearm, (error: unknown) => {
      reconcileQueued.delete(serverName)
      reportContained(error)
      rearm()
      const code = error instanceof RuntimeActionError ? error.code : undefined
      if (code === 'conflict' || code === 'timeout') scheduleReconcileRetry(serverName)
    })
  }

  /** Drop one pending bounded retry (its pass started, or the manager is disposing). */
  function clearReconcileRetry(serverName: string): void {
    const entry = reconcileRetry.get(serverName)
    if (entry?.timer !== undefined) clearTimeout(entry.timer)
    reconcileRetry.delete(serverName)
  }

  /**
   * Re-enqueue a dropped reconcile wake within a bounded budget. The queue
   * deadline can abandon an intent that never ran, and the lane capacity can
   * reject it before it is queued: in both cases the coalesced wake would be
   * lost unless it is retried later (50/100/200 ms, unref'd, max three).
   */
  function scheduleReconcileRetry(serverName: string): void {
    const entry = reconcileRetry.get(serverName)
    if (disposed || entry?.timer !== undefined) return
    const attempt = entry?.attempt ?? 0
    if (attempt >= RECONCILE_RETRY_DELAYS_MS.length) {
      reconcileRetry.delete(serverName)
      logger.warn('mcp-scope(' + serverName + '): a reconcile wake was abandoned after its bounded retries')
      return
    }
    const next: { attempt: number; timer?: ReturnType<typeof setTimeout> } = { attempt: attempt + 1 }
    const timer = setTimeout(() => {
      // Keep the attempt budget across the fired timer; only a STARTED pass
      // (clearReconcileRetry) resets it. One timer per server, ever.
      if (reconcileRetry.get(serverName) === next) reconcileRetry.set(serverName, { attempt: next.attempt })
      if (disposed) {
        reconcileRetry.delete(serverName)
        return
      }
      enqueueReconcileIntent(serverName)
    }, RECONCILE_RETRY_DELAYS_MS[attempt])
    timer.unref?.()
    next.timer = timer
    reconcileRetry.set(serverName, next)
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

  /** True when one close result proves cleanup (undefined = no resource). */
  function cleanupConfirmed(result: McpCloseResult | undefined): boolean {
    return result === undefined || (result.closeConfirmed && result.cleanupError === undefined)
  }

  /** Whether the single store currently blocks this server. */
  function cleanupBlocked(serverName: string): boolean {
    return PROCESS_CLEANUP.has(serverName)
  }

  /**
   * Whether the sign-out owner-budget recovery channel may pass this latch: it
   * must exist, must not be an absent row, and EVERY merged cause must be
   * owner-budget (one instance/seat/upstream cause closes the channel).
   */
  function ownerRecoveryOf(serverName: string): boolean {
    return PROCESS_CLEANUP.get(serverName)?.ownerRecovery === true
  }

  /** Warn once about a latched server. */
  function warnCleanupName(serverName: string): void {
    const entry = PROCESS_CLEANUP.get(serverName)
    if (entry === undefined || entry.warned === true) return
    entry.warned = true
    logger.warn(
      'mcp-scope(' + serverName + '): cleanup is incomplete (cause=' + entry.cause +
        '); the server is blocked from remounting until the Host process restarts (a budget cause may release on a changed definition + confirmed quiescence)',
    )
  }

  /** Warn once about a record whose teardown is unconfirmed. */
  function warnCleanup(rec: ServerRecord): void {
    warnCleanupName(rec.serverName)
  }

  /**
   * Fingerprint recorded for one teardown: the mounted definition first, then
   * the definition that CREATED the current seat (pending/transient seats), then
   * the live row (a never-bound lease only).
   * Empty ONLY when no generation identity is known (absent row).
   */
  function cleanupFingerprintOf(rec: ServerRecord | undefined): string {
    if (rec === undefined) return ''
    if (rec.defFingerprint !== '') return rec.defFingerprint
    if (rec.seatCreationFingerprint !== undefined) return rec.seatCreationFingerprint
    const live = liveDefinition(rec.serverName)
    return live === undefined ? '' : fingerprintDefinition(live)
  }

  /**
   * Record (or merge) one unconfirmed teardown into the single process store.
   * `quiescent` resolves true only when the abandoned seams proved cleanup. An
   * empty fingerprint is an ABSENT-ROW latch (no generation to compare against),
   * never a "generation unknown" budget latch.
   */
  function recordCleanup(
    serverName: string,
    fingerprint: string,
    cause: CleanupCause,
    quiescent: Promise<boolean>,
  ): void {
    const existing = PROCESS_CLEANUP.get(serverName)
    const settled = quiescent.catch((): boolean => false)
    if (existing === undefined) {
      PROCESS_CLEANUP.set(serverName, {
        fingerprint,
        absentRow: fingerprint === '',
        cause,
        // An absent-row latch can never recover: there is no owner-budget row.
        ownerRecovery: cause === 'owner-budget' && fingerprint !== '',
        quiescent: settled,
      })
      warnCleanupName(serverName)
      void settled.then((confirmed) => {
        if (confirmed && !disposed) enqueueReconcileIntent(serverName)
      })
      return
    }
    const worst = CLEANUP_CAUSE_RANK[cause] > CLEANUP_CAUSE_RANK[existing.cause] ? cause : existing.cause
    const merged: CleanupEntry = {
      fingerprint: existing.fingerprint === '' || fingerprint === '' ? '' : existing.fingerprint,
      absentRow: existing.absentRow || fingerprint === '',
      cause: worst,
      // ANY non-owner cause (and any absent row) closes the recovery channel for
      // the whole merged latch, no matter which single cause wins the ranking.
      ownerRecovery: existing.ownerRecovery && cause === 'owner-budget' && fingerprint !== '',
      ...(existing.warned === undefined ? {} : { warned: existing.warned }),
      quiescent: Promise.all([existing.quiescent, settled]).then((all) => all.every(Boolean)),
    }
    PROCESS_CLEANUP.set(serverName, merged)
    void merged.quiescent.then((confirmed) => {
      if (confirmed && !disposed) enqueueReconcileIntent(serverName)
    })
  }

  /** Merge one close result into the store; false when cleanup is unconfirmed. */
  function mergeCleanup(
    rec: ServerRecord,
    result: McpCloseResult | undefined,
    cause: CleanupCause,
    fingerprint = cleanupFingerprintOf(rec),
  ): boolean {
    if (cleanupConfirmed(result)) return !cleanupBlocked(rec.serverName)
    recordCleanup(rec.serverName, fingerprint, cause, Promise.resolve(false))
    return false
  }

  /**
   * Await one teardown seam or its budget. An expired seam records a latch with
   * a quiescence promise derived from the still-running work; a completed but
   * unconfirmed seam records `upstream-unconfirmed`.
   */
  async function teardownSeam<T>(
    serverName: string,
    fingerprint: string,
    cause: CleanupCause,
    work: Promise<T>,
    budgetMs: number,
    confirmed: (value: T) => boolean,
  ): Promise<boolean> {
    let outcome: T | typeof BUDGET_EXPIRED
    try {
      outcome = await withBudget(work, budgetMs)
    } catch {
      // A throwing teardown is as unconfirmed as a hung one.
      recordCleanup(serverName, fingerprint, 'upstream-unconfirmed', Promise.resolve(false))
      logger.warn('mcp-scope(' + serverName + '): the teardown threw; the cleanup stays latched')
      return false
    }
    if (outcome === BUDGET_EXPIRED) {
      contain(work)
      recordCleanup(serverName, fingerprint, cause, work.then(confirmed, (): boolean => false))
      logger.warn('mcp-scope(' + serverName + '): ' + cause + ' exceeded its budget; the teardown stays latched')
      return false
    }
    if (!confirmed(outcome)) {
      recordCleanup(serverName, fingerprint, 'upstream-unconfirmed', Promise.resolve(false))
      logger.warn('mcp-scope(' + serverName + '): the teardown did not confirm its cleanup')
      return false
    }
    return true
  }

  /** Back-compat wrapper: one unconfirmed close result is an upstream-cause latch. */
  function mergeCleanupFailure(rec: ServerRecord, result: McpCloseResult | undefined): boolean {
    return mergeCleanup(rec, result, 'upstream-unconfirmed')
  }

  /**
   * Budget an OFF-LANE disposal (late reaper, activation failure, orphan probe
   * seat): a breach records the same cleanup cause/quiescence as a lane seam,
   * so no teardown seam is unbounded any more.
   */
  function disposeOffLane<T>(
    serverName: string,
    fingerprint: string,
    cause: CleanupCause,
    work: Promise<T>,
    budgetMs: number,
    confirmed: (value: T) => boolean,
    stillOwns: () => boolean = () => true,
  ): void {
    // A detached close may settle long after its generation is gone: only the
    // generation that still owns the record may turn it into a process latch
    // (H4). A stale result is logged and dropped, never merged into a remount.
    const latch = (entryCause: CleanupCause, quiescent: Promise<boolean>): void => {
      if (!stillOwns()) {
        logger.warn('mcp-scope(' + serverName + '): a detached teardown settled after a newer generation; result ignored')
        return
      }
      recordCleanup(serverName, fingerprint, entryCause, quiescent)
    }
    void withBudget(work, budgetMs).then((outcome) => {
      if (outcome === BUDGET_EXPIRED) {
        contain(work)
        latch(cause, work.then(confirmed, (): boolean => false))
        logger.warn('mcp-scope(' + serverName + '): ' + cause + ' exceeded its budget (off-lane teardown)')
      } else if (!confirmed(outcome)) {
        latch('upstream-unconfirmed', Promise.resolve(false))
      }
    }, () => {
      latch('upstream-unconfirmed', Promise.resolve(false))
    })
  }

  /**
   * Release a stale latch after a definition change, only when every abandoned
   * seam proved quiescence within the bounded wait. Never releases an absent-row
   * latch or the same definition (terminal until a Host process restart).
   */
  async function releaseCleanupIfQuiescent(serverName: string, nextFingerprint: string): Promise<boolean> {
    const entry = PROCESS_CLEANUP.get(serverName)
    if (entry === undefined) return true
    // recordCleanup/merge keep `absentRow === (fingerprint === '')`, so the
    // named flag covers the empty-fingerprint clause too.
    if (nextFingerprint === '' || entry.absentRow || entry.fingerprint === nextFingerprint) {
      return false
    }
    const outcome = await withBudget(entry.quiescent.catch((): boolean => false), CLEANUP_RELEASE_WAIT_MS)
    // A new off-lane latch may have replaced the entry while we waited: only the
    // entry we actually proved quiescent may be released.
    if (PROCESS_CLEANUP.get(serverName) !== entry) return false
    if (outcome !== true) {
      // A late confirmation must wake the reconcile pass: no timer exists, and
      // another plugin generation must not be required to retry the release.
      void entry.quiescent.then((confirmed) => {
        if (confirmed && !disposed) enqueueReconcileIntent(serverName)
      }).catch(() => undefined)
      warnCleanupName(serverName)
      return false
    }
    PROCESS_CLEANUP.delete(serverName)
    logger.info('mcp-scope(' + serverName + '): the abandoned teardown is confirmed; the cleanup latch is released')
    return true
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
  async function ensureSeat(rec: ServerRecord, def: ServerDef): Promise<ServerSeat> {
    const name = rec.serverName
    const genBudgets = seatBudgetsOf(def)
    const budgetMs = genBudgets.mountMs
    const pendingTeardown = seatTeardowns.get(name)
    if (pendingTeardown !== undefined) {
      const settled = await withBudget(pendingTeardown, budgetMs)
      if (settled === BUDGET_EXPIRED) {
        throw new RuntimeActionError('cleanup', 'the previous seat teardown did not settle before the host budget')
      }
    }
    if (cleanupBlocked(name)) {
      warnCleanup(rec)
      throw new RuntimeActionError('cleanup', CLEANUP_MESSAGE)
    }
    if (rec.seatRef !== undefined && rec.seatRef.alive) {
      // A reused seat keeps ITS generation budgets (a test/probe on a live seat
      // must not rewrite the budgets of the generation that owns it).
      rec.seatBudgets ??= genBudgets
      return rec.seatRef
    }
    if (rec.seat !== undefined) {
      const pending = rec.seat
      const outcome = await withBudget(pending.then((seat) => seat, () => undefined), budgetMs)
      if (outcome === BUDGET_EXPIRED) {
        throw new RuntimeActionError('timeout', 'the server seat did not settle before the host budget')
      }
      const seat = outcome
      if (seat !== undefined && seat.alive) {
        rec.seatRef = seat
        rec.seatBudgets ??= genBudgets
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
    rec.seatBudgets = genBudgets
    // Single-flight the WHOLE creation: two callers (a probe lease and a lane
    // mount) must never create two seat fibers for one serverName. The promise
    // is installed synchronously before the first await; a caller that arrives
    // later joins it through the `rec.seat` branch above.
    let creation: Promise<ServerSeat> | undefined = rec.seat as Promise<ServerSeat> | undefined
    if (creation === undefined) {
      // Record the definition that CREATES this seat BEFORE the fiber exists: a
      // pending-seat teardown latch must name its true generation, never a
      // definition edit that landed while the seat was in flight.
      rec.seatCreationFingerprint = fingerprintDefinition(def)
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
            ...(def.maxSyncTools === undefined ? {} : { maxSyncTools: def.maxSyncTools }),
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
        disposeOffLane(
          name,
          fingerprintDefinition(def),
          'seat-budget',
          seat.disposeSeat(),
          genBudgets.seatDisposeMs,
          cleanupConfirmed,
          // Fail-open for a removed row: its record is gone, so a later re-add
          // must not inherit a latch from a seat it never owned.
          () => records.get(name) === rec && rec.seatRef !== seat,
        )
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
   * fiber); an unconfirmed seam records the cleanup store (failed{cleanup}) with
   * its quiescence promise, and the reconcile pass may release a budget-cause
   * latch only once that promise confirms. Concurrent calls coalesce on ONE
   * teardown promise (H2b).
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
    /**
     * Fingerprint of the generation being torn down: the mounted definition,
     * else the definition that CREATED the seat (the live row is a last resort
     * for a never-bound lease).
     */
    const genFingerprint = cleanupFingerprintOf(rec)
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
    const drained = await withBudget(
      Promise.allSettled(pendingProbes).then(() => undefined),
      rec.seatBudgets?.probeDrainMs ?? probeDrainBudget(),
    )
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
      // The registry owns the owner-teardown budget and hands back the REAL
      // quiescence of an abandoned dispose (a late confirmation may release it).
      const ownerDisposal = await oauth.disposeOwner(name)
      if (ownerDisposal.result !== undefined && !cleanupConfirmed(ownerDisposal.result)) {
        recordCleanup(name, genFingerprint, 'owner-budget', ownerDisposal.quiescence)
        warnCleanup(rec)
        logger.warn('mcp-scope(' + name + '): the OAuth owner cleanup was not confirmed during seat teardown')
      }
    } catch (error) {
      recordCleanup(name, genFingerprint, 'owner-budget', Promise.resolve(false))
      warnCleanup(rec)
      logger.warn('mcp-scope(' + name + '): the OAuth owner could not be disposed: ' + safeErrorText(error))
    }
    let target = seat
    if (target === undefined && pendingSeat !== undefined) {
      const outcome = await withBudget(pendingSeat.catch((): undefined => undefined), mountBudget(name))
      if (outcome === BUDGET_EXPIRED) {
        recordCleanup(name, genFingerprint, 'seat-budget', Promise.resolve(false))
        warnCleanup(rec)
        logger.warn('mcp-scope(' + name + '): a pending seat did not settle before its teardown budget')
        return
      }
      target = outcome
    }
    if (target === undefined) {
      rec.seatCreationFingerprint = undefined
      return
    }
    const seatClean = await teardownSeam(
      name,
      genFingerprint,
      'seat-budget',
      target.disposeSeat(),
      seatDisposeBudget(name),
      cleanupConfirmed,
    )
    if (!seatClean) {
      warnCleanup(rec)
      logger.warn('mcp-scope(' + name + '): the seat fiber teardown did not confirm cleanup; the server is quarantined')
    } else {
      // The seat is fully gone: its creation identity must not outlive it.
      rec.seatCreationFingerprint = undefined
      if (!cleanupBlocked(name)) {
        rec.seatBudgets = undefined
        rec.instBudgetMs = undefined
      }
    }
  }

  /** Read the live document row of one server (last duplicate wins). */
  function liveDefinition(serverName: string): ServerDef | undefined {
    return lastDefinitionOf(options.getDoc().servers, serverName)
  }

  /**
   * Shared D6 cleanup guard of every action: the ONE process-wide cleanup store
   * blocks with the fixed 409 cleanup code. It is released by the reconcile pass
   * only after quiescence + a changed definition (or by a Host process restart).
   */
  function cleanupGuard(serverName: string): void {
    if (!cleanupBlocked(serverName)) return
    warnCleanupName(serverName)
    throw new RuntimeActionError('cleanup', CLEANUP_MESSAGE)
  }

  /**
   * The duplicate OAuth credential-key guard (host read path). Two rows sharing
   * one persisted/inherited record would cross-sign-out each other's grant, so
   * the mount/authorize boundary refuses the configuration instead of trusting
   * the editor-only `validateDoc` check. True when another row's EFFECTIVE key
   * resolves to the same credential record.
   */
  function hasDuplicateCredentialKey(serverName: string, doc = options.getDoc()): boolean {
    const def = oauthDefinitionOf(lastDefinitionOf(doc.servers, serverName))
    if (def === undefined) return false
    let key: string
    try {
      key = String(effectiveCredentialKey(def))
    } catch {
      // A malformed explicit key is the adapter's own fixed refusal.
      return false
    }
    for (const other of doc.servers) {
      if (other.serverName === serverName || other.transport !== 'streamable-http') continue
      const otherDef = oauthDefinitionOf(other)
      if (otherDef === undefined) continue
      // Compare the EFFECTIVE key, not just the explicit one: an explicit key
      // equal to another row's derived key shares the same record too.
      let otherKey: string
      try {
        otherKey = String(effectiveCredentialKey(otherDef))
      } catch {
        // A malformed row is refused by the adapter on its own mount.
        continue
      }
      if (otherKey === key) return true
    }
    return false
  }

  /**
   * The live OAuth row of one server, or a fixed business failure. The three
   * OAuth actions validate against the DOCUMENT (not a runtime record): a
   * globally disabled or never-mounted server must still be authorizable.
   */
  function requireOAuthDefinition(
    serverName: string,
    guard: { allowQuarantined?: boolean } = {},
  ): StreamableHttpServerDef {
    const doc = options.getDoc()
    const def = lastDefinitionOf(doc.servers, serverName)
    if (def === undefined) throw new RuntimeActionError('not-found', 'server is not configured')
    const oauthDef = oauthDefinitionOf(def)
    if (oauthDef === undefined) {
      throw new RuntimeActionError('oauth-not-configured', OAUTH_ACTION_MESSAGES['oauth-not-configured'])
    }
    // A foreign-namespace credential key can never address this plugin's record:
    // refuse it as a configuration business failure on every OAuth action instead
    // of letting the seat host report a generic activation/unavailable failure.
    const explicitKey = oauthDef.oauth.credentialKey
    if (explicitKey !== undefined && !PLUGIN_CREDENTIAL_KEY_PATTERN.test(explicitKey)) {
      throw new RuntimeActionError('config', 'oauth.credentialKey must match ' + String(PLUGIN_CREDENTIAL_KEY_PATTERN))
    }
    if (hasDuplicateCredentialKey(serverName, doc)) {
      throw new RuntimeActionError('config', 'duplicate oauth.credentialKey')
    }
    // The quarantine bypass is the OWNER-budget recovery channel only. An
    // instance/upstream-unconfirmed or absent-row latch keeps the grant and
    // answers the fixed cleanup 409: deleting the grant while a live abandoned
    // generation may still refresh/commit could recreate the record.
    const ownerRecovery = guard.allowQuarantined === true && ownerRecoveryOf(serverName)
    if (!ownerRecovery) {
      if (guard.allowQuarantined === true && cleanupBlocked(serverName)) {
        logger.warn('mcp-scope(' + serverName + '): the sign-out quarantine bypass is refused (cause=' + PROCESS_CLEANUP.get(serverName)?.cause + ')')
      }
      cleanupGuard(serverName)
    }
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
      // A live instance must be stopped through the ONE stop path first: the seat
      // owns it, but its close result must reach the cleanup store (S1).
      if (rec.instance !== undefined) {
        const clean = await unmount(rec)
        if (!clean) throw new RuntimeActionError('cleanup', CLEANUP_MESSAGE)
      }
      await dropSeat(rec)
    }
    const seat = await ensureSeat(rec, def)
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
    const def = lastDefinitionOf(doc.servers, serverName)
    if (def === undefined || isServerDisabled(doc, serverName) || manualStopped.has(serverName)) return
    const rec = records.get(serverName)
    if (rec === undefined || cleanupBlocked(rec.serverName) || rec.instance !== undefined) return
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
    const failureFp = cleanupFingerprintOf(rec)
    // MF-5: route the disposal through the seat's ONE stop channel so the seat
    // clears its internal instance slot and caches this disposal. Disposing the
    // instance directly here left the slot armed, and a later dropSeat disposed
    // the SAME instance twice (the second call returns the still-open closure
    // cell = a false unconfirmed cleanup).
    const seat = rec.seatRef
    disposeOffLane(
      rec.serverName,
      failureFp,
      'teardown-budget',
      seat !== undefined ? seat.stopInstance() : disposeServerInstance(instance),
      teardownBudget(rec.serverName),
      (result) => {
        // H4: never merge a detached activation's result into a remounted record.
        if (!disposed && !rec.retired && rec.epoch === failureEpoch && rec.instance === undefined) {
          // The unconfirmed-close latch is already recorded by disposeOffLane's
          // `latch`; only the projection wake belongs to this callback.
          notifyStatusWaiters()
        }
        return cleanupConfirmed(result)
      },
      () => !disposed && !rec.retired && rec.epoch === failureEpoch && rec.instance === undefined,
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
    if (hasDuplicateCredentialKey(rec.serverName)) {
      // Host read path fail-closed: the row addresses a credential record that
      // another row also names (cross-sign-out risk); never mount it.
      rec.loadError = 'config'
      logger.error('mcp-scope(' + rec.serverName + '): duplicate oauth.credentialKey; the configuration is refused')
      return
    }
    const fp = fingerprintDefinition(def)
    if (cleanupBlocked(rec.serverName)) {
      // An unconfirmed teardown blocks the name. A CHANGED definition may release
      // it only after every abandoned seam proved quiescence (bounded wait).
      if (!(await releaseCleanupIfQuiescent(rec.serverName, fp))) {
        warnCleanup(rec)
        return
      }
    }
    if (rec.seatRef !== undefined && rec.seatFingerprint !== undefined && rec.seatFingerprint !== fp) {
      await dropSeat(rec)
      // The seat teardown itself can record an owner/seat-budget latch AFTER the
      // gate above was evaluated: mounting now would put a fresh generation on
      // top of an unconfirmed close (two live resources for one name).
      if (cleanupBlocked(rec.serverName)) {
        warnCleanup(rec)
        return
      }
    }
    let seat: ServerSeat
    try {
      seat = await ensureSeat(rec, def)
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
    rec.epoch = nextEpoch(rec.serverName)
    rec.instBudgetMs = instBudgetOf(def)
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
   * Stop one instance and revoke its published generation. Idempotent and total:
   * it never throws and records an unconfirmed seam in the one cleanup store.
   * Returns whether THIS teardown confirmed its cleanup; callers that also need
   * "the name is not latched" consult the store (a pre-existing latch must not
   * make sign-out believe its own instance teardown failed).
   */
  async function unmount(rec: ServerRecord): Promise<boolean> {
    rec.retired = true
    rec.attached = false
    // Revoke FIRST: a user-visible stop must withdraw the tools before the slow
    // transport teardown starts (fail closed, and matches the design contract).
    try {
      applier.removeServer(rec.serverName)
    } catch (error) {
      logger.error('mcp-scope(' + rec.serverName + '): could not revoke the server: ' + safeErrorText(error))
    }
    // Withdraw the projected phase together with the tools. The revoke-first
    // window can last a whole teardown budget: the row must never keep claiming
    // the revoked generation is `connected`. A manual stop then projects
    // `stopped` (its latch is set inside the lane before this call); a restart /
    // definition change projects `unknown` until the fresh mount seeds
    // `connecting`.
    rec.detachStatus?.()
    rec.detachStatus = undefined
    rec.status = undefined
    rec.handle = undefined
    // Capture and detach the instance BEFORE the bounded probe drain: the
    // manual-stop projection requires instance===undefined && status===undefined,
    // so a manual disconnect must read `stopped` during the drain, not `unknown`.
    const seat = rec.seatRef
    const instance = rec.instance
    rec.instance = undefined
    notifyStatusWaiters()
    const pendingProbes = [...rec.probes.values()]
    for (const controller of [...rec.probes.keys()]) controller.abort()
    rec.probes.clear()
    // Drain before disposing the seat/host the probe uses (upstream allSettled).
    // Bounded (H3): a probe that ignores its abort must not wedge the teardown;
    // the late result is discarded (the caller's test already returned timeout).
    const drained = await withBudget(
      Promise.allSettled(pendingProbes).then(() => undefined),
      rec.seatBudgets?.probeDrainMs ?? probeDrainBudget(),
    )
    if (drained === BUDGET_EXPIRED) {
      contain(Promise.allSettled(pendingProbes))
      logger.warn('mcp-scope(' + rec.serverName + '): the probe drain exceeded its budget; continuing the teardown')
    }
    // Bounded instance teardown (upstream closeTimeoutMs is only the connection
    // cleanup; its outer fiber disposal is unbounded). An expired budget is an
    // unconfirmed cleanup -> per-server quarantine (I5), never a silent continue.
    // Prefer the seat's cached/pending disposal whenever the seat still exists:
    // `rec.instance` may already be cleared by an earlier budgeted teardown, and
    // answering `disposeServerInstance(undefined)` would claim a clean close
    // while the real one is still in flight (sign-out would then delete a grant
    // a live abandoned generation may still refresh).
    const disposal = seat !== undefined ? seat.stopInstance() : disposeServerInstance(instance)
    const clean = await teardownSeam(
      rec.serverName,
      cleanupFingerprintOf(rec),
      'teardown-budget',
      disposal,
      teardownBudget(rec.serverName),
      cleanupConfirmed,
    )
    if (!clean) warnCleanup(rec)
    try {
      rec.seatRef?.resetCapture()
    } catch (error) {
      logger.warn('mcp-scope(' + rec.serverName + '): capture reset during stop failed: ' + safeErrorText(error))
    }
    rec.publishedVersion = undefined
    rec.captureCount = 0
    notifyStatusWaiters()
    rec.truncated = false
    rec.syncedAt = undefined
    rec.seam = undefined
    if (instance !== undefined) logger.info('mcp-scope(' + rec.serverName + '): server stopped')
    return clean
  }

  /** Unmount then mount the live definition (manual restart / definition change). */
  async function remount(rec: ServerRecord): Promise<void> {
    // Definition changes / restarts revoke FIRST too: if the new mount fails,
    // the model must not keep calling tools of a generation that is gone.
    const clean = await unmount(rec)
    if (!clean) return
    if (disposed) return
    const doc = options.getDoc()
    const live = lastDefinitionOf(doc.servers, rec.serverName)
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
      // A process latch left by an earlier plugin generation is projected from
      // the single store (failed{cleanup}); actions answer 409 until released.
    }
    return rec
  }

  /** Guard shared by every action: configured, not globally disabled, cleanup confirmed. */
  function assertActionable(serverName: string): ServerDef {
    const doc = options.getDoc()
    const def = lastDefinitionOf(doc.servers, serverName)
    if (def === undefined) throw new RuntimeActionError('not-found', 'server is not configured')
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
    const doc = options.getDoc()
    const def = lastDefinitionOf(doc.servers, serverName)
    if (def === undefined) throw new RuntimeActionError('not-found', 'server is not configured')
    cleanupGuard(serverName)
    // A probe opens the seat host and reads/refreshes the row's grant: the
    // duplicate-key refusal must cover Test too, or a shared record stays
    // usable through a second row even though mount/authorize refuse it.
    if (hasDuplicateCredentialKey(serverName, doc)) {
      logger.warn('mcp-scope(' + serverName + '): duplicate oauth.credentialKey; the probe is refused')
      throw new RuntimeActionError('config', 'duplicate oauth.credentialKey')
    }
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
    if (error instanceof OAuthActionError) {
      // `oauth-cleanup` is the registry's internal identity; on the wire it is the
      // fixed cleanup 409 (an unconfirmed cleanup keeps the grant). Callers that
      // need the latch/quiescence decision use the ORIGINAL error, not this code.
      return new RuntimeActionError(error.code === 'oauth-cleanup' ? 'cleanup' : error.code, error.message)
    }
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
      cleanupFailure: cleanupBlocked(rec.serverName),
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
  function projectServer(doc: McpScopeDoc, serverName: string, def?: ServerDef, includeActions = false): ServerRuntimeView {
    const oauthConfigured = def?.transport === 'streamable-http' && def.oauth !== undefined
    const configured = def !== undefined
    const disabled = configured && isServerDisabled(doc, serverName)
    const row = projectStatus({
      serverName,
      record: statusRecordOf(records.get(serverName)),
      oauthConfigured,
      disabled,
      configured,
      // Intent alone never reports `stopped`: while an instance/status exists the
      // row must state the real upstream phase (I1).
      manualStopped:
        manualStopped.has(serverName) &&
        records.get(serverName)?.instance === undefined &&
        records.get(serverName)?.status === undefined,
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
    // Action polling requests one journal. Avoid projecting every unrelated
    // OAuth attempt and action ring only to discard those rows.
    if (serverName !== undefined) {
      const def = lastDefinitionOf(doc.servers, serverName)
      if (def !== undefined || records.has(serverName)) servers.push(projectServer(doc, serverName, def, true))
      return { v: 1, at: now(), servers }
    }
    const inDoc = new Set<string>()
    for (const def of doc.servers) {
      inDoc.add(def.serverName)
      servers.push(projectServer(doc, def.serverName, def))
    }
    for (const rec of records.values()) {
      if (inDoc.has(rec.serverName)) continue
      // Retained orphan row: no longer named by the document, kept only while
      // its teardown is unconfirmed (E7/D6).
      servers.push(projectServer(doc, rec.serverName))
    }
    return { v: 1, at: now(), servers, chain: chainView() }
  }

  /**
   * Dispose one OAuth owner (the registry owns the owner-teardown budget). An
   * unconfirmed result is latched with the REAL quiescence and its owner-budget
   * cause; the caller never merges it as a terminal upstream-unconfirmed close.
   */
  async function disposeOwnerBounded(serverName: string): Promise<McpCloseResult | undefined> {
    let disposal: Awaited<ReturnType<OAuthRegistry['disposeOwner']>>
    try {
      disposal = await oauth.disposeOwner(serverName)
    } catch (error) {
      recordCleanup(serverName, cleanupFingerprintOf(records.get(serverName)), 'owner-budget', Promise.resolve(false))
      logger.warn('mcp-scope(' + serverName + '): the OAuth owner could not be disposed during reconcile: ' + safeErrorText(error))
      return { closeConfirmed: false }
    }
    if (disposal.result !== undefined && !cleanupConfirmed(disposal.result)) {
      recordCleanup(serverName, cleanupFingerprintOf(records.get(serverName)), 'owner-budget', disposal.quiescence)
      logger.warn('mcp-scope(' + serverName + '): the OAuth owner cleanup was not confirmed during reconcile')
    }
    return disposal.result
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
    // guard row (D6): it must never be remounted until the Host process restarts
    // (a plugin fiber reload keeps the latch).
    if (def === undefined) {
      manualStopped.delete(serverName)
      if (rec === undefined) return
      if (rec.instance === undefined && cleanupBlocked(serverName)) {
        // The row is gone but its teardown never confirmed: retire the OAuth
        // owner now (its effects must not outlive the row) and keep the guard.
        // The owner-budget latch (with its real quiescence) is recorded inside.
        await disposeOwnerBounded(serverName)
        warnCleanup(rec)
        return
      }
      await unmount(rec)
      // The seat teardown can latch (owner/seat budget) AFTER the instance
      // teardown looked clean. Re-check the store after BOTH steps: only a name
      // that is still clean may drop its record, otherwise it stays as a
      // configured:false orphan guard row.
      await dropSeat(rec)
      if (!cleanupBlocked(serverName)) {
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
      if (rec.instance !== undefined || rec.status !== undefined) await unmount(rec)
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
    if (cleanupBlocked(serverName) && !(await releaseCleanupIfQuiescent(serverName, fp))) {
      // Keep a guard row so the status projection can report failed{cleanup}
      // even when this manager generation never mounted the server.
      if (records.get(serverName) === undefined) ensureRecord(serverName)
      warnCleanupName(serverName)
      return
    }
    // Duplicate effective credential keys are a host read-path failure: a row
    // mounted before another row started sharing its record must stop serving
    // that shared grant. Re-check on EVERY pass (the document can be edited
    // out-of-band while the generation stays live).
    if (
      rec !== undefined &&
      (rec.instance !== undefined || rec.seatRef !== undefined) &&
      hasDuplicateCredentialKey(serverName)
    ) {
      if (rec.instance !== undefined) await unmount(rec)
      rec.loadError = 'config'
      logger.warn('mcp-scope(' + serverName + '): duplicate oauth.credentialKey; the mounted generation is revoked')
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
    exclusive<T>(
      serverName: string,
      work: () => Promise<T>,
      options?: { allowQuarantined?: boolean },
    ): Promise<T> {
      const ambient = ambientAction
      return enqueueLane(serverName, {
        kind: 'action',
        action: ambient?.action ?? 'sign-out',
        ...(ambient?.journalId === undefined ? {} : { actionId: ambient.journalId }),
        ...(options?.allowQuarantined === true ? { allowQuarantined: true } : {}),
      }, work)
    },
    fingerprint(serverName: string): string | undefined {
      const def = liveDefinition(serverName)
      return def === undefined ? undefined : fingerprintDefinition(def)
    },
    recoveryAllowed(serverName: string): boolean {
      // No latch is always fine; any latch is fine only through the all-owner
      // recovery channel. Re-evaluated before the grant deletion, not only at
      // the action entry.
      return !cleanupBlocked(serverName) || ownerRecoveryOf(serverName)
    },
    wantsInstance(serverName: string): boolean {
      const doc = options.getDoc()
      return lastDefinitionOf(doc.servers, serverName) !== undefined
        && !isServerDisabled(doc, serverName)
        && !manualStopped.has(serverName)
    },
    async unmount(serverName: string): Promise<boolean> {
      const rec = records.get(serverName)
      if (rec === undefined) return true
      const clean = await unmount(rec)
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
      try {
        await enqueueLane(serverName, actionJobMeta('connect'), async () => {
          if (disposed) return
          // Intent is applied INSIDE the lane: a refused/abandoned job leaves no
          // state behind (I5), and a queued disconnect cannot be overwritten early.
          manualStopped.delete(serverName)
          const rec = ensureRecord(serverName)
          const status = rec.status
          const running = rec.instance !== undefined && (status === undefined || status.state !== 'failed') && rec.loadError === undefined
          if (running) return
          if (rec.instance !== undefined) {
            // A failed instance is a stop-like path: withdraw its capture first
            // so a failed re-mount cannot leave stale tools visible.
            const clean = await unmount(rec)
            if (!clean) return
          }
          if (disposed) return
          const doc = options.getDoc()
          const def = lastDefinitionOf(doc.servers, serverName)
          if (def === undefined || isServerDisabled(doc, serverName)) return
          await beginMount(rec, def)
        })
      } catch (error) {
        throw asActionError(error)
      }
      return { name: serverName, phase: projectedPhase(serverName) }
    },

    async disconnect(serverName: string): Promise<RuntimeActionResult> {
      assertActionable(serverName)
      try {
        await enqueueLane(serverName, actionJobMeta('disconnect'), async () => {
          if (disposed) return
          // Latch only once the stop job actually starts: a queue rejection or
          // queue-deadline abandonment must not report a false `stopped`.
          const live = liveDefinition(serverName)
          if (live === undefined) return
          manualStopped.set(serverName, fingerprintDefinition(live))
          const rec = records.get(serverName)
          if (rec === undefined) return
          await unmount(rec)
        })
      } catch (error) {
        throw asActionError(error)
      }
      return { name: serverName, phase: projectedPhase(serverName) }
    },

    async restart(serverName: string): Promise<RuntimeActionResult> {
      assertActionable(serverName)
      try {
        await enqueueLane(serverName, actionJobMeta('restart'), async () => {
          if (disposed) return
          manualStopped.delete(serverName)
          const doc = options.getDoc()
          const live = lastDefinitionOf(doc.servers, serverName)
          if (live === undefined || isServerDisabled(doc, serverName)) return
          const rec = ensureRecord(serverName)
          if (cleanupBlocked(serverName)) {
            // A latch is released by the reconcile pass after quiescence; a
            // manual restart never bypasses assertActionable's cleanup guard.
            warnCleanup(rec)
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
        seat = await ensureSeat(rec, def)
        // The record may have been removed while the seat was starting (test is
        // not serialized on the lane): never leak a seat for a name the
        // manager no longer tracks.
        if (records.get(serverName) !== rec) {
          disposeOffLane(
            serverName,
            fingerprintDefinition(def),
            'seat-budget',
            seat.disposeSeat(),
            rec.seatBudgets?.seatDisposeMs ?? seatDisposeBudget(serverName),
            cleanupConfirmed,
            // Same fail-open rule: a re-added name is a new record.
            () => records.get(serverName) === rec && rec.seatRef !== seat,
          )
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
      let temporarySeatClean = true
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
        const probeOutcome = await withBudget(
          probePromise,
          probeWaitBudget(def.closeTimeoutMs ?? SERVER_DEFAULTS.closeTimeoutMs, probe?.timeoutMs ?? TEST_PROBE_TIMEOUT_MS),
        )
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
            // An unconfirmed temporary-seat teardown must fail the test: the row
            // is quarantined and the wire cannot claim a clean probe.
            if (cleanupBlocked(serverName)) temporarySeatClean = false
          }
        }
      }
      const clean = temporarySeatClean && result.closeConfirmed && result.cleanupError === undefined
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
        const failure = asActionError(error)
        // An unconfirmed owner replacement is a lifecycle failure, not a plain
        // retryable refusal: latch it so the next authorize cannot start a
        // second owner over the still-live one (I4 / S4).
        const oauthError = error instanceof OAuthActionError ? error : undefined
        if (oauthError?.code === 'oauth-cleanup') {
          const rec = ensureRecord(serverName)
          const quiescence = oauthError.quiescence
          if (quiescence !== undefined) {
            // The registry's abandoned owner cleanup: keep the REAL quiescence and
            // the owner-budget cause so a late confirmation can release it.
            recordCleanup(serverName, cleanupFingerprintOf(rec), 'owner-budget', quiescence)
          } else {
            mergeCleanupFailure(rec, { closeConfirmed: false })
          }
          warnCleanup(rec)
        }
        throw failure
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
      // Sign-out is the explicit OWNER-budget recovery channel: with an
      // owner-budget latch it may still delete the grant/record (the registry
      // passes the same flag to its exclusive job). Any other latch keeps the
      // fixed cleanup 409 through requireOAuthDefinition.
      requireOAuthDefinition(serverName, { allowQuarantined: true })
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
        const oauthError = error instanceof OAuthActionError ? error : undefined
        if (oauthError?.code === 'oauth-cleanup') {
          // Grant kept, remount blocked: retain the unconfirmed cleanup so the
          // row reports failed{cleanup} until the Host process restarts — not a
          // plugin fiber reload (D6).
          const rec = ensureRecord(serverName)
          const quiescence = oauthError.quiescence
          if (quiescence !== undefined) {
            recordCleanup(serverName, cleanupFingerprintOf(rec), 'owner-budget', quiescence)
          } else if (!cleanupBlocked(serverName)) {
            // Only an UNLATCHED store gets the synthetic terminal close. When a
            // seam already latched (e.g. the instance unmount recorded
            // teardown-budget + its REAL quiescence), merging a
            // `resolved(false)` upstream-unconfirmed entry would turn a
            // recoverable budget cause into a Host-restart terminal one.
            mergeCleanupFailure(rec, { closeConfirmed: false })
          }
          warnCleanup(rec)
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
        // different server/action is a fixed conflict; a definition change is
        // the additive `stale` 409 (the action must be retried with a fresh id);
        // the same LIVE action is joined (one execution, both waiters see its
        // result); a terminal entry is replayed without executing again.
        if (existing.serverName !== request.server || existing.action !== request.action) {
          throw new RuntimeActionError('conflict', 'actionId is already bound to a different action')
        }
        if (existing.defFingerprint !== defFingerprint) {
          throw new RuntimeActionError('stale', 'the definition changed; retry with a new action id')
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

    cleanupLatchNames(): readonly string[] {
      return [...PROCESS_CLEANUP.keys()]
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
      // Drop every pending bounded reconcile retry: a late wake must not enqueue
      // work into a disposed manager.
      for (const entry of reconcileRetry.values()) {
        if (entry.timer !== undefined) clearTimeout(entry.timer)
      }
      reconcileRetry.clear()
      const startedAt = now()
      logger.info(
        'mcp-scope(dispose): event=start queued=' + String(queuedJobs.size) + ' running=' + String(runningJobs.size),
      )
      // B3/H5b: the whole plugin teardown is capped. Cordis awaits this method
      // during fiber unload, so an unbounded await here hangs profile reload/HMR.
      const pending: Array<{ name: string; fingerprint: string; done: Promise<boolean>; start: () => void }> = []
      const teardown = (async (): Promise<void> => {
        // Build the per-record stop tasks BEFORE waiting on lanes: the plugin
        // cap can expire while a lane is still running, and the abandoned
        // teardown must still be latched with its quiescence promise.
        for (const rec of [...records.values()]) {
          const fingerprint = cleanupFingerprintOf(rec)
          let start!: () => void
          const started = new Promise<void>((resolve) => { start = resolve })
          const done = started.then(async (): Promise<boolean> => {
            // Quiescence of THIS stop task: remaining unconfirmed seams record
            // their own latch (and merge into this name), so completing the
            // stop calls is the plugin-dispose quiescence signal.
            await unmount(rec)
            await dropSeat(rec)
            return true
          }).then((ok) => ok, (): boolean => false)
          pending.push({ name: rec.serverName, fingerprint, done, start })
        }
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
        for (const entry of pending) entry.start()
        await Promise.allSettled(pending.map((entry) => entry.done))
      })()
      const outcome = await withBudget(teardown, pluginDisposeMs)
      if (outcome === BUDGET_EXPIRED) {
        contain(teardown)
        // The abandoned teardown may still own a live instance/seat — or have
        // reached dropSeat, which clears instance/seatRef BEFORE awaiting the
        // seat fiber. Latch EVERY tracked record with the quiescence of its own
        // abandoned stop, so a later generation can release it only once the
        // resources are proven gone.
        for (const entry of pending) {
          recordCleanup(entry.name, entry.fingerprint, 'plugin-dispose', entry.done)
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
