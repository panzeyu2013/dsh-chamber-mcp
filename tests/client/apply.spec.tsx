// @vitest-environment jsdom
/**
 * Runtime coverage of the browser entry (src/client/index.ts).
 *
 * The owner suites exercise the section, the controller, the runtime store and
 * the transcript row in isolation; this file pins the composition: the inject
 * list, locale registration, the settings.section options/inject face, the
 * keyed tool-row registration at shadowing rank 1, the tool-view registry and
 * session-window observer lifecycle, and the typed observable source.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Context } from '@deepseek-ai/cordis'
import { apply, inject, type McpScopeFace } from '../../src/client/index.ts'
import { McpScopeSection, type McpScopeSectionProps } from '../../src/client/section.tsx'
import { RUNTIME_ACTION_PATH, RUNTIME_STATUS_PATH, RUNTIME_TOOLS_PATH } from '../../src/client/runtime.ts'
import { McpSectionGlyph } from '../../src/client/tool-card/icon.tsx'
import { en } from '../../src/client/locales.ts'
import type { McpScopeDoc, ServerDef } from '../../src/shared/model.ts'
import {
  DEFAULT_TOOL_VIEW_LIMIT,
  createToolCardRegistry,
  startToolCardObserver,
  type SessionListLike,
  type SessionsLike,
  type SnapshotSource,
} from '../../src/client/tool-card/register.ts'

const noop = (): void => {}

function source<T>(get: () => T) {
  return { getSnapshot: get, subscribe: () => noop }
}

function sessionWithTools(names: string[]) {
  const tools = names.map(name => ({ name }))
  const entries = [{ type: 'event', event: { type: 'request/header', data: { header: { tools } } } }]
  return {
    list: source(() => ({
      ids: ['s1'],
      byId: { s1: { retainedBy: { mainView: 1 } } },
      phase: 'ready',
      projectionsBySession: {},
    })),
    binding: (id: string) => (id === 's1' ? { eventSource: source(() => ({ entries })) } : undefined),
    retainInfo: () => source(() => ({ retainedBy: { mainView: 1 } })),
  }
}

function makeCtx(options: { doc: McpScopeDoc; sessions?: unknown; failRegistrations?: readonly string[] }) {
  const specs: { spec: Record<string, unknown>; component: unknown }[] = []
  const effects: (() => void)[] = []
  const warns: string[] = []
  /** Forwarded host events the entry subscribed to, and their listeners. */
  const remoteEvents = new Map<string, ((...args: unknown[]) => void)[]>()
  let dictionaries: { en: Record<string, string>; zh: Record<string, string> } | undefined
  const scope = {
    getSnapshot: () => ({ status: 'ready', value: options.doc, revision: 1, writable: true }),
    subscribe: () => noop,
    mutate: vi.fn(async () => undefined),
  }
  const ctx = {
    effect(fn: () => void | (() => void)) {
      const off = fn()
      if (typeof off === 'function') effects.push(off)
      return noop
    },
    on: () => noop,
    locale: {
      register: (_ns: string, dicts: { en: Record<string, string>; zh: Record<string, string> }) => {
        dictionaries = dicts
        return noop
      },
      bind: () => (key: keyof typeof en) => en[key] ?? String(key),
      subscribe: () => noop,
    },
    configForms: { get: (id: string) => (id === 'mcp-scope' ? scope : undefined) },
    remote: {
      $on: (event: string, listener: (...args: unknown[]) => void) => {
        const listeners = remoteEvents.get(event) ?? []
        listeners.push(listener)
        remoteEvents.set(event, listeners)
        return noop
      },
      credentials: {
        describe: async () => ({ ok: true, value: {} }),
        set: async () => ({ ok: true, value: undefined }),
        unset: async () => ({ ok: true, value: undefined }),
      },
    },
    slots: {
      inject(_key: string, callback: () => unknown) {
        const result = callback()
        return typeof result === 'function' ? result : noop
      },
      register(spec: Record<string, unknown>, component: unknown) {
        // Seat-failure seam: the containment tests make one registration throw,
        // exactly as an occupied same-priority slot does in the real slot core.
        if (options.failRegistrations?.includes(String(spec['name']))) {
          throw new Error(`slot "${String(spec['name'])}" already has a registration`)
        }
        specs.push({ spec, component })
        return noop
      },
    },
    ...(options.sessions === undefined ? {} : { sessions: options.sessions }),
    logger: { warn: (message: string) => warns.push(message) },
  }
  return {
    ctx: ctx as unknown as Context,
    specs,
    effects,
    warns,
    remoteEvents,
    credentials: ctx.remote.credentials,
    mutate: scope.mutate,
    dictionaries: () => dictionaries,
  }
}

