/**
 * Runtime-store and client-runtime tests (src/client/runtime.ts): shell
 * discovery, envelope folding, degradation, stale-while-revalidate,
 * full/per-server in-flight dedupe, merge isolation, deployment base path,
 * action/journal calls, official-plane ledger/long-poll, budgets, additive
 * field validation, call-failure classification and scanImports. Fetch is
 * injected, so the store itself needs no browser.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  RUNTIME_ACTION_PATH,
  RUNTIME_IMPORTS_PATH,
  RUNTIME_STATUS_PATH,
  RUNTIME_TOOLS_PATH,
  RuntimeCallError,
  createRuntimeStore,
  discoverShellBasePath,
  readBasePath,
  readShellBasePath,
} from '../../src/client/runtime.js'
import { json, liveView } from '../support/runtime-fixtures.ts'
import { nextTask, waitFor } from '../support/wait.ts'

/**
 * jsdom-less suites have no `location`; the chamber recovery reads its origin
 * (a cross-origin document is never queried). Undone by the global cleanup below.
 */
const withLocation = (origin: string, pathname = '/'): void => {
  Object.defineProperty(globalThis, 'location', {
    value: { origin, pathname, href: origin + pathname },
    configurable: true,
  })
}

// Every test that installs a global must clean it up here; a leaked location
// makes discovery tests order-dependent (they pass only after a previous test
// happened to set one).
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  delete (globalThis as Record<string, unknown>).location
  delete (globalThis as Record<string, unknown>).__DSH_BASE_PATH__
  delete (globalThis as Record<string, unknown>).document
})

/** One status-wire row (wire v2: phase + configured + toolCount). */
const view = (name: string, phase = 'connected') => liveView(name, { phase })

