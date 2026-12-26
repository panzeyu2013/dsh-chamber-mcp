/**
 * Shared mount harness for the section suites (acceptance + repaint).
 *
 * Nothing here is imported by production code: the suites drive the real
 * section component with injected store faces so assertions stay on the
 * documented behaviour. Helpers discover the FROZEN contract copy from the
 * shipped dictionaries so a missing key fails loudly instead of silently
 * matching English literals.
 */
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { McpScopeSection, type McpScopeSectionProps } from '../../src/client/section.tsx'
// pull the slot/locale module augmentations (register-site decls) into this program
import type {} from '../../src/client/index.ts'
import { en, zh } from '../../src/client/locales.ts'
import type { CredentialInfo } from '@deepseek-ai/dsh-credentials/types'
import type { McpScopeDoc } from '../../src/shared/model.ts'
import type {
  RuntimeAuthorizeResult,
  RuntimeProbeOptions,
  RuntimeSnapshot,
  RuntimeStore,
  RuntimeTestResult,
  ScanResult,
  ToolListView,
} from '../../src/client/runtime.ts'
import type { ImportSaveOutcome } from '../../src/shared/wire.ts'
export { viewOf } from './section-fixtures.ts'

type Dictionary = Record<string, string>

const dictionaries: Record<'en' | 'zh', Dictionary> = { en, zh }

/** The dictionary rendered by a mount (en unless stated). */
function dictOf(locale: 'en' | 'zh' = 'en'): Dictionary {
  return dictionaries[locale]
}

/** Locale reader with a missing-key recorder (never throws inside a render). */
function makeT(dict: Dictionary, missing: string[] = []) {
  return (key: string, params?: Record<string, string | number>): string => {
    const text = dict[key]
    if (text === undefined) {
      missing.push(key)
      return '[missing:' + key + ']'
    }
    return text.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
  }
}

const EMPTY_RUNTIME: RuntimeSnapshot = { phase: 'ready', servers: {} }

interface RecordedWrite {
  action:
    | 'addServer'
    | 'replaceServer'
    | 'removeServer'
    | 'toggleWorkspace'
    | 'toggleWorkspaces'
    | 'toggleWorkspaceServers'
    | 'restoreScopeValues'
    | 'setServerEnabled'
    | 'unsetCredential'
    | 'importServers'
  args: readonly unknown[]
}

interface RecordedCalls {
  refresh: { silent?: boolean; server?: string }[]
  connect: string[]
  disconnect: string[]
  restart: string[]
  test: string[]
  testProbe: (RuntimeProbeOptions | undefined)[]
  tools: string[]
  authorize: string[]
  cancel: { server: string; attemptId: string }[]
  signOut: string[]
  /** Any document-writing action (settings write) the section was observed to call. */
  writes: string[]
  /** The arguments of each write, keyed by action (the acceptance contract). */
  writeArgs: RecordedWrite[]
  /** Number of read-only import scans the section requested. */
  scans: number
}

interface Actions {
  refreshRuntime?: (options?: { silent?: boolean; server?: string }) => Promise<void>
  addServer?: (input: unknown) => Promise<{ ok: boolean }>
  replaceServer?: (oldName: string, input: unknown) => Promise<{ ok: boolean }>
  removeServer?: (name: string) => Promise<{ ok: boolean }>
  toggleWorkspace?: (workspaceId: string, serverName: string, enabled: boolean) => Promise<{ ok: boolean }>
  toggleWorkspaces?: (
    serverName: string,
    enabled: boolean,
    workspaceIds: readonly string[],
  ) => Promise<{ ok: boolean }>
  toggleWorkspaceServers?: (
    workspaceId: string,
    serverNames: readonly string[],
    enabled: boolean,
  ) => Promise<{ ok: boolean }>
  restoreScopeValues?: (
    entries: readonly { workspaceId: string; serverName: string; enabled: boolean }[],
  ) => Promise<{ ok: boolean }>
  setServerEnabled?: (serverName: string, enabled: boolean) => Promise<{ ok: boolean }>
  unsetCredential?: (ref: string) => Promise<{ ok: boolean }>
  currentSessionId?: () => string | undefined
  scanServerImports?: () => Promise<ScanResult>
  importServers?: (input: unknown) => Promise<ImportSaveOutcome>
  connectServer?: (name: string) => Promise<unknown>
  disconnectServer?: (name: string) => Promise<unknown>
  restartServer?: (name: string) => Promise<unknown>
  testServer?: (name: string, probe?: RuntimeProbeOptions) => Promise<RuntimeTestResult>
  authorizeServer?: (name: string) => Promise<RuntimeAuthorizeResult>
  cancelAuthorization?: (name: string, attemptId: string) => Promise<void>
  signOutServer?: (name: string) => Promise<void>
  loadTools?: (name: string) => Promise<ToolListView>
}