const doc = (): McpScopeDoc => ({
  servers: [{ serverName: 'fixture', transport: 'stdio', command: 'node' }],
  overrides: {},
})

const flush = async (): Promise<void> => {
  for (let index = 0; index < 5; index += 1) await Promise.resolve()
}

const mounted: { effects: (() => void)[] }[] = []
afterEach(() => {
  for (const entry of mounted.splice(0)) {
    for (const dispose of entry.effects.reverse()) dispose()
  }
  document.body.replaceChildren()
})

describe('browser entry composition', () => {
  it('forwards section actions, probe options and OAuth attempt IDs to the right runtime routes', async () => {
    const harness = makeCtx({ doc: doc() })
    const requests: Array<{ action: string; actionId: string; server: string }> = []
    const reads: string[] = []
    const reply = (value: unknown) => Response.json({ ok: true, value })
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (input === RUNTIME_ACTION_PATH && init?.method === 'POST') {
        const body = JSON.parse(String(init.body))
        requests.push(body)
        return reply(body.action === 'test' ? { ok: true, toolCount: 2 } : { name: body.server, phase: 'connected' })
      }
      reads.push(input)
      if (input.startsWith(RUNTIME_TOOLS_PATH)) return reply({ mode: 'catalog', tools: [], truncated: false, total: 2 })
      return reply({ v: 1, at: 5, servers: [] })
    })
    try {
      mounted.push({ effects: harness.effects })
      apply(harness.ctx)
      await flush()
      const section = harness.specs.find(entry => entry.spec['name'] === 'settings.section')!
      const face = (section.spec['inject'] as () => McpScopeSectionProps)()
      await face.refreshRuntime()
      await face.connectServer('fixture')
      await face.disconnectServer('fixture')
      await face.restartServer('fixture')
      expect(await face.testServer('fixture', { fresh: true })).toEqual({ ok: true, toolCount: 2 })
      await face.authorizeServer('fixture')
      await face.cancelAuthorization('fixture', 'attempt-3')
      await face.signOutServer('fixture')
      expect(await face.loadTools('fixture')).toMatchObject({ mode: 'catalog', total: 2 })
      expect(reads).toContain(RUNTIME_STATUS_PATH)
      expect(requests.map(body => body.action)).toEqual([
        'connect', 'disconnect', 'restart', 'test', 'authorize', 'cancel-authorization', 'sign-out',
      ])
      expect(requests.every(body => body.server === 'fixture' && !!body.actionId)).toBe(true)
      expect(new Set(requests.map(body => body.actionId)).size).toBe(requests.length)
      expect(requests[3]).toMatchObject({ probe: { fresh: true } })
      expect(requests[5]).toMatchObject({ attemptId: 'attempt-3' })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('routes remote credential failures through the settings face without leaking diagnostics or committing', async () => {
    const harness = makeCtx({ doc: doc() })
    const describeRefs = vi.spyOn(harness.credentials, 'describe')
    const write = vi.spyOn(harness.credentials, 'set').mockResolvedValue({ ok: false, value: undefined })
    const refused = { ok: false, error: { message: 'upstream detail', code: 'refused' }, value: undefined }
    const unset = vi.spyOn(harness.credentials, 'unset').mockResolvedValueOnce(refused)
    mounted.push({ effects: harness.effects })
    apply(harness.ctx)
    await flush()
    const section = harness.specs.find(entry => entry.spec['name'] === 'settings.section')!
    const face = (section.spec['inject'] as () => McpScopeFace)()
    const rejected = { ok: false, reason: 'secret-write-failed', refs: ['TOKEN'] }
    expect(await face.addServer({
      server: { serverName: 'other', transport: 'stdio', command: 'node', env: { TOKEN: '${credential:TOKEN}' } },
      secrets: [{ ref: 'TOKEN', value: 'fixture-secret' }],
    })).toEqual(rejected)
    expect(describeRefs).toHaveBeenCalledWith(['TOKEN'])
    expect(write).toHaveBeenCalledExactlyOnceWith('TOKEN', 'fixture-secret')
    expect(harness.mutate).not.toHaveBeenCalled()
    expect(await face.unsetCredential('TOKEN')).toEqual(rejected)
    expect(await face.unsetCredential('TOKEN')).toEqual({ ok: true })
    expect(unset).toHaveBeenCalledTimes(2)
    expect(harness.warns.join(' ')).not.toMatch(/fixture-secret|upstream detail/)
  })

  it('declares the services it calls and registers the settings section with its face', async () => {
    const harness = makeCtx({ doc: doc() })
    mounted.push({ effects: harness.effects })
    apply(harness.ctx)
    await flush()

    expect(inject).toEqual([
      'slots',
      'locale',
      'remote',
      'remote.credentials',
      'configForms',
      'workspaces',
      'sessions',
    ])

    const section = harness.specs.find((entry) => entry.spec['name'] === 'settings.section')
    expect(section).toBeDefined()
    expect(section!.component).toBe(McpScopeSection)
    expect(section!.spec['id']).toBe('mcp-scope')
    expect(section!.spec['order']).toBe(25)
    expect(section!.spec['locale']).toBe('mcp-scope.settings')
    expect((section!.spec['label'] as () => string)()).toBe('MCP servers')

    const face = (section!.spec['inject'] as () => Record<string, unknown>)()
    const hooks = face['hooks'] as {
      doc: { getSnapshot(): { status: string; doc: McpScopeDoc } }
      runtime: { getSnapshot(): unknown }
    }
    expect(hooks.doc.getSnapshot().status).toBe('ready')
    expect(hooks.doc.getSnapshot().doc.servers[0]?.serverName).toBe('fixture')
    expect(typeof hooks.runtime.getSnapshot).toBe('function')
    for (const action of [
      'addServer',
      'replaceServer',
      'removeServer',
      'toggleWorkspace',
      'toggleWorkspaces',
      'toggleWorkspaceServers',
      'restoreScopeValues',
      'setServerEnabled',
      'unsetCredential',
      'importServers',
      'scanServerImports',
      'refreshRuntime',
      'connectServer',
      'disconnectServer',
      'restartServer',
      'testServer',
      'authorizeServer',
      'cancelAuthorization',
      'signOutServer',
      'loadTools',
    ]) {
      expect(typeof face[action], action).toBe('function')
    }

    expect(harness.dictionaries()?.en['nav']).toBe('MCP servers')
    expect(document.querySelector('style[data-plugin-css]')).not.toBeNull()
  })

  it('registers the settings sidebar icon through the official settings.section.icon seat', async () => {
    const harness = makeCtx({ doc: doc() })
    mounted.push({ effects: harness.effects })
    apply(harness.ctx)
    await flush()

    const icon = harness.specs.find((entry) => entry.spec['name'] === 'settings.section.icon')
    expect(icon, 'no settings.section.icon contribution registered').toBeDefined()
    // The seat keys by section id: an unmatched id silently keeps the shell's
    // gear, so the id is the load-bearing part of the registration.
    expect(icon!.spec['id']).toBe('mcp-scope')
    expect(icon!.spec['locale']).toBe('mcp-scope.settings')
    expect(icon!.component).toBe(McpSectionGlyph)

    // Owner props are {size, active}: the plug renders at the size the shell
    // asks for, strokes with currentColor and ignores `active`, so the row's
    // own colour token paints both states (no duplicate state styling here).
    const markup = renderToStaticMarkup(<McpSectionGlyph size={20} />)
    expect(markup).toContain('width="20"')
    expect(markup).toContain('height="20"')
    expect(markup).toContain('viewBox="0 0 24 24"')
    expect(markup).toContain('M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z')
    expect(markup).toContain('currentColor')
    expect(markup).toContain('aria-hidden="true"')
  })

  it('subscribes the OAuth grant signal and forwards it into the silent-refresh store API', async () => {
    // The host forwards `credentials/record-updated`; that is what flips the
    // authorization pill after a grant commit without a fast poll. The entry
    // must subscribe at apply time and the handler must never throw into the
    // event stream.
    const harness = makeCtx({ doc: doc() })
    mounted.push({ effects: harness.effects })
    apply(harness.ctx)
    await flush()

    expect(Array.from(harness.remoteEvents.keys())).toEqual(
      expect.arrayContaining([
        'settings/document-updated',
        'credentials/reference-updated',
        'credentials/record-updated',
      ]),
    )
    const listeners = harness.remoteEvents.get('credentials/record-updated') ?? []
    expect(listeners).toHaveLength(1)
    expect(() => listeners[0]!('mcp-client/mcp-scope-abcd1234')).not.toThrow()
    // A key outside this plugin's namespace is an inert no-op.
    expect(() => listeners[0]!('other-plugin/key')).not.toThrow()
    expect(() => listeners[0]!(42)).not.toThrow()
  })

  it('never registers into the single-occupant settings.notice slot', async () => {
    // The official account plugin owns settings.notice; a same-priority second
    // registration throws inside apply and takes the whole browser half down
    // (host slot fact F4) — this entry must never touch that seat.
    const harness = makeCtx({ doc: doc() })
    mounted.push({ effects: harness.effects })
    apply(harness.ctx)
    await flush()

    expect(harness.specs.some((entry) => entry.spec['name'] === 'settings.notice')).toBe(false)
  })

  it('contains a throwing section or icon registration instead of failing apply', async () => {
    const harness = makeCtx({
      doc: doc(),
      failRegistrations: ['settings.section', 'settings.section.icon'],
    })
    mounted.push({ effects: harness.effects })
    // ADR-10: a lost seat degrades (no section / no icon) and is reported once;
    // it must never throw out of the shell's mount path or become an uncaught
    // microtask error on a later declaration epoch.
    expect(() => apply(harness.ctx)).not.toThrow()
    await flush()

    expect(harness.specs.some((entry) => entry.spec['name'] === 'settings.section')).toBe(false)
    expect(harness.specs.some((entry) => entry.spec['name'] === 'settings.section.icon')).toBe(false)
    const contained = harness.warns.filter((message) => message.includes('could not register'))
    expect(contained).toHaveLength(2)
    expect(contained.some((message) => message.includes('the settings section'))).toBe(true)
    expect(contained.some((message) => message.includes('the settings sidebar icon'))).toBe(true)
    // The rest of the composition still mounted: the stylesheet is on the page.
    expect(document.querySelector('style[data-plugin-css]')).not.toBeNull()
  })

  it.each([true, false])('falls back to generic rows with one warning when the slot is occupied (%s) or capped', async occupied => {
    const sessions = sessionWithTools(Array.from({ length: occupied ? 3 : 258 }, (_, i) => 'mcp__fixture__tool' + i))
    const harness = makeCtx({ doc: doc(), sessions, failRegistrations: occupied ? ['tool.call.toolview'] : [] })
    mounted.push({ effects: harness.effects })
    apply(harness.ctx)
    await flush()
    const rows = harness.specs.filter(entry => entry.spec['name'] === 'tool.call.toolview')
    expect(rows).toHaveLength(occupied ? 0 : 256)
    expect(harness.warns.filter(message => message.includes('generic'))).toHaveLength(1)
    expect(harness.specs.some(entry => entry.spec['name'] === 'settings.section')).toBe(true)
  })

  it('registers one keyed tool.call.toolview per discovered MCP name at rank 1', async () => {
    const sessions = sessionWithTools(['mcp__fixture__greet', 'bash'])
    const harness = makeCtx({ doc: doc(), sessions })
    mounted.push({ effects: harness.effects })
    apply(harness.ctx)
    await flush()

    const row = harness.specs.find(
      (entry) => entry.spec['name'] === 'tool.call.toolview' && entry.spec['key'] === 'mcp__fixture__greet',
    )
    expect(row, 'the discovered MCP name registered no keyed view').toBeDefined()
    expect(row!.spec['locale']).toBe('mcp-scope.settings')
    expect(row!.spec['priority']).toBe(1)
    expect(typeof row!.component).toBe('function')
    expect(harness.specs.some((entry) => entry.spec['key'] === 'bash')).toBe(false)
  })
})

const SERVERS: ServerDef[] = [
  { serverName: 'github', transport: 'streamable-http', url: 'https://mcp.example.com/x' },
  { serverName: 'fixture', transport: 'stdio', command: 'node' },
]

/** Minimal observable source with a test-only publish. */
function observableSource<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    publish(next: T) {
      value = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

/** Registrar stub recording registrations and disposals in order. */
function registrar() {
  const order: string[] = []
  const live = new Set<string>()
  return {
    order,
    live,
    host: {
      register(identity: { publicName: string }) {
        order.push(`+${identity.publicName}`)
        live.add(identity.publicName)
        return () => {
          order.push(`-${identity.publicName}`)
          live.delete(identity.publicName)
        }
      },
    },
  }
}

const headerEntry = (names: readonly string[]) => ({
  type: 'event',
  event: { type: 'request/header', data: { header: { tools: names.map((name) => ({ name })) } } },
})

describe('tool view registry', () => {
  it('registers discovered MCP names once and ignores everything else', () => {
    const sink = registrar()
    const registry = createToolCardRegistry({ host: sink.host, servers: () => SERVERS })
    registry.sync(['mcp__github__search', 'bash', 'mcp__fixture__greet'])
    registry.sync(['mcp__github__search', 'bash', 'mcp__fixture__greet'])
    expect(sink.order).toEqual(['+mcp__github__search', '+mcp__fixture__greet'])
    expect(registry.size()).toBe(2)
  })

  it('disposes a name that left the window and re-registers a reshaped identity', () => {
    const sink = registrar()
    let servers: ServerDef[] = SERVERS
    const registry = createToolCardRegistry({ host: sink.host, servers: () => servers })
    registry.sync(['mcp__github__search'])
    // The document switches the server's transport: the captured identity is
    // stale, so the view is replaced.
    servers = [{ serverName: 'github', transport: 'stdio', command: 'node' }]
    registry.sync(['mcp__github__search'])
    expect(sink.order).toEqual(['+mcp__github__search', '-mcp__github__search', '+mcp__github__search'])
    // The tool disappears entirely (server removed, session revisited).
    registry.sync([])
    expect(sink.live.size).toBe(0)
    expect(registry.size()).toBe(0)
  })

  it('re-runs the last reconciliation on demand (settings commit reshaping)', () => {
    const sink = registrar()
    let servers: ServerDef[] = SERVERS
    const registry = createToolCardRegistry({ host: sink.host, servers: () => servers })
    registry.sync(['mcp__github__search'])
    servers = [{ serverName: 'github', transport: 'stdio', command: 'node' }]
    registry.resync()
    expect(sink.order).toEqual(['+mcp__github__search', '-mcp__github__search', '+mcp__github__search'])
  })

  it('leaves a refused registration unrecorded and retries it on the next pass', () => {
    const okay = registrar()
    let failFirst = true
    const host = {
      register(identity: { publicName: string }) {
        // First attempt for each name is refused (the lane's slot-registration
        // failure path), later passes succeed — the name must not be recorded
        // as applied in between.
        if (failFirst) return undefined
        return okay.host.register(identity)
      },
    }
    const registry = createToolCardRegistry({ host, servers: () => SERVERS })
    registry.sync(['mcp__github__search'])
    expect(registry.size()).toBe(0)
    failFirst = false
    registry.resync()
    expect(okay.order).toEqual(['+mcp__github__search'])
    expect(registry.size()).toBe(1)
  })

  it('caps the registered set and reports the first refused name per call', () => {
    const sink = registrar()
    const onRefuse = vi.fn()
    const registry = createToolCardRegistry({ host: sink.host, servers: () => SERVERS, limit: 1, onRefuse })
    registry.sync(['mcp__github__a', 'mcp__github__b', 'mcp__github__c'])
    expect(registry.size()).toBe(1)
    expect(sink.live.has('mcp__github__a')).toBe(true)
    expect(onRefuse.mock.calls.map(([name]) => name)).toEqual(['mcp__github__b', 'mcp__github__c'])
    expect(DEFAULT_TOOL_VIEW_LIMIT).toBe(256)
  })

  it('reports a failed reconciliation instead of throwing into the publisher', () => {
    // sync() runs from a session-window subscription and from the settings
    // store: a throw would surface as a broken transcript or a broken settings
    // panel, so the lane reports through onError and keeps the shipped rows.
    const onError = vi.fn()
    const registry = createToolCardRegistry({
      host: { register: () => () => {} },
      servers: () => {
        throw new Error('document unavailable')
      },
      onError,
    })
    expect(() => registry.sync(['mcp__github__search'])).not.toThrow()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(registry.size()).toBe(0)
    expect(() => registry.resync()).not.toThrow()
    expect(onError).toHaveBeenCalledTimes(2)
  })

  it('disposes everything on teardown and ignores later syncs', () => {
    const sink = registrar()
    const registry = createToolCardRegistry({ host: sink.host, servers: () => SERVERS })
    registry.sync(['mcp__github__search', 'mcp__fixture__greet'])
    registry.dispose()
    expect(sink.live.size).toBe(0)
    registry.sync(['mcp__github__other'])
    expect(sink.live.size).toBe(0)
    registry.dispose() // idempotent
  })
})

describe('session window observer', () => {
  it('ignores repeated list notices and follows a replaced event source for the same stage', () => {
    const sink = registrar()
    const registry = createToolCardRegistry({ host: sink.host, servers: () => SERVERS })
    const first = observableSource({ entries: [headerEntry(['mcp__github__search'])] })
    const second = observableSource({ entries: [headerEntry(['mcp__fixture__greet'])] })
    const readFirst = vi.fn(first.getSnapshot)
    const list = observableSource<SessionListLike>({ byId: { s1: { retainedBy: { mainView: 1 } } } })
    const retain = observableSource({ retained: true })
    let eventSource = { ...first, getSnapshot: readFirst }
    const sessions: SessionsLike = { list, binding: () => ({ eventSource }), retainInfo: () => retain }
    const stop = startToolCardObserver({ sessions, registry })
    list.publish({ byId: { s1: { retainedBy: { mainView: 1 } } } })
    retain.publish({ retained: true })
    expect(readFirst).toHaveBeenCalledTimes(1)
    expect(first.listenerCount()).toBe(1)

    eventSource = { ...second, getSnapshot: vi.fn(second.getSnapshot) }
    list.publish({ byId: { s1: { retainedBy: { mainView: 1 } } } })
    expect(sink.order).toEqual(['+mcp__github__search', '+mcp__fixture__greet'])
    expect(first.listenerCount()).toBe(0)
    expect(second.listenerCount()).toBe(1)
    expect(retain.listenerCount()).toBe(1)
    stop()
    expect(second.listenerCount()).toBe(0)
    expect(retain.listenerCount()).toBe(0)
  })

  it('feeds the registry from the staged session and follows the stage', () => {
    const sink = registrar()
    const registry = createToolCardRegistry({ host: sink.host, servers: () => SERVERS })
    const first = observableSource({ entries: [headerEntry(['mcp__github__search'])] })
    const second = observableSource({ entries: [headerEntry(['mcp__fixture__greet'])] })
    const list = observableSource<{ current?: unknown }>({ current: 's1' })
    const sessions: SessionsLike = {
      list,
      binding: (id) => (id === 's1' ? { eventSource: first } : id === 's2' ? { eventSource: second } : undefined),
    }
    const stop = startToolCardObserver({ sessions, registry })
    expect(sink.order).toEqual(['+mcp__github__search'])

    // Switching the stage keeps the earlier registrations (a revisited session
    // must not lose its rows) and adds the new session's tools.
    list.publish({ current: 's2' })
    expect(sink.order).toEqual(['+mcp__github__search', '+mcp__fixture__greet'])
    expect(first.listenerCount()).toBe(0)

    // A later header in the same session adds the tools it offered.
    second.publish({ entries: [headerEntry(['mcp__fixture__greet', 'mcp__fixture__echo'])] })
    expect(sink.live.has('mcp__fixture__echo')).toBe(true)

    // An unknown/absent stage keeps the registered set (rows in history stay
    // custom) and detaches the previous window.
    list.publish({ current: 'missing' })
    expect(second.listenerCount()).toBe(0)
    expect(registry.size()).toBe(3)

    stop()
    expect(list.listenerCount()).toBe(0)
  })

  it('finds the staged session through the 0.1.7 catalog rows (no list.current)', () => {
    const sink = registrar()
    const registry = createToolCardRegistry({ host: sink.host, servers: () => SERVERS })
    const first = observableSource({ entries: [headerEntry(['mcp__github__search'])] })
    const second = observableSource({ entries: [headerEntry(['mcp__fixture__greet'])] })
    const firstRetain = observableSource<{ retainedBy: Record<string, number> }>({ retainedBy: { mainView: 1 } })
    // The pinned generation's list snapshot: a catalog plus per-row retain
    // counts and NO list-level `current`. Reading only `current` here discovers
    // nothing, which is exactly how every MCP row silently fell back to the
    // shipped generic row.
    const list = observableSource<SessionListLike>({
      ids: ['s1', 's2'],
      byId: {
        s1: { retainedBy: { mainView: 1 } },
        s2: { retainedBy: {} },
      },
    })
    const sessions: SessionsLike = {
      list,
      binding: (id) => (id === 's1' ? { eventSource: first } : id === 's2' ? { eventSource: second } : undefined),
      retainInfo: (id) => (id === 's1' ? firstRetain : undefined),
    }
    const stop = startToolCardObserver({ sessions, registry })
    expect(sink.order).toEqual(['+mcp__github__search'])

    // The main view moves to s2: the catalog rows name the new stage, and the
    // stage switch detaches the old window.
    list.publish({
      ids: ['s1', 's2'],
      byId: { s1: { retainedBy: {} }, s2: { retainedBy: { mainView: 1 } } },
    })
    expect(sink.order).toEqual(['+mcp__github__search', '+mcp__fixture__greet'])
    expect(first.listenerCount()).toBe(0)

    // Losing the last main-view retain keeps the registered set (rows in
    // history stay custom) and detaches the window.
    firstRetain.publish({ retainedBy: {} })
    list.publish({ ids: ['s1', 's2'], byId: { s1: { retainedBy: {} }, s2: { retainedBy: {} } } })
    expect(second.listenerCount()).toBe(0)
    expect(registry.size()).toBe(2)

    stop()
    expect(list.listenerCount()).toBe(0)
  })

  it('is a no-op without the sessions service (feature degrades, nothing throws)', () => {
    const sink = registrar()
    const registry = createToolCardRegistry({ host: sink.host, servers: () => SERVERS })
    const stop = startToolCardObserver({ sessions: undefined, registry })
    expect(sink.order).toEqual([])
    stop()
  })

  it('tolerates a session whose binding or window is not there yet', () => {
    const sink = registrar()
    const registry = createToolCardRegistry({ host: sink.host, servers: () => SERVERS })
    const list = observableSource<{ current?: unknown }>({ current: undefined })
    const sessions: SessionsLike = { list, binding: () => undefined }
    const stop = startToolCardObserver({ sessions, registry })
    list.publish({ current: 's1' })
    expect(sink.order).toEqual([])
    stop()
  })

  it('degrades without throwing when the runtime has no binding accessor', () => {
    // The 0.1.5 line's session service keeps a staged-id scalar but exposes no
    // window accessor. Calling into it would throw inside the framework's list
    // publish (this lane's subscriptions run there), so the lane must probe the
    // seam, stay off, and say so once.
    const sink = registrar()
    const registry = createToolCardRegistry({ host: sink.host, servers: () => SERVERS })
    const list = observableSource<{ current?: unknown }>({ current: 's1' })
    const unsupported = vi.fn()
    const sessions = { list } as unknown as SessionsLike
    const stop = startToolCardObserver({ sessions, registry, onUnsupported: unsupported })
    expect(() => list.publish({ current: 's2' })).not.toThrow()
    expect(unsupported).toHaveBeenCalledTimes(1)
    expect(String(unsupported.mock.calls[0]?.[0])).toContain('binding')
    expect(sink.order).toEqual([])
    expect(list.listenerCount()).toBe(0)
    stop()
  })

  it('tolerates a service that throws from binding or the window accessor', () => {
    const sink = registrar()
    const registry = createToolCardRegistry({ host: sink.host, servers: () => SERVERS })
    const list = observableSource<{ current?: unknown }>({ current: 's1' })
    const sessions: SessionsLike = {
      list,
      binding: () => {
        throw new Error('unsupported generation')
      },
    }
    const stop = startToolCardObserver({ sessions, registry })
    expect(() => list.publish({ current: 's1' })).not.toThrow()
    expect(sink.order).toEqual([])
    stop()
    expect(list.listenerCount()).toBe(0)
  })

  it('reports a service whose list is not observable instead of calling into it', () => {
    const sink = registrar()
    const registry = createToolCardRegistry({ host: sink.host, servers: () => SERVERS })
    const unsupported = vi.fn()
    const sessions = { list: { getSnapshot: () => ({ current: 's1' }) } } as unknown as SessionsLike
    const stop = startToolCardObserver({ sessions, registry, onUnsupported: unsupported })
    expect(unsupported).toHaveBeenCalledTimes(1)
    expect(String(unsupported.mock.calls[0]?.[0])).toContain('observable list')
    expect(sink.order).toEqual([])
    stop()
  })
})

describe('observable source typing', () => {
  it('exposes the snapshot/subscribe pair the observer consumes', () => {
    const list: SnapshotSource<{ current?: unknown }> = observableSource({ current: 's1' })
    expect(list.getSnapshot().current).toBe('s1')
  })
})