describe('shell discovery cancellation', () => {
  it.each(['before', 'during', 'deadline'])('stops an unresponsive discovery request (%s)', async mode => {
    withLocation('https://local.test')
    const caller = new AbortController()
    const request = vi.fn((_url: string, _init: RequestInit) => new Promise<Response>(() => {}))
    vi.stubGlobal('fetch', request)
    vi.useFakeTimers()
    try {
      const timers = vi.getTimerCount()
      if (mode === 'before') caller.abort()
      const result = discoverShellBasePath(undefined, { signal: caller.signal, budgetMs: 100 })
      if (mode === 'during') caller.abort()
      if (mode === 'deadline') await vi.advanceTimersByTimeAsync(100)
      await expect(result).resolves.toBeUndefined()
      if (mode === 'before') {
        expect(request).not.toHaveBeenCalled()
      } else {
        const [url, init] = request.mock.calls[0]!
        expect(url).toBe('https://local.test/api/connections')
        expect(init.credentials).toBe('same-origin')
        expect(init.signal?.aborted).toBe(true)
      }
      expect(vi.getTimerCount()).toBe(timers)
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })
})

describe('runtime store refresh', () => {
  it('publishes the host view keyed by server name', async () => {
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        return json({ ok: true, value: { v: 1, at: 5, servers: [view('a'), view('b', 'failed')] } })
      },
    })
    const seen: unknown[] = []
    store.subscribe(() => seen.push(store.getSnapshot()))
    await store.refresh()
    expect(calls).toEqual([RUNTIME_STATUS_PATH])
    const snapshot = store.getSnapshot()
    expect(snapshot.phase).toBe('ready')
    expect(snapshot.at).toBe(5)
    expect(snapshot.servers.a?.phase).toBe('connected')
    expect(snapshot.servers.b?.phase).toBe('failed')
    expect(seen.length).toBeGreaterThan(0)
  })

  it('degrades to unavailable, then recovers on the next refresh of the same store', async () => {
    let calls = 0
    const store = createRuntimeStore({
      fetchLike: async () => {
        calls += 1
        if (calls === 1) throw new TypeError('fetch failed')
        return json({ ok: true, value: { v: 1, at: 1, servers: [] } })
      },
    })
    await store.refresh()
    expect(store.getSnapshot().phase).toBe('unavailable')
    expect(store.getSnapshot().error).toContain('fetch failed')
    await store.refresh()
    expect(store.getSnapshot().phase).toBe('ready')
    expect(store.getSnapshot().error).toBeUndefined()
  })

  it('reads the shell prefix through a TOTAL accessor (real cordis fiber: absent service must not throw)', async () => {
    // Regression: on a REAL plugin fiber cordis answers a PROPERTY read of a
    // service no fiber provided with `cannot get property "chamberBasePath"
    // without inject`, so a plain `dsh web` document — which has no such service
    // — used to abort the first refresh before a single request. A detached
    // `new Context()` does NOT throw on that read, so this test uses a plugin
    // fiber; otherwise a bare-property-read regression would pass it.
    const root = new Context()
    let fiberCtx: Context | undefined
    await root.plugin((c: Context) => {
      fiberCtx = c
    })
    const ctx = fiberCtx as Context
    expect(ctx).toBeDefined()
    // Precondition: this is the composition where the dangerous read throws.
    expect(() => (ctx as unknown as { chamberBasePath?: unknown }).chamberBasePath).toThrow()
    expect(readShellBasePath(ctx)).toBeUndefined()
    const dispose = (ctx as unknown as { provide(name: string, value: unknown): () => void }).provide(
      'chamberBasePath',
      '/api/i/local',
    )
    expect(readShellBasePath(ctx)).toBe('/api/i/local')
    dispose()
    expect(readShellBasePath(ctx)).toBeUndefined()
    // Non-context inputs are inert, and an accessor that throws is contained.
    expect(readShellBasePath(undefined)).toBeUndefined()
    expect(readShellBasePath({ get: () => { throw new Error('boom') } })).toBeUndefined()
  })

  it('stays on the root candidate in a plain dsh web deployment (no shell service)', async () => {
    const ctx = new Context()
    const calls: string[] = []
    const store = createRuntimeStore({
      shellBasePath: () => readShellBasePath(ctx),
      fetchLike: async (input) => {
        calls.push(String(input))
        return json({ ok: true, value: { v: 1, at: 3, servers: [] } })
      },
    })
    await store.refresh()
    expect(calls).toEqual([RUNTIME_STATUS_PATH])
    expect(store.getSnapshot().phase).toBe('ready')
  })

  it('never lets a recovered base outrank the live shell answer', async () => {
    const calls: string[] = []
    let live: string | undefined
    const store = createRuntimeStore({
      shellBasePath: () => live,
      fetchLike: async (input) => {
        const url = String(input)
        calls.push(url)
        if (url.endsWith('/api/connections')) return json({ connection: { id: 'A', status: 'ready' } })
        if (url.startsWith('/api/i/A/')) return json({ ok: true, value: { v: 1, at: 1, servers: [view('from-a')] } })
        if (url.startsWith('/api/i/B/')) return json({ ok: true, value: { v: 1, at: 2, servers: [view('from-b')] } })
        return json({ error: 'not_found' }, 404)
      },
    })
    withLocation('http://localhost:3000')
    await store.refresh()
    expect(store.getSnapshot().servers['from-a']).toBeDefined()
    // The shell now reports a DIFFERENT instance: the recovered prefix must be
    // dropped, or the page would keep showing (and acting on) the old instance.
    live = '/api/i/B'
    await store.refresh()
    expect(store.getSnapshot().servers['from-b']).toBeDefined()
    expect(store.getSnapshot().servers['from-a']).toBeUndefined()
    expect(calls[calls.length - 1]).toBe('/api/i/B' + RUNTIME_STATUS_PATH)
    // The recovered prefix was dropped when the live answer disagreed, and it
    // must NOT come back once the live answer disappears: that would resurrect
    // the old instance on a page that was told otherwise.
    live = undefined
    const beforeLast = calls.length
    await store.refresh()
    expect(calls.slice(beforeLast).some((url) => url.startsWith('/api/i/A/'))).toBe(false)
  })

  it('prefers a freshly sniffed document base over a recovered prefix', async () => {
    withLocation('http://localhost:3000')
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        const url = String(input)
        calls.push(url)
        if (url.endsWith('/api/connections')) return json({ connection: { id: 'A', status: 'ready' } })
        if (url.startsWith('/api/i/A/')) return json({ ok: true, value: { v: 1, at: 1, servers: [view('from-a')] } })
        if (url.startsWith('/api/i/S/')) return json({ ok: true, value: { v: 1, at: 2, servers: [view('from-s')] } })
        return json({ error: 'not_found' }, 404)
      },
    })
    await store.refresh()
    expect(store.getSnapshot().servers['from-a']).toBeDefined()
    // The document now names another instance: the fresh signal outranks the
    // recovered prefix (declared order: live → sniffed → recovered → …).
    ;(globalThis as Record<string, unknown>).__DSH_BASE_PATH__ = '/api/i/S'
    try {
      await store.refresh()
      expect(store.getSnapshot().servers['from-s']).toBeDefined()
      expect(calls[calls.length - 1]).toBe('/api/i/S' + RUNTIME_STATUS_PATH)
    } finally {
      delete (globalThis as Record<string, unknown>).__DSH_BASE_PATH__
    }
  })

  it('never merges a per-server answer that crossed a connection reset', async () => {
    let live: string | undefined = '/api/i/A'
    let releaseStale: (() => void) | undefined
    const stale = new Promise<void>((resolve) => {
      releaseStale = resolve
    })
    const store = createRuntimeStore({
      shellBasePath: () => live,
      fetchLike: async (input) => {
        const url = String(input)
        if (url.includes('?server=')) {
          await stale
          return json({ ok: true, value: { v: 1, at: 9, servers: [view('a-stale')] } })
        }
        if (url.startsWith('/api/i/A/')) return json({ ok: true, value: { v: 1, at: 1, servers: [view('a')] } })
        if (url.startsWith('/api/i/B/')) return json({ ok: true, value: { v: 1, at: 2, servers: [view('b')] } })
        return json({ error: 'not_found' }, 404)
      },
    })
    await store.refresh()
    expect(store.getSnapshot().servers['a']).toBeDefined()
    const perServer = store.refresh({ server: 'a-stale' })
    // Attach the handler before the reset: a rejection observed only after later
    // awaits would trip the runner's unhandled-rejection detector.
    const perServerSettled = perServer.catch((error: unknown) => error)
    store.resetBases()
    live = '/api/i/B'
    await store.refresh()
    expect(store.getSnapshot().servers['b']).toBeDefined()
    releaseStale?.()
    // reset force-settles the previous generation's caller as unknown: it must
    // not stay pending forever even if the transport ignores its abort signal.
    expect(await perServerSettled).toMatchObject({ code: 'timeout' })
    // The answer describes the instance that was on screen BEFORE the reset.
    expect(store.getSnapshot().servers['a-stale']).toBeUndefined()
    expect(store.getSnapshot().servers['b']).toBeDefined()
  })

  it('does not let the previous generation undo a reset', async () => {
    let releaseStale: (() => void) | undefined
    const stale = new Promise<void>((resolve) => {
      releaseStale = resolve
    })
    let calls = 0
    const store = createRuntimeStore({
      shellBasePath: () => '/api/i/A',
      fetchLike: async (input) => {
        const url = String(input)
        if (url.startsWith('/api/i/A/')) {
          calls += 1
          if (calls === 1) {
            await stale
            return json({ error: 'not_found' }, 404)
          }
          return json({ ok: true, value: { v: 1, at: 5, servers: [view('a')] } })
        }
        return json({ error: 'not_found' }, 404)
      },
    })
    const pending = store.refresh()
    store.resetBases()
    releaseStale?.()
    await pending
    // Neither the stale failure may paint the new generation…
    expect(store.getSnapshot().phase).not.toBe('unavailable')
    expect(store.getSnapshot().phase).not.toBe('error')
    // …nor may its route-missing verdict mark the LIVE base dead.
    await store.refresh()
    expect(store.getSnapshot().servers['a']).toBeDefined()
  })

  it('does not adopt a discovery that crossed a connection reset', async () => {
    withLocation('http://localhost:3000')
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        const url = String(input)
        calls.push(url)
        if (url.endsWith('/api/connections')) return json({ connection: { id: 'A', status: 'ready' } })
        if (url.startsWith('/api/i/A/')) return json({ ok: true, value: { v: 1, at: 1, servers: [view('from-a')] } })
        return json({ error: 'not_found' }, 404)
      },
    })
    await store.refresh()
    expect(store.getSnapshot().servers['from-a']).toBeDefined()
    // A reset must invalidate the remembered probe answer with it: after it, the
    // store has to ask the shell again instead of reusing the old instance.
    const probesBefore = calls.filter((url) => url.endsWith('/api/connections')).length
    store.resetBases()
    await store.refresh()
    expect(calls.filter((url) => url.endsWith('/api/connections')).length).toBeGreaterThan(probesBefore)
  })

  it('clears the dead-base memory on reset so the old prefix is tried again', async () => {
    ;(globalThis as Record<string, unknown>).__DSH_BASE_PATH__ = '/api/i/dead'
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        const url = String(input)
        calls.push(url)
        return url.startsWith('/api/i/dead')
          ? json({ error: 'not_found' }, 404)
          : json({ ok: true, value: { v: 1, at: 7, servers: [view('a')] } })
      },
    })
    await store.refresh()
    // The prefixed base was answered by something that is not this plugin;
    // the fallback root worked, and the dead prefix is remembered.
    expect(calls).toEqual(['/api/i/dead' + RUNTIME_STATUS_PATH, RUNTIME_STATUS_PATH])
    calls.length = 0
    // An explicit (non-silent) refresh re-arms the dead-base cache, so the stale
    // notice's Retry issues a real request instead of zero.
    await store.refresh()
    expect(calls).toEqual(['/api/i/dead' + RUNTIME_STATUS_PATH, RUNTIME_STATUS_PATH])

    store.resetBases()
    calls.length = 0
    await store.refresh()
    expect(calls).toEqual(['/api/i/dead' + RUNTIME_STATUS_PATH, RUNTIME_STATUS_PATH])
    expect(store.getSnapshot().phase).toBe('ready')
  })

  it('preserves an unknown/future host action code in the projection', async () => {
    const store = createRuntimeStore({
      fetchLike: async () =>
        json({
          ok: true,
          value: {
            v: 1,
            at: 1,
            servers: [
              {
                ...view('srv', 'failed'),
                lastAction: { id: 'act-1', action: 'restart', state: 'failed', code: 'future-code' },
              },
            ],
          },
        }),
    })
    await store.refresh()
    // Additive evolution: the browser keeps an unknown code as an open string
    // (all copy paths degrade it) instead of asserting the closed wire union.
    expect(store.getSnapshot().servers.srv?.lastAction?.code).toBe('future-code')
    store.dispose()
  })

  it('skips a dead base on a silent per-server pass and re-probes on an explicit one', async () => {
    let statusGets = 0
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        if (String(input).startsWith(RUNTIME_STATUS_PATH)) statusGets += 1
        return new Response('not mounted', { status: 404, headers: { 'content-type': 'text/html' } })
      },
    })
    await store.refresh({ silent: true })
    expect(statusGets).toBe(1)
    // Background polling stays cheap: the remembered-dead base suppresses the
    // status request (the failure is local, with no network request at all).
    await store.refresh({ silent: true, server: 'srv' }).catch(() => {})
    expect(statusGets).toBe(1)
    // A user-initiated refresh re-arms the dead-base cache: a real request.
    await store.refresh({ silent: false, server: 'srv' }).catch(() => {})
    expect(statusGets).toBe(2)
    store.dispose()
  })

  it('re-arms the dead-base cache for the user-visible tools retry (read-only GET)', async () => {
    let toolGets = 0
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        if (String(input).startsWith(RUNTIME_TOOLS_PATH)) toolGets += 1
        return new Response('not mounted', { status: 404, headers: { 'content-type': 'text/html' } })
      },
    })
    await store.refresh({ silent: true })
    // The only deployment base is remembered dead by the quiet pass...
    await store.tools('srv').catch(() => {})
    // ...yet the tools disclosure's Retry must issue a real GET: a GET has no
    // side effect, so re-arming once is safe (a silent refresh stays cheap).
    expect(toolGets).toBe(1)
    store.dispose()
  })

  it('accepts a long prefixed instance id (the shell mints up to 72 characters)', async () => {
    // The shell validates the TOKEN after the prefix, so `dsh-` + 64 characters
    // is legal: a total-length cap would refuse a real instance and leave its
    // panel permanently unavailable.
    const long = 'dsh-' + 'a'.repeat(61)
    const calls: string[] = []
    const store = createRuntimeStore({
      shellBasePath: () => '/api/i/' + long,
      fetchLike: async (input) => {
        calls.push(String(input))
        return json({ ok: true, value: { v: 1, at: 7, servers: [view('long-id')] } })
      },
    })
    await store.refresh()
    expect(store.getSnapshot().servers['long-id']).toBeDefined()
    expect(calls[0]).toBe('/api/i/' + long + RUNTIME_STATUS_PATH)
  })

  it('stays TOTAL for a context whose every property access throws', async () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('hostile context')
        },
      },
    )
    expect(readShellBasePath(hostile)).toBeUndefined()
  })

  it('joins one discovery probe for concurrent per-server refreshes', async () => {
    withLocation('http://localhost:3000')
    let releaseProbe: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      releaseProbe = resolve
    })
    let probes = 0
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        const url = String(input)
        if (url.endsWith('/api/connections')) {
          probes += 1
          await gate
          return json({ connection: { id: 'Z', status: 'ready' } })
        }
        if (url.startsWith('/api/i/Z/')) {
          return json({ ok: true, value: { v: 1, at: 1, servers: [view('alpha'), view('beta')] } })
        }
        return json({ error: 'not_found' }, 404)
      },
    })
    // Different per-server passes are not deduped by serverInFlight; both need
    // discovery, and the second must join the first probe rather than start one.
    const first = store.refresh({ server: 'alpha' })
    const second = store.refresh({ server: 'beta' })
    await waitFor(() => probes === 1, 'shared probe started')
    expect(probes).toBe(1)
    releaseProbe?.()
    await Promise.all([first, second])
    expect(probes).toBe(1)
    expect(store.getSnapshot().servers['alpha']).toBeDefined()
    expect(store.getSnapshot().servers['beta']).toBeDefined()
  })

  it('refuses ids the shell could never mint', async () => {
    for (const id of ['a'.repeat(65), 'dsh-' + 'a'.repeat(65), 'a.b', 'a~b', 'a%b', 'a\\b', 'a/b', 'a b']) {
      const calls: string[] = []
      const store = createRuntimeStore({
        shellBasePath: () => '/api/i/' + id,
        fetchLike: async (input) => {
          const url = String(input)
          calls.push(url)
          // Only the instance base would answer: a refused id must never reach it.
          if (url.startsWith('/api/i/')) return json({ ok: true, value: { v: 1, at: 1, servers: [view('never')] } })
          return json({ error: 'not_found' }, 404)
        },
      })
      await store.refresh()
      expect(store.getSnapshot().servers['never']).toBeUndefined()
      expect(calls.some((url) => url.includes(encodeURIComponent(id)) || url.includes(id))).toBe(false)
    }
  })

  it('starts a new per-server pass after a reset instead of joining the old one', async () => {
    let releaseFirst: (() => void) | undefined
    let serverCalls = 0
    const store = createRuntimeStore({
      shellBasePath: () => '/api/i/A',
      fetchLike: async (input) => {
        const url = String(input)
        if (!url.includes('?server=')) {
          return json({ ok: true, value: { v: 1, at: 1, servers: [] } })
        }
        serverCalls += 1
        if (serverCalls === 1) {
          return new Promise<Response>((resolve) => {
            releaseFirst = () => resolve(json({ ok: true, value: { v: 1, at: 1, servers: [view('srv')] } }))
          })
        }
        return json({ ok: true, value: { v: 1, at: 2, servers: [view('srv')] } })
      },
    })
    await store.refresh()
    const first = store.refresh({ server: 'srv' })
    await waitFor(() => serverCalls === 1, 'first per-server pass')
    expect(serverCalls).toBe(1)
    // resetBases must clear serverInFlight: otherwise the new caller joins the
    // pass that the reset already invalidated.
    const firstSettled = first.catch((error: unknown) => error)
    store.resetBases()
    const second = store.refresh({ server: 'srv' })
    await waitFor(() => serverCalls === 2, 'new per-server pass after reset')
    expect(serverCalls).toBe(2)
    releaseFirst?.()
    expect(await firstSettled).toMatchObject({ code: 'timeout' })
    await second
    expect(store.getSnapshot().servers['srv']).toBeDefined()
  })

  it('refuses a dotted instance id and keeps the token contract', async () => {
    for (const id of ['..', '.']) {
      const calls: string[] = []
      const store = createRuntimeStore({
        shellBasePath: () => '/api/i/' + id,
        fetchLike: async (input) => {
          calls.push(String(input))
          return json({ error: 'not_found' }, 404)
        },
      })
      await store.refresh()
      // Whatever the shell says, a dotted id must never become the base we act on.
      expect(store.getSnapshot().phase).toBe('unavailable')
      expect(calls.some((url) => url.includes('/api/i/..'))).toBe(false)
    }
  })

  it('prefers the base the embedding shell supplies over anything sniffed', async () => {
    const calls: string[] = []
    const store = createRuntimeStore({
      shellBasePath: () => '/api/i/local',
      fetchLike: async (input) => {
        calls.push(String(input))
        return json({ ok: true, value: { v: 1, at: 7, servers: [] } })
      },
    })
    await store.refresh()
    expect(calls).toEqual(['/api/i/local' + RUNTIME_STATUS_PATH])
    expect(store.getSnapshot().phase).toBe('ready')
  })

  it('recovers the chamber instance prefix when the document reveals nothing', async () => {
    // The chamber topology: the root candidate is answered by the shell's static
    // layer, no base global is injected and every asset URL is root-relative — so
    // nothing in the document names the instance, and only the shell's own
    // connections projection can.
    withLocation('http://localhost:3000')
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        const url = String(input)
        calls.push(url)
        if (url.endsWith('/api/connections')) return json({ connection: { id: 'local', status: 'ready' } })
        if (url.startsWith('/api/i/local/')) return json({ ok: true, value: { v: 1, at: 9, servers: [view('a')] } })
        return json({ error: 'not_found' }, 404)
      },
    })
    await store.refresh()
    expect(store.getSnapshot().phase).toBe('ready')
    expect(store.getSnapshot().at).toBe(9)
    expect(store.getSnapshot().servers.a?.phase).toBe('connected')
    // Root first (nothing else was known), then the recovered prefix — and the
    // recovery was asked for exactly once.
    expect(calls[0]).toBe(RUNTIME_STATUS_PATH)
    expect(calls.filter((url) => url.endsWith('/api/connections'))).toHaveLength(1)
    expect(calls[calls.length - 1]).toBe('/api/i/local' + RUNTIME_STATUS_PATH)
  })

  it('refuses a connection id that is not a plain token', async () => {
    withLocation('http://localhost:3000')
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        const url = String(input)
        calls.push(url)
        if (url.endsWith('/api/connections')) return json({ connection: { id: '../../evil' } })
        return json({ error: 'not_found' }, 404)
      },
    })
    await store.refresh()
    expect(store.getSnapshot().phase).toBe('unavailable')
    expect(calls.some((url) => url.includes('/api/i/'))).toBe(false)
  })

  it('never probes the shell when the routes answer at the document origin', async () => {
    // A plain dsh web document: the first candidate answers, so no discovery
    // request is ever made.
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        return json({ ok: true, value: { v: 1, at: 1, servers: [] } })
      },
    })
    await store.refresh()
    expect(calls).toEqual([RUNTIME_STATUS_PATH])
  })

  it('runs one trailing refresh when a poll was already in flight', async () => {
    let resolveFirst!: (response: Response) => void
    let calls = 0
    const store = createRuntimeStore({
      fetchLike: () => {
        calls += 1
        if (calls === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirst = resolve
          })
        }
        return Promise.resolve(json({ ok: true, value: { v: 1, at: 2, servers: [] } }))
      },
    })
    const first = store.refresh()
    void store.refresh({ silent: true }) // absorbed, but queues a trailing pass
    resolveFirst(json({ ok: true, value: { v: 1, at: 1, servers: [] } }))
    await first
    await waitFor(() => calls === 2 && store.getSnapshot().at === 2, 'trailing refresh settled')
    expect(calls).toBe(2)
    expect(store.getSnapshot().at).toBe(2)
  })

  it('aborts a pending long-poll when an immediate pass arrives', async () => {
    let waitSignal: AbortSignal | undefined
    let waitRejected = false
    let immediate = 0
    const store = createRuntimeStore({
      fetchLike: (input, init) => {
        if (String(input).includes('?wait=')) {
          waitSignal = init?.signal ?? undefined
          return new Promise<Response>((_resolve, reject) => {
            waitSignal?.addEventListener(
              'abort',
              () => {
                waitRejected = true
                reject(new DOMException('aborted', 'AbortError'))
              },
              { once: true },
            )
          })
        }
        immediate += 1
        return Promise.resolve(json({ ok: true, value: { v: 1, at: 2, servers: [] } }))
      },
    })
    const waiting = store.refresh({ silent: true, wait: 25 })
    await waitFor(() => waitSignal !== undefined, 'long-poll request dispatched')
    expect(waitSignal).toBeDefined()
    await store.refresh({ silent: true })
    await waiting
    await waitFor(
      () => waitRejected && immediate >= 1 && store.getSnapshot().at === 2,
      'long-poll aborted and immediate refresh settled',
    )
    expect(waitRejected).toBe(true)
    expect(immediate).toBeGreaterThanOrEqual(1)
    expect(store.getSnapshot().at).toBe(2)
  })

  it('folds business failures into the error phase and dedupes in-flight runs', async () => {
    let resolveFetch!: (response: Response) => void
    let fetches = 0
    const store = createRuntimeStore({
      fetchLike: () => {
        fetches += 1
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve
        })
      },
    })
    const first = store.refresh()
    const second = store.refresh()
    expect(fetches).toBe(1)
    resolveFetch(json({ ok: false, error: { code: 'boom', message: 'nope' } }))
    await Promise.all([first, second])
    expect(store.getSnapshot().phase).toBe('error')
    expect(store.getSnapshot().error).toBe('nope')
  })

  it('keeps the stale server views when a full refresh fails', async () => {
    let mode: 'ok' | 'business' | 'transport' = 'ok'
    const store = createRuntimeStore({
      fetchLike: async () => {
        if (mode === 'transport') throw new TypeError('fetch failed')
        if (mode === 'business') return json({ ok: false, error: { code: 'boom', message: 'nope' } })
        return json({ ok: true, value: { v: 1, at: 9, servers: [view('a'), view('b', 'failed')] } })
      },
    })
    await store.refresh()
    mode = 'business'
    await store.refresh()
    expect(store.getSnapshot().phase).toBe('error')
    expect(store.getSnapshot().error).toBe('nope')
    expect(store.getSnapshot().servers.a?.name).toBe('a')
    expect(store.getSnapshot().servers.b?.phase).toBe('failed')
    expect(store.getSnapshot().at).toBe(9)
    // A transport failure degrades to unavailable, still on the stale views.
    mode = 'transport'
    await store.refresh()
    expect(store.getSnapshot().phase).toBe('unavailable')
    expect(store.getSnapshot().error).toContain('fetch failed')
    expect(store.getSnapshot().servers.b?.phase).toBe('failed')
    expect(store.getSnapshot().at).toBe(9)
  })
})

