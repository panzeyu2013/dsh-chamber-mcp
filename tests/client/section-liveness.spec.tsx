// @vitest-environment jsdom
/**
 * Render evidence for the client ActionSession liveness (C-A2/C-C1): every
 * pending flag derives from the store session, so a budget expiry clears the
 * button, shows the fixed "outcome unknown" notice and turns the retry of a
 * mutating action into a second confirmation. A session also survives leaving
 * and re-entering the detail (the store owns it, not the component).
 */
import { afterEach, describe, expect, it } from 'vitest'
import type {} from '../../src/client/index.ts'
import { RUNTIME_ACTION_PATH, RUNTIME_STATUS_PATH, RUNTIME_TOOLS_PATH, createRuntimeStore } from '../../src/client/runtime.ts'
import { cleanupSections } from '../support/section-harness.tsx'
import {
  buttonByText,
  buttonsOf,
  dialog,
  mountSection,
  openServer,
  serverRow,
  t,
  WS,
  flush,
  stdioServer,
} from '../support/section-kit.ts'

const wire = (body: unknown, status = 200): Response =>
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

const doc = () => ({ servers: [stdioServer('alpha')], overrides: {} })

/** Real-timer wait (budget/deadline transitions are store-owned, not fake). */
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

interface ActionReply {
  body: { actionId?: string; action?: string }
  /** Resolves the hanging fetch with a wire response (set once dispatched). */
  resolve?: (response: Response) => void
}

/** A store whose action route hangs until the test releases it. */
const hangingActionStore = (budgets: { action?: number; test?: number; tools?: number }, rowExtra: Record<string, unknown> = {}) => {
  const replies: ActionReply[] = []
  const store = createRuntimeStore({
    budgets,
    fetchLike: async (input, init) => {
      const url = String(input)
      if (url === RUNTIME_ACTION_PATH) {
        const reply: ActionReply = { body: JSON.parse(String(init?.body)) as ActionReply['body'] }
        replies.push(reply)
        return new Promise<Response>((resolve) => {
          reply.resolve = resolve
        })
      }
      if (url.startsWith(RUNTIME_TOOLS_PATH)) {
        return new Promise<Response>(() => {})
      }
      return wire({ ok: true, value: { v: 1, at: 5, servers: [view('alpha', rowExtra)] } })
    },
  })
  return { store, replies }
}

afterEach(() => {
  cleanupSections()
})

