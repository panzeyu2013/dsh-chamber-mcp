/**
 * Registration lifecycle of the MCP tool views (browser half).
 *
 * The keyed `tool.call.toolview` slot dispatches by EXACT wire tool name, and
 * MCP names only exist once a server has listed its tools, so the view set has
 * to be reconciled rather than declared: this module keeps the live
 * registration set in step with the MCP tools a session actually offered the
 * model, and disposes what left.
 *
 * Two pieces, kept apart so each is testable without a browser:
 *
 * - {@link createToolCardRegistry} — the diff. Desired names in, keyed views
 *   registered/disposed out, under a hard cap (the keyed dispatch is a linear
 *   scan of the slot's entries, so an unbounded set would tax every tool row
 *   in the transcript);
 * - {@link startToolCardObserver} — the source. Watches the staged session's
 *   event window for MCP tool names. If the service is unavailable, calls
 *   keep the generic row supplied by dsh.
 *
 * @module
 */

import type { ServerDef } from '../../shared/model.js'
import { createMcpToolWindowReader, identifyMcpTool, type McpToolEventWindow, type McpToolIdentity } from './names.js'

/**
 * Registers one keyed tool view for an exact wire name. Returns its disposer,
 * or `undefined` when the registration could not be installed (the caller
 * reports it and retries later).
 */
export interface ToolViewHost {
  register(identity: McpToolIdentity): (() => void) | undefined
}

/**
 * Registered-view cap. One server may legally list up to its capture cap
 * (default 2000, `maxSyncTools` up to 10000) of tools, and the keyed dispatch
 * projects the slot's whole entry list on
 * every rendered row (`entriesOfSlot` is computed per call, not memoized), so
 * the row lane registers at most this many names and leaves the rest on the
 * shipped generic row.
 */
export const DEFAULT_TOOL_VIEW_LIMIT = 256

/** Construction deps of the registry. */
export interface ToolCardRegistryOptions {
  host: ToolViewHost
  /** Live configured servers (the settings document projection). */
  servers: () => readonly ServerDef[]
  /** Cap override (tests). */
  limit?: number
  /** Called once per refused name when the cap is hit. */
  onRefuse?: (publicName: string) => void
  /**
   * Called when one reconciliation could not run to completion. Reconciliation
   * happens inside framework publish paths (a session window mutation, a
   * settings commit), so a throw here would surface as a broken transcript or a
   * broken settings UI — the lane reports and degrades instead.
   */
  onError?: (error: unknown) => void
}

/** The diff between discovered MCP tools and registered views. */
export interface ToolCardRegistry {
  /** Reconcile the registered set against names seen in one session window. */
  sync(names: readonly string[]): void
  /**
   * Re-run the last reconciliation against the CURRENT server document, so a
   * transport switch (or a server leaving the document) is reflected without
   * waiting for the next discovery.
   */
  resync(): void
  /** Number of live registrations (diagnostics and tests). */
  size(): number
  /** Dispose every registration (plugin teardown). */
  dispose(): void
}

/** Whether a re-registration is needed (transport badge follows the document). */
function sameIdentity(left: McpToolIdentity, right: McpToolIdentity): boolean {
  return (
    left.publicName === right.publicName &&
    left.serverName === right.serverName &&
    left.toolName === right.toolName &&
    left.transport === right.transport &&
    left.loader === right.loader
  )
}

/**
 * Create the registration diff.
 *
 * @param options - host registrar, live server source and cap.
 * @returns the registry.
 */
export function createToolCardRegistry(options: ToolCardRegistryOptions): ToolCardRegistry {
  const limit = options.limit ?? DEFAULT_TOOL_VIEW_LIMIT
  const applied = new Map<string, { identity: McpToolIdentity; dispose: () => void }>()
  let lastNames: readonly string[] = []
  let disposed = false

  const reconcile = (names: readonly string[]) => {
    if (disposed) return
    try {
      reconcileInner(names)
    } catch (error) {
      options.onError?.(error)
    }
  }

  const reconcileInner = (names: readonly string[]) => {
    const servers = options.servers()
    const desired = new Map<string, McpToolIdentity>()
    for (const name of names) {
      const identity = identifyMcpTool(name, servers)
      if (identity !== undefined) desired.set(name, identity)
    }
    // Drop what left, or what the document re-shaped (server renamed,
    // transport switched): the identity is captured by the view's closure.
    for (const [name, entry] of [...applied]) {
      const want = desired.get(name)
      if (want === undefined || !sameIdentity(entry.identity, want)) {
        applied.delete(name)
        entry.dispose()
      }
    }
    for (const [name, identity] of desired) {
      if (applied.has(name)) continue
      if (applied.size >= limit) {
        options.onRefuse?.(name)
        continue
      }
      const dispose = options.host.register(identity)
      // A refused registration stays OUT of the applied set, so the next
      // discovery or settings pass retries it instead of leaving the name
      // permanently half-registered.
      if (typeof dispose !== 'function') continue
      applied.set(name, { identity, dispose })
    }
  }

  return {
    sync(names) {
      lastNames = [...names]
      reconcile(lastNames)
    },
    resync() {
      reconcile(lastNames)
    },
    size: () => applied.size,
    dispose() {
      if (disposed) return
      disposed = true
      for (const entry of applied.values()) entry.dispose()
      applied.clear()
    },
  }
}

/** Minimal observable source (getSnapshot + subscribe), no package import. */
interface SnapshotSource<Snapshot> {
  getSnapshot(): Snapshot
  subscribe(listener: () => void): () => void
}