describe('runtime store per-server refresh', () => {
  it('merges one server view and leaves the others untouched', async () => {
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        if (String(input) === RUNTIME_STATUS_PATH) {
          return json({ ok: true, value: { v: 1, at: 10, servers: [view('a'), view('b', 'failed')] } })
        }
        return json({ ok: true, value: { v: 1, at: 11, servers: [view('a', 'connecting')] } })
      },
    })
    await store.refresh()
    const before = store.getSnapshot()
    let notified = 0
    store.subscribe(() => {
      notified += 1
    })
    calls.length = 0
    await store.refresh({ server: 'a' })
    // Exactly ONE request, against the per-server URL.
    expect(calls).toEqual([RUNTIME_STATUS_PATH + '?server=a'])
    // The merge notifies (the refresh lane's session also publishes its own
    // sent/settled transitions, so the count is not pinned to one).
    expect(notified).toBeGreaterThanOrEqual(1)
    const after = store.getSnapshot()
    expect(after.phase).toBe('ready')
    expect(after.at).toBe(11)
    expect(after.servers.a?.phase).toBe('connecting')
    // The other server's entry survives, identity included.
    expect(after.servers.b).toBe(before.servers.b)
  })

  it('URL-encodes the requested server name', async () => {
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        return json({ ok: true, value: { v: 1, at: 1, servers: [view('a b/c')] } })
      },
    })
    await store.refresh({ server: 'a b/c' })
    expect(calls).toEqual([RUNTIME_STATUS_PATH + '?server=a%20b%2Fc'])
  })

  it('rejects on failure (including silent) and leaves the snapshot untouched', async () => {
    let mode: 'ok' | 'business' | 'transport' = 'ok'
    const store = createRuntimeStore({
      fetchLike: async () => {
        if (mode === 'transport') throw new TypeError('fetch failed')
        if (mode === 'business') {
          return json({ ok: false, error: { code: 'not-connected', message: 'no such server' } }, 409)
        }
        return json({ ok: true, value: { v: 1, at: 3, servers: [view('a'), view('b')] } })
      },
    })
    await store.refresh()
    const before = store.getSnapshot()
    let notified = 0
    store.subscribe(() => {
      notified += 1
    })
    mode = 'business'
    let business: unknown
    try {
      await store.refresh({ server: 'a', silent: true })
    } catch (error) {
      business = error
    }
    expect(business).toBeInstanceOf(RuntimeCallError)
    expect((business as RuntimeCallError).code).toBe('not-connected')
    // The per-server failure is recorded in the store-owned refresh session;
    // silent suppresses the global error/phase update, not that session.
    expect(store.getSnapshot().actions?.a?.refresh?.state).toBe('failed')
    mode = 'transport'
    let transport: unknown
    try {
      await store.refresh({ server: 'a' })
    } catch (error) {
      transport = error
    }
    expect(transport).toBeInstanceOf(RuntimeCallError)
    expect((transport as RuntimeCallError).code).toBe('unavailable')
    // No phase flip and no cleared map: the card owns the error. The client
    // session lane publishes its own sent/failed transitions, so the snapshot
    // object is new while the server map/phase/at stay untouched.
    expect(notified).toBeGreaterThanOrEqual(1)
    expect(store.getSnapshot().servers).toBe(before.servers)
    expect(store.getSnapshot().phase).toBe(before.phase)
    expect(store.getSnapshot().at).toBe(before.at)
    expect(store.getSnapshot().error).toBe(before.error)
  })

  it('dedupes concurrent per-server refreshes for the same server', async () => {
    let resolveFetch!: (response: Response) => void
    let calls = 0
    const store = createRuntimeStore({
      fetchLike: () => {
        calls += 1
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve
        })
      },
    })
    const first = store.refresh({ server: 'a' })
    const second = store.refresh({ server: 'a' })
    expect(calls).toBe(1)
    resolveFetch(json({ ok: true, value: { v: 1, at: 4, servers: [view('a')] } }))
    await Promise.all([first, second])
    expect(store.getSnapshot().at).toBe(4)
  })

  it('is not absorbed into an in-flight full refresh', async () => {
    const calls: string[] = []
    let resolveFull!: (response: Response) => void
    let resolveOne!: (response: Response) => void
    const store = createRuntimeStore({
      fetchLike: (input) => {
        calls.push(String(input))
        return new Promise<Response>((resolve) => {
          if (String(input) === RUNTIME_STATUS_PATH) resolveFull = resolve
          else resolveOne = resolve
        })
      },
    })
    const full = store.refresh()
    const one = store.refresh({ server: 'a' })
    // Its own request, not a join on the pending full pass.
    expect(calls).toEqual([RUNTIME_STATUS_PATH, RUNTIME_STATUS_PATH + '?server=a'])
    resolveFull(json({ ok: true, value: { v: 1, at: 1, servers: [view('a'), view('b')] } }))
    await full
    expect(store.getSnapshot().at).toBe(1)
    resolveOne(json({ ok: true, value: { v: 1, at: 2, servers: [view('a', 'failed')] } }))
    await one
    // The per-server pass published its own merged view, not the full result.
    expect(store.getSnapshot().at).toBe(2)
    expect(store.getSnapshot().servers.a?.phase).toBe('failed')
    expect(store.getSnapshot().servers.b?.name).toBe('b')
  })
})

describe('runtime store actions', () => {
  it('posts connect/disconnect bodies and refreshes afterwards', async () => {
    const requests: { url: string; body: unknown; method: string | undefined }[] = []
    const store = createRuntimeStore({
      fetchLike: async (input, init) => {
        requests.push({
          url: String(input),
          method: init?.method,
          body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
        })
        if (String(input) === RUNTIME_STATUS_PATH) {
          return json({ ok: true, value: { v: 1, at: 2, servers: [] } })
        }
        return json({ ok: true, value: { name: 'x', phase: 'connecting' } })
      },
    })
    expect(await store.act('x', 'connect')).toEqual({ name: 'x', phase: 'connecting' })
    expect(requests[0]).toMatchObject({
      url: RUNTIME_ACTION_PATH,
      method: 'POST',
      body: { action: 'connect', server: 'x' },
    })
    expect((requests[0]?.body as { actionId?: unknown }).actionId).toMatch(/^[A-Za-z0-9-]{1,64}$/)
    // The follow-up refresh is fire-and-forget; wait a tick for it.
    await waitFor(
      () => requests.some((request) => request.url === RUNTIME_STATUS_PATH),
      'follow-up status refresh',
    )
    expect(requests.some((request) => request.url === RUNTIME_STATUS_PATH)).toBe(true)
  })

  it('returns probe results and throws typed call errors on refusals', async () => {
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        if (String(input).startsWith(RUNTIME_TOOLS_PATH)) {
          return json({ ok: true, value: { mode: 'definitions', tools: [], truncated: false, total: 0 } })
        }
        if (String(input) === RUNTIME_ACTION_PATH) {
          return json({ ok: false, error: { code: 'disabled', message: 'server is disabled' } })
        }
        return json({ ok: true, value: { v: 1, at: 1, servers: [] } })
      },
    })
    let thrown: unknown
    try {
      await store.test('x')
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(RuntimeCallError)
    expect((thrown as RuntimeCallError).code).toBe('disabled')
    expect(await store.tools('a/b')).toEqual({ mode: 'definitions', tools: [], truncated: false, total: 0 })
  })
})