type DocStatus = 'loading' | 'ready' | 'unavailable'

export interface MountOptions {
  doc: McpScopeDoc
  wsItems?: readonly { workspaceId: string; title: string; path?: string }[]
  runtime?: RuntimeSnapshot
  locale?: 'en' | 'zh'
  writable?: boolean
  revision?: number
  credentials?: Record<string, CredentialInfo>
  /** Collected when a render asks for a key its dictionary does not carry. */
  missingKeys?: string[]
  actions?: Actions
  /**
   * A REAL runtime store to drive this mount: the hook reads its snapshot, the
   * action callbacks delegate to it and every publish re-renders. This is what
   * exercises the store-owned ActionSession pending state end to end (plain
   * harness actions keep the pre-store behaviour for the acceptance suites).
   */
  runtimeStore?: RuntimeStore
  /** Document status at mount (a live change goes through `setDocStatus`). */
  docStatus?: DocStatus
  wsState?: 'idle' | 'loading' | 'error'
  wsPhase?: 'pending' | 'ready'
}

export interface Harness {
  host: HTMLDivElement
  live: {
    doc: McpScopeDoc
    revision: number
    runtime?: RuntimeSnapshot
    docStatus: DocStatus
    writable: boolean
    credentials: Record<string, CredentialInfo>
    wsItems: readonly { workspaceId: string; title: string; path?: string }[]
    wsState: 'idle' | 'loading' | 'error'
    wsPhase: 'pending' | 'ready'
  }
  calls: RecordedCalls
  missing: string[]
  /** Flip the document status (a real store publishes loading -> ready). */
  setDocStatus(status: DocStatus): void
  rerender(): void
  /** Commit a new document (the write succeeded) and re-render. */
  commitDoc(next: McpScopeDoc): void
  unmount(): void
  text(): string
}

function workspaceStateOf(live: {
  wsItems: readonly { workspaceId: string; title: string; path?: string }[]
  wsState: 'idle' | 'loading' | 'error'
  wsPhase: 'pending' | 'ready'
}) {
  return {
    items: live.wsItems,
    archivedSessionIds: [],
    state: live.wsState,
    phase: live.wsPhase,
    error: null,
    baselinesReady: true,
    recentWorkspaceId: undefined,
  }
}

const mounted: Harness[] = []

/** Unmount everything a spec mounted (call from afterEach). */
export function cleanupSections(): void {
  for (const harness of mounted.splice(0)) harness.unmount()
}