describe('client session liveness in the detail', () => {
  it('clears Restarting on a budget expiry and confirms the mutating retry', async () => {
    const { store, replies } = hangingActionStore({ action: 25 })
    const mounted = mountSection(doc(), {}, { wsItems: WS, runtimeStore: store })
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('action.restart'))!.click()
    await flush()
    expect(mounted.text()).toContain(t('action.restarting'))
    await wait(60)
    await flush()
    // Pending cleared, the button is usable again and the fixed notice appears.
    expect(buttonByText(mounted.host, t('action.restart'))!.disabled).toBe(false)
    expect(mounted.text()).toContain(t('runtime.outcomeUnknown'))
    const firstId = replies[0]!.body.actionId
    // The retry of a MUTATING action asks first (it may repeat a hosted action).
    buttonByText(mounted.host, t('action.retry'))!.click()
    await flush()
    expect(dialog().textContent).toContain(t('action.retryUnknownTitle'))
    expect(replies).toHaveLength(1)
    const confirm = buttonByText(dialog(), t('action.retry'))!
    confirm.click()
    await flush()
    expect(replies).toHaveLength(2)
    // The manual retry reuses the action id so the host joins/replays it.
    expect(replies[1]!.body.actionId).toBe(firstId)
    ;replies[1]!.resolve?.(wire({ ok: true, value: { name: 'alpha', phase: 'connecting' } }))
    await flush()
    await flush()
    expect(buttonByText(mounted.host, t('action.restart'))!.disabled).toBe(false)
    expect(mounted.text()).not.toContain(t('runtime.outcomeUnknown'))
    store.dispose()
  })

  it('retries a read-only Test timeout WITHOUT a confirmation', async () => {
    const { store, replies } = hangingActionStore({ test: 25 })
    const mounted = mountSection(doc(), {}, { wsItems: WS, runtimeStore: store })
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('action.test'))!.click()
    await flush()
    expect(mounted.text()).toContain(t('action.testing'))
    await wait(60)
    await flush()
    expect(buttonByText(mounted.host, t('action.test'))!.disabled).toBe(false)
    expect(mounted.text()).toContain(t('runtime.outcomeUnknown'))
    buttonByText(mounted.host, t('action.retry'))!.click()
    await flush()
    // Test is read-only: no confirmation dialog, and a new POST is in flight.
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(replies).toHaveLength(2)
    ;replies[1]!.resolve?.(wire({ ok: true, value: { ok: true, toolCount: 3 } }))
    await flush()
    await flush()
    expect(mounted.text()).toContain(t('server.testNote', { count: 3 }))
    store.dispose()
  })

  it('keeps a sent session across leaving and re-entering the detail', async () => {
    const { store } = hangingActionStore({ action: 10_000 })
    const mounted = mountSection(doc(), {}, { wsItems: WS, runtimeStore: store })
    await flush()
    let detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('action.restart'))!.click()
    await flush()
    expect(mounted.text()).toContain(t('action.restarting'))
    buttonByText(detail, t('server.back'))!.click()
    await flush()
    detail = await openServer(mounted, 'alpha')
    // The store owns the session: the button still shows the pending state.
    expect(buttonByText(detail, t('action.restart'))!.disabled).toBe(true)
    expect(mounted.text()).toContain(t('action.restarting'))
    store.resetBases()
    await flush()
    await flush()
    expect(buttonByText(mounted.host, t('action.restart'))!.disabled).toBe(false)
    store.dispose()
  })

  it('sweeps an overdue deadline when the tab becomes visible again', async () => {
    let clock = 1000
    const store = createRuntimeStore({
      budgets: { action: 10_000, status: 10_000 },
      now: () => clock,
      fetchLike: async (input) => {
        if (String(input) === RUNTIME_ACTION_PATH) return new Promise<Response>(() => {})
        return wire({ ok: true, value: { v: 1, at: 1, servers: [view('alpha')] } })
      },
    })
    // A hidden tab throttles its real timers: the visibility sweep must settle
    // the budget from the monotonic clock instead of waiting for a 10 s timer.
    const descriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    try {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
      const pending = store.act('alpha', 'restart').catch((error: unknown) => error)
      await new Promise((resolve) => setTimeout(resolve, 5))
      clock += 20_000
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
      const failure = (await pending) as { code?: string; reason?: string }
      expect(failure.code).toBe('timeout')
      expect(failure.reason).toBe('budget')
      expect(store.getSnapshot().actions?.alpha?.control?.state).toBe('timed-out')
    } finally {
      if (descriptor !== undefined) Object.defineProperty(document, 'visibilityState', descriptor)
      store.dispose()
    }
  })

  it('renders the tools lane timeout with a retry inside the tools block', async () => {
    const { store } = hangingActionStore({ tools: 25 })
    const mounted = mountSection(doc(), {}, { wsItems: WS, runtimeStore: store })
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('tools.title'))!.click()
    await flush()
    await wait(60)
    await flush()
    expect(detail.textContent).toContain(t('runtime.outcomeUnknown'))
    // The retry lives in the tools block and issues a second tools request.
    const retry = buttonByText(detail, t('action.retry'))!
    retry.click()
    await flush()
    expect(store.getSnapshot().actions?.alpha?.tools?.attempt).toBe(2)
    store.dispose()
  })

  it('shows the exact host-side outcome when a 504 is reconciled by actionId', async () => {
    let postedId = ''
    const store = createRuntimeStore({
      budgets: { action: 25, status: 40 },
      fetchLike: async (input, init) => {
        const url = String(input)
        if (url === RUNTIME_ACTION_PATH) {
          postedId = String((JSON.parse(String(init?.body)) as { actionId: string }).actionId)
          return new Response(JSON.stringify({ error: 'upstream_timeout' }), { status: 504 })
        }
        const journal = [{ id: postedId, action: 'restart', state: 'settled', phase: 'connected', startedAt: 1, settledAt: 2 }]
        return wire({
          ok: true,
          value: {
            v: 1,
            at: 5,
            servers: [view('alpha', { ...(postedId === '' ? {} : { lastAction: journal[0] }), ...(url.includes('?server=') ? { actions: journal } : {}) })],
          },
        })
      },
    })
    const mounted = mountSection(doc(), {}, { wsItems: WS, runtimeStore: store })
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('action.restart'))!.click()
    await flush()
    await wait(40)
    await flush()
    expect(store.getSnapshot().actions?.alpha?.control?.state).toBe('reconciled')
    expect(mounted.text()).toContain(t('runtime.actionSettled'))
    expect(buttonByText(mounted.host, t('action.restart'))!.disabled).toBe(false)
    store.dispose()
  })

  it('does not resend a mutating retry after a late status pass reconciled it', async () => {
    let settled = false
    const replies: ActionReply[] = []
    const store = createRuntimeStore({
      budgets: { action: 25 },
      fetchLike: async (input, init) => {
        const url = String(input)
        if (url === RUNTIME_ACTION_PATH) {
          const reply: ActionReply = { body: JSON.parse(String(init?.body)) as ActionReply['body'] }
          replies.push(reply)
          return new Promise<Response>((resolve) => {
            reply.resolve = resolve
          })
        }
        if (url.startsWith(RUNTIME_STATUS_PATH)) {
          const id = replies[0]?.body.actionId
          const lastAction =
            settled && id !== undefined
              ? { id, action: 'restart', state: 'settled' as const, phase: 'connecting' as const }
              : undefined
          return wire({
            ok: true,
            value: { v: 1, at: 5, servers: [view('alpha', lastAction === undefined ? {} : { lastAction })] },
          })
        }
        return wire({ ok: true, value: { mode: 'definitions', tools: [], truncated: false, total: 0 } })
      },
    })
    const mounted = mountSection(doc(), {}, { wsItems: WS, runtimeStore: store })
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('action.restart'))!.click()
    await flush()
    await wait(60)
    await flush()
    expect(mounted.text()).toContain(t('runtime.outcomeUnknown'))
    buttonByText(mounted.host, t('action.retry'))!.click()
    await flush()
    expect(dialog().textContent).toContain(t('action.retryUnknownTitle'))
    // A later status pass proves the host journal settled the action while the
    // confirmation was open; confirming must not repeat the mutating action.
    settled = true
    await store.refresh({ silent: true })
    await flush()
    buttonByText(dialog(), t('action.retry'))!.click()
    await flush()
    expect(replies).toHaveLength(1)
    store.dispose()
  })

  it('re-probes a dead base on the user-visible Refresh and on its Retry', async () => {
    // Every status request answers like the chamber static layer (404, no
    // envelope), so the one base is remembered as dead after the first pass.
    let statusGets = 0
    const store = createRuntimeStore({
      budgets: { status: 200, discovery: 50 },
      fetchLike: async (input) => {
        if (String(input).startsWith(RUNTIME_STATUS_PATH)) statusGets += 1
        return new Response('<html>not mounted</html>', {
          status: 404,
          headers: { 'content-type': 'text/html' },
        })
      },
    })
    const mounted = mountSection(doc(), {}, { wsItems: WS, runtimeStore: store })
    await flush()
    // Let the mount's first silent pass reach the injected fetch (2ms flush can
    // run ahead of the store's async first pass on a cold worker).
    await wait(40)
    await flush()
    expect(statusGets).toBeGreaterThan(0)
    const detail = await openServer(mounted, 'alpha')
    const afterFirstPass = statusGets
    // The detail Refresh is user-initiated (never the silent poll): it must
    // issue a REAL request instead of resolving locally with zero fetches.
    buttonByText(detail, t('runtime.refresh'))!.click()
    await wait(20)
    await flush()
    expect(statusGets).toBeGreaterThan(afterFirstPass)
    // The failed refresh lane offers a Retry; that too must reach the network.
    const retry = buttonByText(mounted.host, t('action.retry'))
    expect(retry, 'the failed refresh notice has no Retry').toBeDefined()
    const beforeRetry = statusGets
    retry!.click()
    await wait(20)
    await flush()
    expect(statusGets).toBeGreaterThan(beforeRetry)
    store.dispose()
  })

  it('offers a visible Retry for an empty document after an all-dead pass', async () => {
    let statusGets = 0
    const store = createRuntimeStore({
      budgets: { status: 200, discovery: 50 },
      fetchLike: async (input) => {
        if (String(input).startsWith(RUNTIME_STATUS_PATH)) statusGets += 1
        return new Response('<html>not mounted</html>', {
          status: 404,
          headers: { 'content-type': 'text/html' },
        })
      },
    })
    // The EMPTY-document / Host-tab shape: no per-server row exists to hang a
    // notification on, so the failed SNAPSHOT itself must offer the Retry.
    const mounted = mountSection({ servers: [], overrides: {} }, {}, { wsItems: WS, runtimeStore: store })
    await flush()
    await wait(40)
    await flush()
    expect(statusGets).toBeGreaterThan(0)
    expect(mounted.text()).toContain(t('runtime.stale'))
    const retry = buttonByText(mounted.host, t('action.retry'))
    expect(retry, 'the failed empty snapshot has no visible Retry').toBeDefined()
    const before = statusGets
    retry!.click()
    await wait(40)
    await flush()
    // The visible Retry is non-silent: it re-arms the dead-base cache and
    // issues a real request instead of resolving locally with zero fetches.
    expect(statusGets).toBeGreaterThan(before)
    store.dispose()
  })
})