describe('runtime store: deployment base path', () => {
  const setBase = (value: unknown): void => {
    ;(globalThis as Record<string, unknown>).__DSH_BASE_PATH__ = value
  }
  const setLocation = (pathname: string | undefined, origin = 'http://localhost'): void => {
    Object.defineProperty(globalThis, 'location', {
      value: pathname === undefined ? undefined : { pathname, origin, href: origin + pathname },
      configurable: true,
      writable: true,
    })
  }
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__DSH_BASE_PATH__
    delete (globalThis as Record<string, unknown>).location
  })

  /** What the chamber desktop shell's static layer answers for an unknown route. */
  const shell404 = (): Response =>
    new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'content-type': 'application/json' } })
  const statusOk = (): Response => json({ ok: true, value: { v: 1, at: 7, servers: [view('a')] } })

  it('leaves the plain dsh web topology untouched: root-relative, one request', async () => {
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        return statusOk()
      },
    })
    await store.refresh()
    expect(calls).toEqual([RUNTIME_STATUS_PATH])
    expect(store.getSnapshot().phase).toBe('ready')
  })

  it('prefixes every route when the shell publishes an instance base', async () => {
    setBase('/api/i/local')
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input, init) => {
        calls.push(String(input))
        if (String(input).startsWith('/api/i/local' + RUNTIME_TOOLS_PATH)) {
          return json({ ok: true, value: { mode: 'definitions', tools: [], truncated: false, total: 0 } })
        }
        if (init?.method === 'POST') return json({ ok: true, value: { name: 'x', phase: 'connecting' } })
        return statusOk()
      },
    })
    await store.refresh()
    await store.act('x', 'connect')
    await store.tools('a')
    expect(calls).toContain('/api/i/local' + RUNTIME_STATUS_PATH)
    expect(calls).toContain('/api/i/local' + RUNTIME_ACTION_PATH)
    expect(calls).toContain('/api/i/local' + RUNTIME_TOOLS_PATH + '?server=a')
    expect(calls.some((url) => url === RUNTIME_STATUS_PATH)).toBe(false)
  })

  it('normalizes a sloppy base and refuses unsafe or non-string values', () => {
    setBase('  /api/i/local/  ')
    expect(readBasePath()).toBe('/api/i/local')
    for (const unsafe of ['//evil.example/x', 'http://127.0.0.1:17510', 'api/i/local', '', '/', 42, null, undefined]) {
      setBase(unsafe)
      expect(readBasePath()).toBeUndefined()
    }
  })

  it('falls back to the root origin when the base is not mounted, then remembers it', async () => {
    setBase('/api/i/local')
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        return String(input).startsWith('/api/i/local') ? shell404() : statusOk()
      },
    })
    await store.refresh()
    expect(calls).toEqual(['/api/i/local' + RUNTIME_STATUS_PATH, RUNTIME_STATUS_PATH])
    expect(store.getSnapshot().phase).toBe('ready')
    calls.length = 0
    // An explicit refresh re-probes the unmounted prefix once, then falls back.
    await store.refresh()
    expect(calls).toEqual(['/api/i/local' + RUNTIME_STATUS_PATH, RUNTIME_STATUS_PATH])
  })

  it('answers from the prefixed base without a fallback request when it works', async () => {
    setBase('/api/i/remote-1')
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        return String(input).startsWith('/api/i/remote-1') ? statusOk() : shell404()
      },
    })
    await store.refresh()
    expect(calls).toEqual(['/api/i/remote-1' + RUNTIME_STATUS_PATH])
    expect(store.getSnapshot().phase).toBe('ready')
  })

it('takes the prefix from the serving location when no global is published', async () => {
    setLocation('/api/i/local/')
    expect(readBasePath()).toBe('/api/i/local')
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        return statusOk()
      },
    })
    await store.refresh()
    expect(calls).toEqual(['/api/i/local' + RUNTIME_STATUS_PATH])
    expect(store.getSnapshot().phase).toBe('ready')
  })

  it('reads the location prefix without a trailing slash and for other instance ids', () => {
    setLocation('/api/i/local')
    expect(readBasePath()).toBe('/api/i/local')
    setLocation('/api/i/remote-7/assets/index.html')
    expect(readBasePath()).toBe('/api/i/remote-7')
  })

  it('leaves a plain document and unrelated paths alone', () => {
    for (const pathname of ['/', '/index.html', '/api/settings/describe', '/api/i/', '/api/instances/local']) {
      setLocation(pathname)
      expect(readBasePath()).toBeUndefined()
    }
    setLocation(undefined)
    expect(readBasePath()).toBeUndefined()
  })

  /** Stub the resource timeline / DOM lookups this discovery walks. */
  const setSources = (resources: string[], attributes: string[] = []): (() => void) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'performance')
    Object.defineProperty(globalThis, 'performance', {
      value: { getEntriesByType: (type: string) => (type === 'resource' ? resources.map((name) => ({ name })) : []) },
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, 'document', {
      value: {
        querySelectorAll: () =>
          attributes.map((attribute) => ({
            getAttribute: (name: string) => (name === 'src' || name === 'href' ? attribute : null),
          })),
      },
      configurable: true,
      writable: true,
    })
    return () => {
      if (original !== undefined) Object.defineProperty(globalThis, 'performance', original)
      delete (globalThis as Record<string, unknown>).document
    }
  }

  it('discovers the instance prefix from already-loaded resources', () => {
    // The chamber shell serves the dsh UI into its own document at "/" and
    // fetches every module and API through the instance proxy, so the prefix is
    // observable only in the resource timeline (this plugin's own bundle is
    // fetched from /api/i/<id>/plugins/...).
    const restore = setSources(['/api/i/local/plugins/??@dsh-chamber/mcp/client.js&rev=abc-53'])
    try {
      expect(readBasePath()).toBe('/api/i/local')
    } finally {
      restore()
    }
  })

  it('reads the prefix from script/link tags when the timeline has none', () => {
    const restore = setSources([], ['/api/i/tagged-1/assets/index.js'])
    try {
      expect(readBasePath()).toBe('/api/i/tagged-1')
    } finally {
      restore()
    }
  })

  it('ignores a cross-origin resource that happens to carry the prefix shape', () => {
    setLocation('/', 'http://127.0.0.1:17500')
    const restore = setSources(['https://cdn.example.com/api/i/local/asset.js'])
    try {
      expect(readBasePath()).toBeUndefined()
    } finally {
      restore()
      delete (globalThis as Record<string, unknown>).location
    }
  })

  it('reads the prefix from fully qualified URLs and ignores prefixless ones', () => {
    setLocation('/', 'http://127.0.0.1:17500')
    let restore = setSources(['http://127.0.0.1:17500/api/i/remote-9/plugins/x.js?rev=1'])
    try {
      expect(readBasePath()).toBe('/api/i/remote-9')
    } finally {
      restore()
      delete (globalThis as Record<string, unknown>).location
    }
    restore = setSources(['/plugins/x/client.js', '/api/i/', '/api/instances/local'])
    try {
      expect(readBasePath()).toBeUndefined()
    } finally {
      restore()
    }
  })

  it('prefers a freshly detected base over the remembered one (instance switch)', async () => {
    setBase('/api/i/A')
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        const url = String(input)
        calls.push(url)
        if (url.startsWith('/api/i/A')) return json({ ok: true, value: { v: 1, at: 1, servers: [view('from-A')] } })
        if (url.startsWith('/api/i/B')) return json({ ok: true, value: { v: 1, at: 2, servers: [view('from-B')] } })
        return shell404()
      },
    })
    await store.refresh()
    expect(calls).toEqual(['/api/i/A' + RUNTIME_STATUS_PATH])
    // The page switches instance: the document now publishes B, and A still
    // answers — the remembered base must NOT win over the fresh signal.
    setBase('/api/i/B')
    calls.length = 0
    await store.refresh()
    expect(calls).toEqual(['/api/i/B' + RUNTIME_STATUS_PATH])
    expect(Object.keys(store.getSnapshot().servers)).toEqual(['from-B'])
  })

  it('takes the NEWEST matching prefix when the timeline carries several instances', () => {
    const restore = setSources([
      'http://localhost/api/i/OLD/plugins/a.js',
      'http://localhost/api/i/OLD/api/session/list',
      'http://localhost/api/i/NEW/plugins/b.js',
    ])
    try {
      expect(readBasePath()).toBe('/api/i/NEW')
    } finally {
      restore()
    }
  })

  it('keeps the stale signal truthful after a per-server success', async () => {
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        const url = String(input)
        if (url.includes('?server=a')) return json({ ok: true, value: { v: 1, at: 3, servers: [view('a')] } })
        throw new TypeError('fetch failed')
      },
    })
    await store.refresh()
    expect(store.getSnapshot().phase).toBe('unavailable')
    await store.refresh({ server: 'a' })
    // One server answering does not prove the rest are fresh: the banner must stay.
    expect(store.getSnapshot().phase).toBe('unavailable')
    expect(store.getSnapshot().error).toContain('fetch failed')
    expect(store.getSnapshot().servers.a?.phase).toBe('connected')
  })

  it('prefers an explicit global and ignores a malformed one', () => {
    setLocation('/api/i/local/')
    setBase('/api/i/global-1/')
    expect(readBasePath()).toBe('/api/i/global-1')
    setBase('//evil.example/x')
    expect(readBasePath()).toBe('/api/i/local')
  })

  it('never retries a business 404 that carries the wire envelope', async () => {
    setBase('/api/i/local')
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        return new Response(JSON.stringify({ ok: false, error: { code: 'not-found', message: 'no such server' } }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    await store.refresh()
    expect(calls).toEqual(['/api/i/local' + RUNTIME_STATUS_PATH])
    expect(store.getSnapshot().phase).toBe('error')
    expect(store.getSnapshot().error).toBe('no such server')
  })

  it('prefixes a per-server refresh and falls back from an unmounted base', async () => {
    setBase('/api/i/local')
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        return String(input).startsWith('/api/i/local') ? shell404() : statusOk()
      },
    })
    await store.refresh({ server: 'a' })
    expect(calls).toEqual([
      '/api/i/local' + RUNTIME_STATUS_PATH + '?server=a',
      RUNTIME_STATUS_PATH + '?server=a',
    ])
    expect(store.getSnapshot().phase).toBe('ready')
    expect(store.getSnapshot().servers.a?.name).toBe('a')
    // An explicit per-server refresh re-probes the unmounted prefix first.
    calls.length = 0
    await store.refresh({ server: 'a' })
    expect(calls).toEqual([
      '/api/i/local' + RUNTIME_STATUS_PATH + '?server=a',
      RUNTIME_STATUS_PATH + '?server=a',
    ])
  })
})

