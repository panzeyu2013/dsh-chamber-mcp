/**
 * Client liveness tests (0.2.8 A/C1): every outbound request is bounded, a
 * budget/504 settles as UNKNOWN (never a business failure), the lane is
 * released for a manual retry, reset/dispose force-settle in-flight work, and
 * the host action journal (actionId/lastAction/actions) is consumed for exact
 * reconciliation while a legacy host degrades to a "likely" heuristic.
 */
import { afterEach, describe, expect, it } from 'vitest'
import {
  RUNTIME_ACTION_PATH,
  RUNTIME_STATUS_PATH,
  RUNTIME_TOOLS_PATH,
  RuntimeCallError,
  createRuntimeStore,
} from '../../src/client/runtime.js'

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const view = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  phase: 'connected',
  configured: true,
  attempts: 0,
  maxAttempts: 10,
  toolCount: 2,
  ...extra,
})

const statusValue = (servers: unknown[]) => ({ ok: true, value: { v: 1, at: 5, servers } })

/** Poll one predicate with real timers (deadlines are tiny in these tests). */
const settled = async (predicate: () => boolean, timeoutMs = 500): Promise<void> => {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('predicate did not settle')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

afterEach(() => {
  delete (globalThis as Record<string, unknown>).location
})

describe('client budgets (C-A1)', () => {
  it('settles an action budget as timeout/unknown and keeps the session visible', async () => {
    const store = createRuntimeStore({
      budgets: { action: 20, status: 20 },
      fetchLike: async (input) => {
        if (String(input) === RUNTIME_ACTION_PATH) {
          // Ignores the abort signal on purpose: the store must force-settle.
          return new Promise<Response>(() => {})
        }
        return json(statusValue([view('alpha')]))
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
        return json(statusValue([view('alpha', { phase: 'connecting' })]))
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
    await new Promise((resolve) => setTimeout(resolve, 5))
    store.resetBases()
    const failure = (await pending) as RuntimeCallError
    expect(failure).toBeInstanceOf(RuntimeCallError)
    expect(failure.code).toBe('timeout')
    expect(failure.reason).toBe('reset')
    expect(store.getSnapshot().actions?.alpha?.control?.reason).toBe('reset')

    const second = store.act('alpha', 'restart').catch((error: unknown) => error)
    await new Promise((resolve) => setTimeout(resolve, 5))
    store.dispose()
    expect(await second).toBeInstanceOf(RuntimeCallError)
  })
})

describe('action journal consumption (C-C1)', () => {
  it('turns HTTP 504 without a wire envelope into unknown and reconciles exactly by actionId', async () => {
    let postedId = ''
    let journal: unknown[] = []
    const statusCalls: string[] = []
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
        const row = view('alpha', {
          ...(journal.length === 0 ? {} : { lastAction: journal[0] }),
          ...(url.includes('?server=') ? { actions: journal } : {}),
        })
        return json(statusValue([row]))
      },
    })
    const outcome = store.act('alpha', 'restart').catch((error: unknown) => error)
    const failure = (await outcome) as RuntimeCallError
    expect(failure.code).toBe('timeout')
    expect(failure.status).toBe(504)
    const timedOut = store.getSnapshot().actions?.alpha?.control
    expect(timedOut?.state).toBe('timed-out')
    // Let the automatic reconciliation pass finish against the still-empty
    // journal (a later pass must then upgrade the session).
    await new Promise((resolve) => setTimeout(resolve, 30))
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
    const store = createRuntimeStore({
      budgets: { action: 20, status: 50 },
      fetchLike: async (input, init) => {
        const url = String(input)
        if (url === RUNTIME_ACTION_PATH) {
          postedId = String((JSON.parse(String(init?.body)) as { actionId: string }).actionId)
          return new Response('{}', { status: 504 })
        }
        const row = view('alpha', {
          lastAction: journal[0],
          ...(url.includes('?server=') ? { actions: journal } : {}),
        })
        return json(statusValue([row]))
      },
    })
    const outcome = store.act('alpha', 'restart').catch((error: unknown) => error)
    await outcome
    await new Promise((resolve) => setTimeout(resolve, 30))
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
        const row = view('alpha', {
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
            servers: [view('alpha')],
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
        return json(statusValue([view('alpha', { connectedAt })]))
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
            view('bad-last', { lastAction: { id: 'not a token', action: 'restart', state: 'settled' } }),
            view('good-last', { lastAction: valid('last-1') }),
            view('ring', { actions: [ring[0], { id: 'bad id' }, ...ring.slice(1)] }),
            view('bad-ring', { actions: 'nope' }),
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