export function mountSection(options: MountOptions): Harness {
  const store = options.runtimeStore
  const live = {
    doc: options.doc,
    revision: options.revision ?? 3,
    runtime: store === undefined ? options.runtime : store.getSnapshot(),
    wsItems: options.wsItems ?? [],
    docStatus: options.docStatus ?? ('ready' as DocStatus),
    writable: options.writable ?? true,
    credentials: options.credentials ?? {},
    wsState: options.wsState ?? ('idle' as const),
    wsPhase: options.wsPhase ?? ('ready' as const),
  }
  const missing = options.missingKeys ?? []
  const dict = dictOf(options.locale)
  const t = makeT(dict, missing)
  const calls: RecordedCalls = {
    refresh: [],
    connect: [],
    disconnect: [],
    restart: [],
    test: [],
    testProbe: [],
    tools: [],
    authorize: [],
    cancel: [],
    signOut: [],
    writes: [],
    writeArgs: [],
    scans: 0,
  }
  const actions = options.actions ?? {}

  // Stable identities: a re-render must not look like a new store to the
  // section effects, or the "no extra request on re-render" assertion would be
  // testing the harness instead of the component.
  const refreshRuntime = async (refreshOptions?: { silent?: boolean; server?: string }): Promise<void> => {
    calls.refresh.push({ silent: refreshOptions?.silent, server: refreshOptions?.server })
    if (store !== undefined) {
      await store.refresh(refreshOptions)
      return
    }
    if (actions.refreshRuntime !== undefined) await actions.refreshRuntime(refreshOptions)
  }
  const addServer = async (input: unknown): Promise<{ ok: boolean }> => {
    calls.writes.push('addServer')
    calls.writeArgs.push({ action: 'addServer', args: [input] })
    return actions.addServer !== undefined ? actions.addServer(input) : { ok: true }
  }
  const replaceServer = async (oldName: string, input: unknown): Promise<{ ok: boolean }> => {
    calls.writes.push('replaceServer')
    calls.writeArgs.push({ action: 'replaceServer', args: [oldName, input] })
    return actions.replaceServer !== undefined ? actions.replaceServer(oldName, input) : { ok: true }
  }
  const removeServer = async (name: string): Promise<{ ok: boolean }> => {
    calls.writes.push('removeServer')
    calls.writeArgs.push({ action: 'removeServer', args: [name] })
    return actions.removeServer !== undefined ? actions.removeServer(name) : { ok: true }
  }
  const toggleWorkspace = async (
    workspaceId: string,
    serverName: string,
    enabled: boolean,
  ): Promise<{ ok: boolean }> => {
    calls.writes.push('toggleWorkspace')
    calls.writeArgs.push({ action: 'toggleWorkspace', args: [workspaceId, serverName, enabled] })
    return actions.toggleWorkspace !== undefined
      ? actions.toggleWorkspace(workspaceId, serverName, enabled)
      : { ok: true }
  }
  const toggleWorkspaces = async (
    serverName: string,
    enabled: boolean,
    workspaceIds: readonly string[],
  ): Promise<{ ok: boolean }> => {
    calls.writes.push('toggleWorkspaces')
    calls.writeArgs.push({ action: 'toggleWorkspaces', args: [serverName, enabled, [...workspaceIds]] })
    return actions.toggleWorkspaces !== undefined
      ? actions.toggleWorkspaces(serverName, enabled, workspaceIds)
      : { ok: true }
  }
  const toggleWorkspaceServers = async (
    workspaceId: string,
    serverNames: readonly string[],
    enabled: boolean,
  ): Promise<{ ok: boolean }> => {
    calls.writes.push('toggleWorkspaceServers')
    calls.writeArgs.push({
      action: 'toggleWorkspaceServers',
      args: [workspaceId, [...serverNames], enabled],
    })
    return actions.toggleWorkspaceServers !== undefined
      ? actions.toggleWorkspaceServers(workspaceId, serverNames, enabled)
      : { ok: true }
  }
  const restoreScopeValues = async (
    entries: readonly { workspaceId: string; serverName: string; enabled: boolean }[],
  ): Promise<{ ok: boolean }> => {
    calls.writes.push('restoreScopeValues')
    calls.writeArgs.push({ action: 'restoreScopeValues', args: [entries.map((entry) => ({ ...entry }))] })
    return actions.restoreScopeValues !== undefined
      ? actions.restoreScopeValues(entries)
      : { ok: true }
  }
  const setServerEnabled = async (serverName: string, enabled: boolean): Promise<{ ok: boolean }> => {
    calls.writes.push('setServerEnabled')
    calls.writeArgs.push({ action: 'setServerEnabled', args: [serverName, enabled] })
    return actions.setServerEnabled !== undefined
      ? actions.setServerEnabled(serverName, enabled)
      : { ok: true }
  }
  const unsetCredential = async (ref: string): Promise<{ ok: boolean }> => {
    calls.writes.push('unsetCredential')
    calls.writeArgs.push({ action: 'unsetCredential', args: [ref] })
    return actions.unsetCredential !== undefined ? actions.unsetCredential(ref) : { ok: true }
  }
  const scanServerImports = async (): Promise<ScanResult> => {
    calls.scans += 1
    if (actions.scanServerImports !== undefined) return actions.scanServerImports()
    return {
      ok: true,
      value: {
        v: 1,
        workspaceIds: [],
        sources: [
          { kind: 'codex', path: '', state: 'read', servers: [] },
          { kind: 'claude-code', path: '', state: 'read', servers: [] },
        ],
      },
    }
  }
  const importServers = async (input: unknown): Promise<ImportSaveOutcome> => {
    calls.writes.push('importServers')
    calls.writeArgs.push({ action: 'importServers', args: [input] })
    if (actions.importServers !== undefined) return actions.importServers(input)
    const typed = input as { servers?: readonly { id: string; name: string }[]; workspaceIds?: readonly string[] }
    const servers = typed.servers ?? []
    return {
      ok: true,
      results: servers.map((server) => ({ id: server.id, name: server.name, status: 'imported' as const })),
      enabledWorkspaces: new Set(typed.workspaceIds ?? []).size,
    }
  }
  const connectServer = async (name: string): Promise<unknown> => {
    calls.connect.push(name)
    if (store !== undefined) return store.act(name, 'connect')
    return actions.connectServer !== undefined ? actions.connectServer(name) : {}
  }
  const disconnectServer = async (name: string): Promise<unknown> => {
    calls.disconnect.push(name)
    if (store !== undefined) return store.act(name, 'disconnect')
    return actions.disconnectServer !== undefined ? actions.disconnectServer(name) : {}
  }
  const restartServer = async (name: string): Promise<unknown> => {
    calls.restart.push(name)
    if (store !== undefined) return store.act(name, 'restart')
    return actions.restartServer !== undefined ? actions.restartServer(name) : {}
  }
  const testServer = async (name: string, probe?: RuntimeProbeOptions): Promise<RuntimeTestResult> => {
    calls.test.push(name)
    calls.testProbe.push(probe)
    if (store !== undefined) return store.test(name, probe)
    return actions.testServer !== undefined ? actions.testServer(name, probe) : { ok: true, toolCount: 0 }
  }
  const authorizeServer = async (name: string): Promise<RuntimeAuthorizeResult> => {
    calls.authorize.push(name)
    if (store !== undefined) return store.authorize(name)
    return actions.authorizeServer !== undefined ? actions.authorizeServer(name) : { name, phase: 'unknown' }
  }
  const cancelAuthorization = async (name: string, attemptId: string): Promise<void> => {
    calls.cancel.push({ server: name, attemptId })
    if (store !== undefined) {
      await store.cancelAuthorization(name, attemptId)
      return
    }
    if (actions.cancelAuthorization !== undefined) await actions.cancelAuthorization(name, attemptId)
  }
  const signOutServer = async (name: string): Promise<void> => {
    calls.signOut.push(name)
    if (store !== undefined) {
      await store.signOut(name)
      return
    }
    if (actions.signOutServer !== undefined) await actions.signOutServer(name)
  }
  const loadTools = async (name: string): Promise<ToolListView> => {
    calls.tools.push(name)
    if (store !== undefined) return store.tools(name)
    return actions.loadTools !== undefined
      ? actions.loadTools(name)
      : { mode: 'definitions', tools: [], truncated: false, total: 0 }
  }

  const docHook = ((selector: (snapshot: unknown) => unknown) =>
    selector({
      status: live.docStatus,
      doc: live.doc,
      revision: live.revision,
      writable: live.writable,
      credentials: live.credentials,
      credentialsAt: 0,
    })) as unknown as McpScopeSectionProps['useDoc']
  const workspacesHook = ((selector: (snapshot: unknown) => unknown) =>
    selector(workspaceStateOf(live))) as unknown as McpScopeSectionProps['useWorkspaces']
  const runtimeHook = ((selector: (snapshot: unknown) => unknown) =>
    selector(store === undefined ? (live.runtime ?? EMPTY_RUNTIME) : store.getSnapshot())) as unknown as McpScopeSectionProps['useRuntime']

  const propsOf = (): McpScopeSectionProps => ({
    close: () => {},
    t: t as unknown as McpScopeSectionProps['t'],
    useDoc: docHook,
    useWorkspaces: workspacesHook,
    addServer: addServer as unknown as McpScopeSectionProps['addServer'],
    replaceServer: replaceServer as unknown as McpScopeSectionProps['replaceServer'],
    removeServer: removeServer as unknown as McpScopeSectionProps['removeServer'],
    toggleWorkspace: toggleWorkspace as unknown as McpScopeSectionProps['toggleWorkspace'],
    toggleWorkspaces: toggleWorkspaces as unknown as McpScopeSectionProps['toggleWorkspaces'],
    toggleWorkspaceServers: toggleWorkspaceServers as unknown as McpScopeSectionProps['toggleWorkspaceServers'],
    restoreScopeValues: restoreScopeValues as unknown as McpScopeSectionProps['restoreScopeValues'],
    setServerEnabled: setServerEnabled as unknown as McpScopeSectionProps['setServerEnabled'],
    unsetCredential: unsetCredential as unknown as McpScopeSectionProps['unsetCredential'],
    currentSessionId: actions.currentSessionId,
    scanServerImports,
    importServers: importServers as unknown as McpScopeSectionProps['importServers'],
    useRuntime: runtimeHook,
    refreshRuntime,
    connectServer,
    disconnectServer,
    restartServer,
    testServer,
    authorizeServer,
    cancelAuthorization,
    signOutServer,
    loadTools,
  })

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root: Root = createRoot(host)
  const unsubscribe = store?.subscribe(() => {
    live.runtime = store.getSnapshot()
    root.render(<McpScopeSection {...propsOf()} />)
  })
  // Subscribe before mount effects publish. A timer can fire before React
  // commits the first list on a busy worker. Keep later updates asynchronous.
  flushSync(() => root.render(<McpScopeSection {...propsOf()} />))

  let unmounted = false
  const harness: Harness = {
    host,
    live,
    calls,
    missing,
    setDocStatus: (status: DocStatus) => {
      live.docStatus = status
      root.render(<McpScopeSection {...propsOf()} />)
    },
    rerender: () => root.render(<McpScopeSection {...propsOf()} />),
    commitDoc: (next: McpScopeDoc) => {
      live.doc = next
      live.revision += 1
      root.render(<McpScopeSection {...propsOf()} />)
    },
    unmount: () => {
      if (unmounted) return
      unmounted = true
      unsubscribe?.()
      root.unmount()
      host.remove()
    },
    text: () => host.textContent ?? '',
  }
  mounted.push(harness)
  return harness
}

/** All buttons under one root, in document order. */
export function buttonsOf(root: ParentNode): HTMLButtonElement[] {
  return Array.from(root.querySelectorAll<HTMLButtonElement>('button'))
}