describe('runtime store: status wire', () => {
  it('publishes waiting-authorization with its reason and token-free attempt view', async () => {
    const store = createRuntimeStore({
      fetchLike: async () =>
        json({
          ok: true,
          value: {
            v: 1,
            at: 11,
            servers: [
              {
                name: 'oauth',
                phase: 'waiting-authorization',
                configured: true,
                attempts: 0,
                maxAttempts: 10,
                toolCount: 0,
                authReason: 'missing',
                authorization: {
                  id: 'attempt-1',
                  phase: 'waiting-browser',
                  authorizationUrl: 'https://as.example.test/authorize?state=x',
                },
              },
            ],
          },
        }),
    })
    await store.refresh()
    const entry = store.getSnapshot().servers.oauth
    expect(entry?.phase).toBe('waiting-authorization')
    expect(entry?.authReason).toBe('missing')
    expect(entry?.authorization).toEqual({
      id: 'attempt-1',
      phase: 'waiting-browser',
      authorizationUrl: 'https://as.example.test/authorize?state=x',
    })
    // The wire is token-free by construction: the attempt view never carries
    // anything but id/phase/url (a token field would be a host bug, and the
    // store must not invent one).
    expect(Object.keys(entry?.authorization ?? {}).sort()).toEqual(['authorizationUrl', 'id', 'phase'])
  })

  it('publishes waiting-credentials and the fixed failed codes without upstream text', async () => {
    const failed = (code: string) => ({ name: code, phase: 'failed', configured: true, attempts: 0, maxAttempts: 10, toolCount: 0, error: { code } })
    const store = createRuntimeStore({
      fetchLike: async () =>
        json({
          ok: true,
          value: {
            v: 1,
            at: 1,
            servers: [
              { name: 'creds', phase: 'waiting-credentials', configured: true, attempts: 0, maxAttempts: 10, toolCount: 0 },
              failed('load'),
              failed('cleanup'),
              failed('conflict'),
              failed('config'),
              failed('seam'),
            ],
          },
        }),
    })
    await store.refresh()
    const servers = store.getSnapshot().servers
    expect(servers.creds?.phase).toBe('waiting-credentials')
    for (const code of ['load', 'cleanup', 'conflict', 'config', 'seam']) {
      expect(servers[code]?.error?.code, code).toBe(code)
      // The wire error view is an identity only — no message field to localize.
      expect(Object.keys(servers[code]?.error ?? {})).toEqual(['code'])
    }
  })

  it('keeps a retained configured:false row and merges a per-server authorization update', async () => {
    const retained = { name: 'gone', phase: 'failed', configured: false, attempts: 0, maxAttempts: 10, toolCount: 0, error: { code: 'cleanup' } }
    const live = { name: 'oauth', phase: 'waiting-authorization', configured: true, attempts: 0, maxAttempts: 10, toolCount: 0, authReason: 'expired' }
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        const url = String(input)
        calls.push(url)
        if (url === RUNTIME_STATUS_PATH) {
          return json({ ok: true, value: { v: 1, at: 1, servers: [live, retained] } })
        }
        return json({
          ok: true,
          value: {
            v: 1,
            at: 2,
            servers: [
              {
                ...live,
                authorization: { id: 'attempt-2', phase: 'waiting-browser', authorizationUrl: 'https://as.example.test/b' },
              },
            ],
          },
        })
      },
    })
    await store.refresh()
    expect(store.getSnapshot().servers.gone?.configured).toBe(false)
    calls.length = 0
    await store.refresh({ server: 'oauth' })
    expect(calls).toEqual([RUNTIME_STATUS_PATH + '?server=oauth'])
    expect(store.getSnapshot().servers.oauth?.authorization?.authorizationUrl).toBe('https://as.example.test/b')
    // The retained row is never dropped by a per-server merge.
    expect(store.getSnapshot().servers.gone?.configured).toBe(false)
  })
})

describe('runtime store: actions', () => {
  const requests: { url: string; method: string | undefined; body: unknown }[] = []
  const actionStore = (actionValue: unknown, statusRefreshes: () => number) => {
    requests.length = 0
    return createRuntimeStore({
      fetchLike: async (input, init) => {
        requests.push({
          url: String(input),
          method: init?.method,
          body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
        })
        if (String(input) === RUNTIME_STATUS_PATH) {
          return json({ ok: true, value: { v: 1, at: statusRefreshes(), servers: [] } })
        }
        return json({ ok: true, value: actionValue })
      },
    })
  }

  it('posts connect and restart bodies and refreshes in finally', async () => {
    let refreshes = 0
    const store = actionStore({ name: 'x', phase: 'connecting' }, () => {
      refreshes += 1
      return refreshes
    })
    expect(await store.act('x', 'connect')).toEqual({ name: 'x', phase: 'connecting' })
    expect(requests[0]).toMatchObject({
      url: RUNTIME_ACTION_PATH,
      method: 'POST',
      body: { action: 'connect', server: 'x' },
    })
    expect((requests[0]?.body as { actionId?: unknown }).actionId).toMatch(/^[A-Za-z0-9-]{1,64}$/)
    await waitFor(
      () => requests.some((request) => request.url === RUNTIME_STATUS_PATH),
      'follow-up status refresh',
    )
    expect(requests.some((request) => request.url === RUNTIME_STATUS_PATH)).toBe(true)
    expect(await store.act('x', 'restart')).toEqual({ name: 'x', phase: 'connecting' })
    expect(
      requests.some((request) =>
        request.url === RUNTIME_ACTION_PATH
        && request.method === 'POST'
        && (request.body as { action?: string; server?: string } | undefined)?.action === 'restart'
        && (request.body as { server?: string } | undefined)?.server === 'x',
      ),
      'the restart POST',
    ).toBe(true)
  })

  it('refreshes even when the action refuses (a refusal can still move host state)', async () => {
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        if (String(input) === RUNTIME_STATUS_PATH) {
          return json({ ok: true, value: { v: 1, at: 3, servers: [] } })
        }
        return json({ ok: false, error: { code: 'cleanup', message: 'cleanup unconfirmed' } }, 409)
      },
    })
    let thrown: unknown
    try {
      await store.act('x', 'restart')
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(RuntimeCallError)
    expect((thrown as RuntimeCallError).code).toBe('cleanup')
    expect((thrown as RuntimeCallError).status).toBe(409)
    await waitFor(() => calls.includes(RUNTIME_STATUS_PATH), 'refresh after refusal')
    expect(calls).toContain(RUNTIME_STATUS_PATH)
  })

  it('posts authorize and returns the attempt view (URL without polling)', async () => {
    let refreshes = 0
    const store = actionStore(
      {
        name: 'oauth',
        phase: 'waiting-authorization',
        authorization: { id: 'attempt-1', phase: 'waiting-browser', authorizationUrl: 'https://as.example.test/a' },
      },
      () => {
        refreshes += 1
        return refreshes
      },
    )
    const result = await store.authorize('oauth')
    expect(requests[0]).toMatchObject({
      url: RUNTIME_ACTION_PATH,
      method: 'POST',
      body: { action: 'authorize', server: 'oauth' },
    })
    expect(result.authorization?.authorizationUrl).toBe('https://as.example.test/a')
  })

  it('maps the fixed oauth-unavailable refusal to a typed UI error', async () => {
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        if (String(input) === RUNTIME_STATUS_PATH) {
          return json({ ok: true, value: { v: 1, at: 1, servers: [] } })
        }
        return json({ ok: false, error: { code: 'oauth-unavailable', message: 'OAuth authorization is not available in this build' } }, 409)
      },
    })
    let thrown: unknown
    try {
      await store.authorize('oauth')
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(RuntimeCallError)
    expect((thrown as RuntimeCallError).code).toBe('oauth-unavailable')
  })

  it('posts cancel-authorization with the attempt id and sign-out with the server', async () => {
    let refreshes = 0
    const store = actionStore({ name: 'oauth', phase: 'waiting-authorization' }, () => {
      refreshes += 1
      return refreshes
    })
    await store.cancelAuthorization('oauth', 'attempt-9')
    await store.signOut('oauth')
    expect(requests[0]?.body).toMatchObject({ action: 'cancel-authorization', server: 'oauth', attemptId: 'attempt-9' })
    expect(requests.at(-2)?.body).toMatchObject({ action: 'sign-out', server: 'oauth' })
  })

  it('surfaces sign-out cleanup/conflict refusals as typed codes', async () => {
    for (const code of ['oauth-cleanup', 'conflict']) {
      const store = createRuntimeStore({
        fetchLike: async (input) => {
          if (String(input) === RUNTIME_STATUS_PATH) {
            return json({ ok: true, value: { v: 1, at: 1, servers: [] } })
          }
          return json({ ok: false, error: { code, message: 'refused' } }, 409)
        },
      })
      let thrown: unknown
      try {
        await store.signOut('oauth')
      } catch (error) {
        thrown = error
      }
      expect((thrown as RuntimeCallError).code, code).toBe(code)
    }
  })

  it('refreshes after a probe refusal too and returns the fixed probe result', async () => {
    let refreshes = 0
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        if (String(input) === RUNTIME_STATUS_PATH) {
          refreshes += 1
          return json({ ok: true, value: { v: 1, at: refreshes, servers: [] } })
        }
        return json({
          ok: true,
          value: { ok: false, stage: 'list', code: 'oauth-required', truncated: false },
        })
      },
    })
    expect(await store.test('oauth')).toEqual({ ok: false, stage: 'list', code: 'oauth-required', truncated: false })
    await waitFor(() => refreshes > 0, 'refresh after probe refusal')
    expect(refreshes).toBeGreaterThan(0)
  })
})

describe('runtime store: credential record updates', () => {
  it('refreshes silently when an mcp-client/ record changes and ignores other keys', async () => {
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        return json({ ok: true, value: { v: 1, at: calls.length, servers: [] } })
      },
    })
    store.onCredentialRecordUpdated('some-other/record')
    await nextTask()
    expect(calls).toEqual([])
    store.onCredentialRecordUpdated('mcp-client/mcp-scope-0123456789abcdef')
    await waitFor(() => calls.includes(RUNTIME_STATUS_PATH), 'credential record refresh')
    expect(calls).toEqual([RUNTIME_STATUS_PATH])
  })

  it('coalesces a record-update burst into the in-flight refresh dedupe', async () => {
    let releaseFirst!: () => void
    let calls = 0
    const store = createRuntimeStore({
      fetchLike: () => {
        calls += 1
        if (calls === 1) {
          return new Promise<Response>((resolve) => {
            releaseFirst = () => resolve(json({ ok: true, value: { v: 1, at: 1, servers: [] } }))
          })
        }
        return new Promise<Response>((resolve) => {
          resolve(json({ ok: true, value: { v: 1, at: calls, servers: [] } }))
        })
      },
    })
    store.onCredentialRecordUpdated('mcp-client/a')
    store.onCredentialRecordUpdated('mcp-client/b')
    store.onCredentialRecordUpdated('mcp-client/c')
    await waitFor(() => calls === 1, 'first refresh in flight')
    releaseFirst()
    // One pass in flight + exactly one trailing pass (never one per event).
    await waitFor(() => calls === 2 && store.getSnapshot().at === 2, 'single trailing refresh')
    expect(calls).toBe(2)
  })

  it('never throws for a malformed or hostile key', async () => {
    const store = createRuntimeStore({ fetchLike: async () => json({ ok: true, value: { v: 1, at: 1, servers: [] } }) })
    expect(() => store.onCredentialRecordUpdated('')).not.toThrow()
    expect(() => store.onCredentialRecordUpdated(undefined as unknown as string)).not.toThrow()
    expect(() => store.onCredentialRecordUpdated('toString')).not.toThrow()
  })
})

describe('runtime store: on-demand tool list', () => {
  it('returns the catalog marker with no definitions', async () => {
    const store = createRuntimeStore({
      fetchLike: async () =>
        json({ ok: true, value: { mode: 'catalog', tools: [], truncated: false, total: 42 } }),
    })
    expect(await store.tools('docs')).toEqual({ mode: 'catalog', tools: [], truncated: false, total: 42 })
  })

  it('returns the eager definitions capped by the wire entry cap', async () => {
    const store = createRuntimeStore({
      fetchLike: async () =>
        json({
          ok: true,
          value: {
            mode: 'definitions',
            tools: [{ publicName: 'mcp__docs__read', description: 'Read' }],
            truncated: true,
            total: 100,
          },
        }),
    })
    const listed = await store.tools('docs')
    expect(listed.mode).toBe('definitions')
    expect(listed.tools[0]?.publicName).toBe('mcp__docs__read')
    expect(listed.truncated).toBe(true)
    expect(listed.total).toBe(100)
  })
})