/** One catalog row, narrowed to the ownership counts this lane reads. */
interface SessionListRowLike {
  /** Local reference counts by source; `mainView` marks the session on screen. */
  readonly retainedBy?: Readonly<Record<string, number>> | undefined
}

/** Navigation belongs to the view that retains the session. */
export interface SessionListLike {
  readonly byId: Readonly<Record<string, SessionListRowLike | undefined>>
}

/** The slice of the optional sessions service used by the observer. */
export interface SessionsLike {
  list: SnapshotSource<SessionListLike>
  binding?(id: string): { eventSource: SnapshotSource<McpToolEventWindow> } | undefined
  retainInfo?(id: string): SnapshotSource<unknown> | undefined
}

/** Construction deps of the observer. */
export interface ToolCardObserverOptions {
  /** The client session service, when the composition provides it. */
  sessions: SessionsLike | undefined
  registry: ToolCardRegistry
  /**
   * Called ONCE when the sessions service exists but its shape cannot be used
   * (a generation the lane does not know). The lane then stays off — every MCP
   * call keeps the shipped generic row — and this is the only signal that the
   * deployment and the lane disagree, so an unsupported runtime is diagnosable
   * instead of silently generic.
   */
  onUnsupported?: (reason: string) => void
}

/**
 * Watch the staged session's event window and feed every MCP tool name the
 * model was offered to the registry. Names accumulate across sessions: a
 * registration stays valid for the whole page, and rows in a revisited session
 * keep their custom view even when that session's window no longer reaches the
 * request that first named the tool.
 *
 * @param options - the sessions slice and the registry to feed.
 * @returns disposer detaching every subscription (plugin teardown).
 */
export function startToolCardObserver(options: ToolCardObserverOptions): () => void {
  const { sessions, registry } = options
  if (sessions === undefined) return () => {}
  const noop = () => {}
  // Probe the service before subscribing. Failures must stay out of the
  // framework's settings and transcript publish paths.
  const list = sessions.list
  if (
    list === undefined ||
    list === null ||
    typeof list.getSnapshot !== 'function' ||
    typeof list.subscribe !== 'function'
  ) {
    options.onUnsupported?.('the sessions service exposes no observable list snapshot')
    return noop
  }
  if (typeof sessions.binding !== 'function') {
    options.onUnsupported?.('the sessions service exposes no binding(id) window accessor')
    return noop
  }
  let offEvents: (() => void) | undefined
  let offRetain: (() => void) | undefined
  let boundId: string | undefined
  let boundSource: SnapshotSource<McpToolEventWindow> | undefined
  let readWindow = createMcpToolWindowReader()
  let disposed = false
  const seen = new Set<string>()

  /** Borrow one window; a throwing or absent accessor degrades to "no window". */
  const borrow = (id: string) => {
    try {
      return sessions.binding?.(id)
    } catch {
      return undefined
    }
  }

  const listSnapshot = (): SessionListLike | undefined => {
    try {
      return list.getSnapshot()
    } catch {
      return undefined
    }
  }

  const readBound = (source: SnapshotSource<McpToolEventWindow>) => {
    if (disposed || source !== boundSource) return
    let names: string[]
    try {
      const window = source.getSnapshot?.()
      if (window == null) return
      names = readWindow(window)
    } catch {
      return
    }
    let added = false
    for (const name of names) {
      if (seen.has(name)) continue
      seen.add(name)
      added = true
    }
    if (added) registry.sync([...seen])
  }

  // Keep the current window during a handover with two main-view retains.
  // Background sessions may have live bindings even when no view is open.
  const stagedId = (): string | undefined => {
    const rows = listSnapshot()?.byId
    if (rows == null) return undefined
    const inMainView = (row: SessionListRowLike | undefined) => {
      const count = row?.retainedBy?.mainView
      return typeof count === 'number' && count > 0
    }
    if (boundId !== undefined && inMainView(rows[boundId])) return boundId
    return Object.keys(rows).find(id => inMainView(rows[id]))
  }

  const bindStaged = () => {
    if (disposed) return
    const nextId = stagedId()
    const nextSource = nextId === undefined ? undefined : borrow(nextId)?.eventSource
    if (nextId === boundId && nextSource === boundSource) {
      // A read-only window can only be refreshed from the list or retain edge.
      if (nextSource !== undefined && offEvents === undefined) readBound(nextSource)
      return
    }
    boundSource = nextSource
    readWindow = createMcpToolWindowReader()
    offEvents?.()
    offEvents = undefined
    // The main-view retain is released BEFORE the next session gains it, so
    // watching the bound session's retain is what makes a stage switch
    // observable even when the catalog snapshot itself does not republish.
    if (boundId !== nextId) {
      boundId = nextId
      offRetain?.()
      offRetain = undefined
      if (nextId !== undefined) {
        try { offRetain = sessions.retainInfo?.(nextId)?.subscribe(bindStaged) } catch {}
      }
    }
    if (nextSource === undefined) return
    try {
      offEvents = nextSource.subscribe?.(() => readBound(nextSource))
    } catch {
      offEvents = undefined
    }
    readBound(nextSource)
  }

  let offList: (() => void) | undefined
  try {
    offList = list.subscribe(bindStaged)
    bindStaged()
  } catch (error) {
    options.onUnsupported?.(String(error))
    return noop
  }
  return () => {
    disposed = true
    offList?.()
    offEvents?.()
    offEvents = undefined
    offRetain?.()
    offRetain = undefined
  }
}