describe('runtime store: official-plane ledger and long-poll', () => {
  const host = {
    v: 1 as const,
    at: 9,
    available: true,
    servers: [{ name: 'official', configured: true, phase: 'connected', toolCount: 3 }],
    truncated: false,
    total: 1,
  }

  it('publishes the host ledger on a full view and keeps it on a per-server merge', async () => {
    const calls: string[] = []
    let response: unknown = { ok: true, value: { v: 1, at: 5, servers: [view('a')], host } }
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        return json(response)
      },
    })
    await store.refresh()
    expect(store.getSnapshot().host).toEqual(host)

    response = { ok: true, value: { v: 1, at: 6, servers: [view('a', 'reconnecting')] } }
    await store.refresh({ server: 'a' })
    expect(store.getSnapshot().servers.a?.phase).toBe('reconnecting')
    expect(store.getSnapshot().host).toEqual(host)
    expect(calls[1]).toContain('?server=a')
  })

  it('skips a malformed plugin status row with an unknown phase', async () => {
    const store = createRuntimeStore({
      fetchLike: async () =>
        json({
          ok: true,
          value: {
            v: 1,
            at: 5,
            servers: [{ name: 'a', phase: 'future', configured: true, attempts: 0, maxAttempts: 10, toolCount: 0 }],
          },
        }),
    })
    await store.refresh()
    expect(store.getSnapshot().servers.a).toBeUndefined()
  })

  it('falls back to a plain GET after a failed wait pass', async () => {
    const calls: string[] = []
    let n = 0
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        n += 1
        if (n === 1) throw new TypeError('wait failed')
        return json({ ok: true, value: { v: 1, at: 5, servers: [], host } })
      },
    })
    await store.refresh({ silent: true, wait: 25 })
    expect(['error', 'unavailable']).toContain(store.getSnapshot().phase)
    await store.refresh({ silent: true, wait: 25 })
    expect(calls[1]).not.toContain('?wait=')
  })

  it('falls back after a response without waited and normalizes a malformed host', async () => {
    const calls: string[] = []
    let response: unknown = { ok: true, value: { v: 1, at: 5, servers: [], host: host, waited: false } }
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        return json(response)
      },
    })
    await store.refresh({ silent: true, wait: 25 })
    expect(calls[0]).toContain('?wait=25')
    expect(store.getSnapshot().host).toEqual(host)

    response = { ok: true, value: { v: 1, at: 6, servers: [], host: { available: 'yes', servers: [] } } }
    await store.refresh({ silent: true, wait: 25 })
    // waitSupported is now false: the next pass is a plain GET.
    expect(calls[1]).not.toContain('?wait=')
    expect(store.getSnapshot().host).toMatchObject({ available: false, reason: 'error', servers: [] })
  })

  it('drops a malformed official row but keeps the healthy ones', async () => {
    const store = createRuntimeStore({
      fetchLike: async () =>
        json({
          ok: true,
          value: {
            v: 1,
            at: 5,
            servers: [],
            host: { ...host, servers: [host.servers[0], { name: 'bad', phase: 'future', configured: true }] },
          },
        }),
    })
    await store.refresh()
    expect(store.getSnapshot().host?.available).toBe(true)
    expect(store.getSnapshot().host?.servers.map((s) => s.name)).toEqual(['official'])
  })

  it('projects rows onto fixed fields and never copies upstream extras', async () => {
    const store = createRuntimeStore({
      fetchLike: async () =>
        json({
          ok: true,
          value: {
            v: 1,
            at: 5,
            servers: [],
            host: {
              ...host,
              servers: [
                {
                  name: 'official',
                  configured: true,
                  phase: 'connected',
                  toolCount: 2,
                  lastError: 'SECRET',
                  authorizationUrl: 'https://secret.example',
                  id: 'attempt-id',
                },
              ],
            },
          },
        }),
    })
    await store.refresh()
    const serialized = JSON.stringify(store.getSnapshot().host)
    expect(serialized).not.toContain('SECRET')
    expect(serialized).not.toContain('secret.example')
    expect(serialized).not.toContain('attempt-id')
  })

  it('dedupes and caps official rows in the client projection', async () => {
    const rows = Array.from({ length: 205 }, (_, i) => ({
      name: 's' + i,
      configured: true,
      phase: 'connected' as const,
      toolCount: 1,
    }))
    rows.push({ name: 's0', configured: true, phase: 'connected' as const, toolCount: 9 })
    const store = createRuntimeStore({
      fetchLike: async () => json({ ok: true, value: { v: 1, at: 5, servers: [], host: { ...host, servers: rows, total: 206 } } }),
    })
    await store.refresh()
    expect(store.getSnapshot().host?.servers).toHaveLength(200)
    expect(store.getSnapshot().host?.servers[0]?.toolCount).toBe(1)
  })

  it('uses ?wait= on a background pass and exposes the waited marker', async () => {
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        return json({ ok: true, value: { v: 1, at: 5, servers: [], host, waited: true } })
      },
    })
    await store.refresh({ silent: true, wait: 25 })
    expect(calls[0]).toContain('?wait=25')
    expect(store.getSnapshot().host).toEqual(host)
  })
})

const statusValue = (servers: unknown[]) => ({ ok: true, value: { v: 1, at: 5, servers } })

/** Poll one predicate with the shared bounded wait (deadlines are tiny here). */
const settled = async (predicate: () => boolean, timeoutMs = 500): Promise<void> => {
  await waitFor(predicate, 'predicate to settle', timeoutMs)
}

describe('client budgets (C-A1)', () => {
  it('settles an action budget as timeout/unknown and keeps the session visible', async () => {
    const store = createRuntimeStore({
      budgets: { action: 20, status: 20 },
      fetchLike: async (input) => {
        if (String(input) === RUNTIME_ACTION_PATH) {
          // Ignores the abort signal on purpose: the store must force-settle.
          return new Promise<Response>(() => {})
        }
        return json(statusValue([liveView('alpha')]))
      },
    })
    const pending = store.act('alpha', 'restart')
    const sessionWhileSent = () => store.getSnapshot().actions?.alpha?.control
    expect(sessionWhileSent()?.state).toBe('sent')
    await expect(pending).rejects.toMatchObject({ code: 'timeout', reason: 'budget' })
    const settledSession = sessionWhileSent()
    expect(settledSession?.state).toBe('timed-out')
    expect(settledSession?.code).toBe('timeout')
    expect(settledSession?.reason).toBe('budget')
    // A later full refresh must preserve the terminal session (the notice and a
    // manual retry depend on it).
    await store.refresh()
    expect(store.getSnapshot().actions?.alpha?.control?.state).toBe('timed-out')
    store.dispose()
  })

  it('covers the response-body read with the same budget', async () => {
    const store = createRuntimeStore({
      budgets: { action: 20, status: 20 },
      fetchLike: async (input) => {
        if (String(input) === RUNTIME_ACTION_PATH) {
          return {
            ok: true,
            status: 200,
            json: () => new Promise<unknown>(() => {}),
          } as unknown as Response
        }
        return json(statusValue([]))
      },
    })
    await expect(store.act('alpha', 'restart')).rejects.toMatchObject({ code: 'timeout' })
    store.dispose()
  })

  it('releases a hung per-server pass instead of poisoning the in-flight map', async () => {
    let hang = true
    const store = createRuntimeStore({
      budgets: { status: 20 },
      fetchLike: async (input) => {
        if (hang && String(input).includes('?server=')) return new Promise<Response>(() => {})
        return json(statusValue([liveView('alpha', { phase: 'connecting' })]))
      },
    })
    await expect(store.refresh({ server: 'alpha' })).rejects.toMatchObject({ code: 'timeout' })
    hang = false
    await store.refresh({ server: 'alpha' })
    expect(store.getSnapshot().servers.alpha?.phase).toBe('connecting')
    store.dispose()
  })

  it('publishes a fixed timeout error for a hung long-poll (not a silent abort)', async () => {
    const store = createRuntimeStore({
      budgets: { wait: 20 },
      fetchLike: async (input) => {
        if (String(input).includes('?wait=')) return new Promise<Response>(() => {})
        return json(statusValue([]))
      },
    })
    await store.refresh({ silent: true, wait: 25 })
    expect(store.getSnapshot().phase).toBe('error')
    expect(store.getSnapshot().error).toMatch(/budget|timed/i)
    store.dispose()
  })

  it('settles a hung discovery probe on its own short budget', async () => {
    Object.defineProperty(globalThis, 'location', {
      value: { origin: 'http://localhost:3000', pathname: '/', href: 'http://localhost:3000/' },
      configurable: true,
    })
    const store = createRuntimeStore({
      budgets: { status: 200, discovery: 10 },
      fetchLike: async (input) => {
        const url = String(input)
        if (url.endsWith('/api/connections')) return new Promise<Response>(() => {})
        return json({ error: 'not_found' }, 404)
      },
    })
    await store.refresh()
    expect(store.getSnapshot().phase).toBe('unavailable')
    store.dispose()
  })

  it('resetBases force-settles an in-flight action (unknown, reset) and dispose aborts it', async () => {
    const store = createRuntimeStore({
      budgets: { action: 10_000, status: 10 },
      fetchLike: async (input) => {
        if (String(input) === RUNTIME_ACTION_PATH) return new Promise<Response>(() => {})
        return json(statusValue([]))
      },
    })
    const pending = store.act('alpha', 'restart').catch((error: unknown) => error)
    await waitFor(
      () => store.getSnapshot().actions?.alpha?.control?.state === 'sent',
      'action pending before reset',
    )
    store.resetBases()
    const failure = (await pending) as RuntimeCallError
    expect(failure).toBeInstanceOf(RuntimeCallError)
    expect(failure.code).toBe('timeout')
    expect(failure.reason).toBe('reset')
    expect(store.getSnapshot().actions?.alpha?.control?.reason).toBe('reset')

    const second = store.act('alpha', 'restart').catch((error: unknown) => error)
    await waitFor(
      () => store.getSnapshot().actions?.alpha?.control?.state === 'sent',
      'action pending before dispose',
    )
    store.dispose()
    expect(await second).toBeInstanceOf(RuntimeCallError)
  })
})

describe('action journal consumption (C-C1)', () => {
  it('turns HTTP 504 without a wire envelope into unknown and reconciles exactly by actionId', async () => {
    let postedId = ''
    let journal: unknown[] = []
    const statusCalls: string[] = []
    let autoPassApplied = false
    const store = createRuntimeStore({
      budgets: { action: 20, status: 50 },
      fetchLike: async (input, init) => {
        const url = String(input)
        if (url === RUNTIME_ACTION_PATH) {
          postedId = String((JSON.parse(String(init?.body)) as { actionId: string }).actionId)
          // Chamber gateway shape: 504 without this plugin's envelope.
          return new Response(JSON.stringify({ error: 'upstream_timeout' }), { status: 504 })
        }
        statusCalls.push(url)
        const autoPerServer = url.includes('?server=alpha') && journal.length === 0
        if (autoPerServer) autoPassApplied = true
        const row = liveView('alpha', {
          ...(journal.length === 0 ? {} : { lastAction: journal[0] }),
          ...(url.includes('?server=') ? { actions: journal } : {}),
        })
        return json({ ok: true, value: { v: 1, at: autoPerServer ? 42 : 5, servers: [row] } })
      },
    })
    const outcome = store.act('alpha', 'restart').catch((error: unknown) => error)
    const failure = (await outcome) as RuntimeCallError
    expect(failure.code).toBe('timeout')
    expect(failure.status).toBe(504)
    const timedOut = store.getSnapshot().actions?.alpha?.control
    expect(timedOut?.state).toBe('timed-out')
    // Let the automatic per-server reconciliation read and apply the empty journal
    // (a later pass must then upgrade the session).
    await waitFor(
      () => autoPassApplied && store.getSnapshot().at === 42,
      'automatic per-server reconciliation applied its empty-journal response',
    )
    // The host journal later proves the action settled despite the lost reply.
    journal = [{ id: postedId, action: 'restart', state: 'settled', phase: 'connected', startedAt: 1, settledAt: 2 }]
    // A later status pass (the panel's poll in production) proves the outcome.
    await store.refresh({ server: 'alpha' })
    await settled(() => store.getSnapshot().actions?.alpha?.control?.state === 'reconciled')
    const reconciled = store.getSnapshot().actions?.alpha?.control
    expect(reconciled?.state).toBe('reconciled')
    expect(reconciled?.hostState).toBe('settled')
    expect(reconciled?.phase).toBe('connected')
    expect(reconciled?.actionId).toBe(postedId)
    // The reconciliation read the per-server projection (journal ring).
    expect(statusCalls.some((url) => url.includes('?server=alpha'))).toBe(true)
    store.dispose()
  })

  it('maps a host journal failure into a reconciled failed session', async () => {
    let postedId = ''
    let journal: unknown[] = []
    let autoPassApplied = false
    const store = createRuntimeStore({
      budgets: { action: 20, status: 50 },
      fetchLike: async (input, init) => {
        const url = String(input)
        if (url === RUNTIME_ACTION_PATH) {
          postedId = String((JSON.parse(String(init?.body)) as { actionId: string }).actionId)
          return new Response('{}', { status: 504 })
        }
        const autoPerServer = url.includes('?server=alpha') && journal.length === 0
        if (autoPerServer) autoPassApplied = true
        const row = liveView('alpha', {
          lastAction: journal[0],
          ...(url.includes('?server=') ? { actions: journal } : {}),
        })
        return json({ ok: true, value: { v: 1, at: autoPerServer ? 42 : 5, servers: [row] } })
      },
    })
    const outcome = store.act('alpha', 'restart').catch((error: unknown) => error)
    await outcome
    await waitFor(
      () => autoPassApplied && store.getSnapshot().at === 42,
      'automatic per-server reconciliation applied its empty-journal response',
    )
    journal = [{ id: postedId, action: 'restart', state: 'failed', code: 'cleanup', startedAt: 1, settledAt: 2 }]
    await store.refresh({ server: 'alpha' })
    await settled(() => store.getSnapshot().actions?.alpha?.control?.state === 'reconciled')
    expect(store.getSnapshot().actions?.alpha?.control?.code).toBe('cleanup')
    store.dispose()
  })

  it('marks an absent action as likely-not-reached when the host journal is present and not full', async () => {
    const store = createRuntimeStore({
      budgets: { action: 20, status: 50 },
      fetchLike: async (input) => {
        const url = String(input)
        if (url === RUNTIME_ACTION_PATH) return new Response('{}', { status: 504 })
        // A present-but-different journal: the ring is not full, so the absent
        // id means the request never reached the host journal.
        const row = liveView('alpha', {
          lastAction: { id: 'other-action', action: 'connect', state: 'settled' },
          ...(url.includes('?server=') ? { actions: [{ id: 'other-action', action: 'connect', state: 'settled' }] } : {}),
        })
        return json(statusValue([row]))
      },
    })
    await store.act('alpha', 'restart').catch(() => {})
    await settled(() => store.getSnapshot().actions?.alpha?.control?.likely === 'not-reached')
    expect(store.getSnapshot().actions?.alpha?.control?.state).toBe('timed-out')
    store.dispose()
  })

  it('consumes the chain projection to mark a timed-out action as still running', async () => {
    let postedId = ''
    const store = createRuntimeStore({
      budgets: { action: 20, status: 40 },
      fetchLike: async (input, init) => {
        const url = String(input)
        if (url === RUNTIME_ACTION_PATH) {
          postedId = String((JSON.parse(String(init?.body)) as { actionId: string }).actionId)
          return new Response('{}', { status: 504 })
        }
        const running = [
          { kind: 'action', server: 'alpha', action: 'restart', actionId: postedId, elapsedMs: 1200 },
        ]
        return json({
          ok: true,
          value: {
            v: 1,
            at: 5,
            servers: [liveView('alpha')],
            ...(url.includes('?server=') ? {} : { chain: { queued: 0, running, blocked: false } }),
          },
        })
      },
    })
    await store.act('alpha', 'restart').catch(() => {})
    await settled(() => store.getSnapshot().actions?.alpha?.control?.hostState === 'running')
    // A running host job is still an unknown outcome locally (no terminal claim).
    expect(store.getSnapshot().actions?.alpha?.control?.state).toBe('timed-out')
    store.dispose()
  })

  it('degrades a legacy host (no journal) to a relative likely-completed hint', async () => {
    let connectedAt = 100
    const store = createRuntimeStore({
      budgets: { action: 20, status: 50 },
      fetchLike: async (input) => {
        const url = String(input)
        if (url === RUNTIME_ACTION_PATH) return new Response('{}', { status: 504 })
        return json(statusValue([liveView('alpha', { connectedAt })]))
      },
    })
    await store.refresh()
    connectedAt = 200
    await store.act('alpha', 'restart').catch(() => {})
    await settled(() => store.getSnapshot().actions?.alpha?.control?.likely === 'completed')
    // A heuristic never claims a terminal host state.
    expect(store.getSnapshot().actions?.alpha?.control?.state).toBe('timed-out')
    store.dispose()
  })

  it('reuses the timed-out action id for a manual retry and mints a new one after settlement', async () => {
    const ids: string[] = []
    let mode: 'hang' | 'ok' = 'hang'
    const store = createRuntimeStore({
      budgets: { action: 20, status: 10 },
      fetchLike: async (input, init) => {
        if (String(input) === RUNTIME_ACTION_PATH) {
          ids.push(String((JSON.parse(String(init?.body)) as { actionId: string }).actionId))
          if (mode === 'hang') return new Promise<Response>(() => {})
          return json({ ok: true, value: { name: 'alpha', phase: 'connecting' } })
        }
        return json(statusValue([]))
      },
    })
    await store.act('alpha', 'restart').catch(() => {})
    mode = 'ok'
    await store.act('alpha', 'restart')
    expect(ids).toHaveLength(2)
    expect(ids[1]).toBe(ids[0])
    expect(store.getSnapshot().actions?.alpha?.control?.attempt).toBe(2)
    expect(store.getSnapshot().actions?.alpha?.control?.state).toBe('settled')
    // A settled lane mints a fresh id for the next deliberate action.
    await store.act('alpha', 'restart')
    expect(ids[2]).not.toBe(ids[1])
    store.dispose()
  })

  it('single-flights two same-tick dispatches into one POST', async () => {
    let posts = 0
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        if (String(input) === RUNTIME_ACTION_PATH) {
          posts += 1
          return json({ ok: true, value: { name: 'alpha', phase: 'connecting' } })
        }
        return json(statusValue([]))
      },
    })
    const [a, b] = await Promise.all([store.act('alpha', 'connect'), store.act('alpha', 'connect')])
    expect(posts).toBe(1)
    expect(a).toEqual(b)
    store.dispose()
  })
})

describe('additive field validation', () => {
  it('drops malformed action fields but keeps the healthy row and caps the ring', async () => {
    const valid = (id: string) => ({ id, action: 'restart', state: 'settled', startedAt: 1, settledAt: 2 })
    const ring = Array.from({ length: 10 }, (_, index) => valid('ring-' + String(index)))
    const store = createRuntimeStore({
      fetchLike: async () =>
        json(
          statusValue([
            liveView('bad-last', { lastAction: { id: 'not a token', action: 'restart', state: 'settled' } }),
            liveView('good-last', { lastAction: valid('last-1') }),
            liveView('ring', { actions: [ring[0], { id: 'bad id' }, ...ring.slice(1)] }),
            liveView('bad-ring', { actions: 'nope' }),
          ]),
        ),
    })
    await store.refresh()
    const servers = store.getSnapshot().servers
    expect(servers['bad-last']?.lastAction).toBeUndefined()
    expect(servers['good-last']?.lastAction?.id).toBe('last-1')
    expect(servers.ring?.actions).toHaveLength(8)
    expect(servers.ring?.actions?.every((action) => /^[A-Za-z0-9-]{1,64}$/.test(action.id))).toBe(true)
    expect(servers['bad-ring']?.actions).toBeUndefined()
    expect(servers['bad-ring']?.phase).toBe('connected')
    store.dispose()
  })

  it('caps the tools lane and settles its budget', async () => {
    const store = createRuntimeStore({
      budgets: { tools: 20 },
      fetchLike: async (input) =>
        String(input).startsWith(RUNTIME_TOOLS_PATH)
          ? new Promise<Response>(() => {})
          : json(statusValue([])),
    })
    await expect(store.tools('alpha')).rejects.toMatchObject({ code: 'timeout' })
    expect(store.getSnapshot().actions?.alpha?.tools?.state).toBe('timed-out')
    store.dispose()
  })
})

const sessionOf = (store: any, name = 'srv') => store.getSnapshot().actions?.[name]?.control

/** A gateway/proxy answer: an HTTP status with NO wire envelope. */
const noEnvelope = (status: number, body = '<html>proxy</html>'): Response =>
  new Response(body, { status, headers: { 'content-type': 'text/html' } })

/** A successful wire envelope. */
const envelope = (value: unknown): Response =>
  new Response(JSON.stringify({ ok: true, value }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })

const budgets = { status: 500, wait: 500, action: 500, test: 500, authorize: 500, tools: 500, discovery: 50 }

describe('call-failure classification', () => {
  it('treats a transport rejection as an UNKNOWN outcome (timed-out, reconcile)', async () => {
    const statusCalls: string[] = []
    const store = createRuntimeStore({
      fetchLike: (async (input: unknown) => {
        const url = String(input)
        if (url !== RUNTIME_ACTION_PATH) statusCalls.push(url)
        throw new TypeError('fetch failed')
      }) as any,
      budgets,
    })
    const failure = await store.act('srv', 'restart').then(() => undefined, (error: any) => error)
    expect(failure).toMatchObject({ code: 'unavailable', reason: 'transport' })
    expect(sessionOf(store)?.state).toBe('timed-out')
    expect(sessionOf(store)?.code).toBe('unavailable')
    // The unknown outcome runs the reconciliation pass (full + per-server status).
    await settled(() => statusCalls.some((url) => url.includes('?server=srv')))
    expect(statusCalls.some((url) => url.includes('?server=srv'))).toBe(true)
    store.dispose()
  })

  it('treats an enveloped 504 as UNKNOWN (the host reply deadline)', async () => {
    const store = createRuntimeStore({
      fetchLike: (async () => new Response(JSON.stringify({ ok: false, error: { code: 'timeout', message: 'late' } }), {
        status: 504,
        headers: { 'content-type': 'application/json' },
      })) as any,
      budgets,
    })
    const failure = await store.act('srv', 'restart').then(() => undefined, (error: any) => error)
    expect(failure).toMatchObject({ code: 'timeout', status: 504 })
    expect(failure.reason).toBeUndefined()
    expect(sessionOf(store)?.state).toBe('timed-out')
    expect(sessionOf(store)?.code).toBe('timeout')
    expect(sessionOf(store)?.reason).toBeUndefined()
    store.dispose()
  })

  it('treats a 504 WITHOUT the wire envelope as UNKNOWN (the gateway deadline)', async () => {
    const store = createRuntimeStore({ fetchLike: (async () => noEnvelope(504)) as any, budgets })
    const failure = await store.act('srv', 'restart').then(() => undefined, (error: any) => error)
    expect(failure).toMatchObject({ code: 'timeout', status: 504 })
    expect(sessionOf(store)?.state).toBe('timed-out')
    expect(sessionOf(store)?.code).toBe('timeout')
    store.dispose()
  })

  it('treats a delivered 200/502 answer without the envelope as UNKNOWN', async () => {
    // An answered but non-envelope response (proxy/login page, gateway error
    // page) cannot prove the host did not execute the action: reconcile it like
    // a timeout, never a deterministic failure.
    for (const status of [200, 502]) {
      const statusCalls: string[] = []
      const store = createRuntimeStore({
        fetchLike: (async (input: unknown) => {
          const url = String(input)
          if (url !== RUNTIME_ACTION_PATH) statusCalls.push(url)
          return noEnvelope(status)
        }) as any,
        budgets,
      })
      const failure = await store.act('srv', 'restart').then(() => undefined, (error: any) => error)
      expect(failure, 'HTTP ' + String(status)).toMatchObject({
        code: 'unavailable',
        status,
        envelopeMissing: true,
      })
      expect(sessionOf(store)?.state, 'HTTP ' + String(status)).toBe('timed-out')
      expect(sessionOf(store)?.code, 'HTTP ' + String(status)).toBe('unavailable')
      await settled(() => statusCalls.some((url) => url.includes('?server=srv')))
      expect(statusCalls.some((url) => url.includes('?server=srv')), 'HTTP ' + String(status)).toBe(true)
      store.dispose()
    }
  })

  it('keeps a 4xx no-envelope answer as a deterministic refusal', async () => {
    // A 4xx without our envelope is the gateway/auth layer refusing BEFORE the
    // plugin route: the action certainly did not run.
    const store = createRuntimeStore({ fetchLike: (async () => noEnvelope(401)) as any, budgets })
    await store.act('srv', 'restart').then(() => 'resolved', (error: any) => error.code)
    expect(sessionOf(store)?.state).toBe('failed')
    expect(sessionOf(store)?.code).toBe('unavailable')
    store.dispose()
  })

  it('classifies the 4xx boundary: 408 is UNKNOWN, 429 is a refusal', async () => {
    // 408 means the upstream may still be processing the DELIVERED request (e.g.
    // a proxy read timeout after forwarding): reconcile like a 504. 429 is a
    // rate limiter refusing the request (safe to retry later, nothing ran).
    const timedOutStatusCalls: string[] = []
    const timedOut = createRuntimeStore({
      fetchLike: (async (input: unknown) => {
        const url = String(input)
        if (url !== RUNTIME_ACTION_PATH) timedOutStatusCalls.push(url)
        return noEnvelope(408)
      }) as any,
      budgets,
    })
    await timedOut.act('srv', 'restart').then(() => 'resolved', (error: any) => error.code)
    expect(sessionOf(timedOut)?.state).toBe('timed-out')
    await settled(() => timedOutStatusCalls.some((url) => url.includes('?server=srv')))
    expect(timedOutStatusCalls.some((url) => url.includes('?server=srv'))).toBe(true)
    timedOut.dispose()

    const refused = createRuntimeStore({ fetchLike: (async () => noEnvelope(429)) as any, budgets })
    await refused.act('srv', 'restart').then(() => 'resolved', (error: any) => error.code)
    expect(sessionOf(refused)?.state).toBe('failed')
    expect(sessionOf(refused)?.code).toBe('unavailable')
    refused.dispose()
  })

  it('classifies an all-404 (never mounted) route as failed{unavailable}', async () => {
    const store = createRuntimeStore({ fetchLike: (async () => noEnvelope(404)) as any, budgets })
    const failure = await store.act('srv', 'restart').then(() => undefined, (error: any) => error)
    expect(failure).toMatchObject({ code: 'unavailable', status: 404, routeMissing: true })
    // routeMissing (404 no envelope) is 'unreachable': the action never reached
    // any host, so it settles as a deterministic failure, never as pending.
    expect(sessionOf(store)?.state).toBe('failed')
    expect(sessionOf(store)?.code).toBe('unavailable')
    store.dispose()
  })

  it('re-arms the dead-base cache for a POST after every base answered 404', async () => {
    let posts = 0
    let statusGets = 0
    const store = createRuntimeStore({
      budgets,
      fetchLike: (async (input: unknown, init?: RequestInit) => {
        const method = (init?.method ?? 'GET').toUpperCase()
        if (method === 'POST') {
          posts += 1
          return envelope({ actionId: 'host-act-1', outcome: 'settled' })
        }
        if (String(input).startsWith(RUNTIME_STATUS_PATH)) statusGets += 1
        return noEnvelope(404)
      }) as any,
    })
    // A quiet pass marks the only candidate dead...
    await store.refresh({ silent: true })
    expect(statusGets).toBe(1)
    expect(posts).toBe(0)
    // ...yet the action retry must still DELIVER a real POST (a GET retry stays
    // cheap against a dead base, an action retry must never resolve with zero
    // requests after a transient 404 blip).
    await store.act('srv', 'restart')
    expect(posts).toBe(1)
    store.dispose()
  })

  it('keeps a non-504 business envelope as a deterministic failure', async () => {
    const store = createRuntimeStore({
      fetchLike: (async () => new Response(JSON.stringify({ ok: false, error: { code: 'conflict', message: 'busy' } }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      })) as any,
      budgets,
    })
    await store.act('srv', 'restart').then(() => 'resolved', (error: any) => error.code)
    expect(sessionOf(store)?.state).toBe('failed')
    expect(sessionOf(store)?.code).toBe('conflict')
    store.dispose()
  })
})

const scanValue = {
  v: 1,
  workspaceIds: ['ws-a'],
  sources: [
    { kind: 'codex', path: '/home/u/.codex/config.toml', state: 'missing' },
    { kind: 'claude-code', path: '/home/u/.claude.json', state: 'read', servers: [] },
  ],
}

describe('runtime scanImports', () => {
  it('reads the additive imports route and validates the scan DTO without publishing runtime state', async () => {
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        return json({ ok: true, value: scanValue })
      },
    })
    const seen: unknown[] = []
    store.subscribe(() => seen.push(store.getSnapshot()))
    const before = store.getSnapshot()
    await expect(store.scanImports()).resolves.toEqual({ ok: true, value: scanValue })
    expect(calls).toEqual([RUNTIME_IMPORTS_PATH])
    expect(seen).toEqual([])
    expect(store.getSnapshot()).toBe(before)
  })

  it('maps a no-envelope 404 to unavailable without killing the base for status calls', async () => {
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        if (String(input).includes('imports')) return new Response('missing', { status: 404 })
        return json({ ok: true, value: { v: 1, at: 7, servers: [] } })
      },
    })
    await expect(store.scanImports()).resolves.toEqual({ ok: false, code: 'unavailable' })
    await store.refresh()
    expect(calls.filter((url) => url.includes('imports'))).toEqual([RUNTIME_IMPORTS_PATH])
    expect(calls.filter((url) => url === RUNTIME_STATUS_PATH)).toEqual([RUNTIME_STATUS_PATH])
    expect(store.getSnapshot().phase).toBe('ready')
  })

  it('preserves fixed route failure codes, maps unknown/malformed/transport failures, and never throws', async () => {
    const envelope = (code: string, status: number) =>
      createRuntimeStore({
        fetchLike: async () => json({ ok: false, error: { code, message: 'raw host text' } }, status),
      })
    await expect(envelope('too-many', 413).scanImports()).resolves.toEqual({ ok: false, code: 'too-many' })
    await expect(envelope('bad-request', 400).scanImports()).resolves.toEqual({ ok: false, code: 'bad-request' })
    await expect(envelope('unavailable', 503).scanImports()).resolves.toEqual({ ok: false, code: 'unavailable' })
    await expect(envelope('weird-code', 500).scanImports()).resolves.toEqual({ ok: false, code: 'internal' })
    const malformed = createRuntimeStore({
      fetchLike: async () => json({ ok: true, value: { v: 1, workspaceIds: [], sources: [] } }),
    })
    await expect(malformed.scanImports()).resolves.toEqual({ ok: false, code: 'internal' })
    const transport = createRuntimeStore({
      fetchLike: async () => {
        throw new TypeError('boom')
      },
    })
    await expect(transport.scanImports()).resolves.toEqual({ ok: false, code: 'unavailable' })
    const html500 = createRuntimeStore({
      fetchLike: async () => new Response('<html>oops</html>', { status: 500 }),
    })
    await expect(html500.scanImports()).resolves.toEqual({ ok: false, code: 'internal' })
  })

  it('maps a local scan budget expiry to timeout', async () => {
    vi.useFakeTimers()
    const store = createRuntimeStore({
      budgets: { scan: 20 },
      fetchLike: () => new Promise<Response>(() => {}),
    })
    const pending = store.scanImports()
    await vi.advanceTimersByTimeAsync(20)
    await expect(pending).resolves.toEqual({ ok: false, code: 'timeout' })
  })

  it('recovers the chamber shell prefix through bounded discovery when the root scan 404s', async () => {
    Object.defineProperty(globalThis, 'location', {
      value: { origin: 'https://local.test', pathname: '/', href: 'https://local.test/' },
      configurable: true,
    })
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        const url = String(input)
        calls.push(url)
        if (url === 'https://local.test/api/connections') {
          return json({ connection: { id: 'inst123', status: 'ready' } })
        }
        if (url.endsWith('/api/mcp-scope.imports')) {
          if (url.startsWith('/api/i/inst123')) return json({ ok: true, value: scanValue })
          return new Response('missing', { status: 404 })
        }
        return json({ ok: true, value: { v: 1, at: 7, servers: [] } })
      },
    })
    await expect(store.scanImports()).resolves.toEqual({ ok: true, value: scanValue })
    expect(calls).toEqual([
      RUNTIME_IMPORTS_PATH,
      'https://local.test/api/connections',
      '/api/i/inst123' + RUNTIME_IMPORTS_PATH,
    ])
    await store.refresh()
    expect(store.getSnapshot().phase).toBe('ready')
  })

  it('re-arms a discovered prefix that another route marked dead and skips already-tried root', async () => {
    Object.defineProperty(globalThis, 'location', {
      value: { origin: 'https://local.test', pathname: '/', href: 'https://local.test/' },
      configurable: true,
    })
    ;(globalThis as Record<string, unknown>).__DSH_BASE_PATH__ = '/api/i/inst123'
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        const url = String(input)
        calls.push(url)
        if (url === 'https://local.test/api/connections') {
          return json({ connection: { id: 'inst123', status: 'ready' } })
        }
        if (url === '/api/mcp-scope.imports') return new Response('missing', { status: 404 })
        if (url === '/api/i/inst123' + RUNTIME_IMPORTS_PATH) return json({ ok: true, value: scanValue })
        if (url === '/api/i/inst123/api/mcp-scope.status') return new Response('missing', { status: 404 })
        if (url === RUNTIME_STATUS_PATH) return json({ ok: true, value: { v: 1, at: 7, servers: [] } })
        return new Response('missing', { status: 404 })
      },
    })
    // The sniffed prefix answers route-missing first, so the base is marked dead.
    await store.refresh()
    expect(store.getSnapshot().phase).toBe('ready')
    const before = calls.length
    await expect(store.scanImports()).resolves.toEqual({ ok: true, value: scanValue })
    expect(calls.slice(before)).toEqual([
      RUNTIME_IMPORTS_PATH,
      'https://local.test/api/connections',
      '/api/i/inst123' + RUNTIME_IMPORTS_PATH,
    ])
  })

  it('falls through a route-missing base but not a transport failure', async () => {
    const calls: string[] = []
    const store = createRuntimeStore({
      shellBasePath: () => '/api/i/inst123',
      fetchLike: async (input) => {
        calls.push(String(input))
        if (calls.length === 1) return new Response('missing', { status: 404 })
        return json({ ok: true, value: scanValue })
      },
    })
    await expect(store.scanImports()).resolves.toEqual({ ok: true, value: scanValue })
    expect(calls).toEqual(['/api/i/inst123' + RUNTIME_IMPORTS_PATH, RUNTIME_IMPORTS_PATH])
  })
})
