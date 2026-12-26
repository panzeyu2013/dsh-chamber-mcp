// @vitest-environment jsdom
/**
 * Render evidence for the Phase 0-4 settings surface:
 * servers list -> server detail -> editor, workspaces list -> workspace detail,
 * optimistic scope/allow writes, confirmations, validation and persistent
 * feedback. Every test drives the real section with injected store faces.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type {} from '../../src/client/index.ts'
import type { SaveOutcome } from '../../src/client/controller.ts'
import { RUNTIME_ACTION_PATH, RUNTIME_STATUS_PATH, RUNTIME_TOOLS_PATH, createRuntimeStore } from '../../src/client/runtime.ts'
import type { HostFleetView } from '../../src/client/runtime.ts'
import type { McpScopeDoc } from '../../src/shared/model.ts'
import type { SectionT } from '../../src/client/section.js'
import { styles } from '../../src/client/styles.js'
import { HostListView } from '../../src/client/views/host-list.js'
import { cleanupSections, mountSection as mountHarnessSection } from '../support/section-harness.tsx'
import {
  buttonByText,
  buttonsOf,
  dialog,
  mountSection,
  openServer,
  openWorkspacesTab,
  serverRow,
  setValue,
  view,
  WS,
  CONFLICT,
  flush,
  httpServer,
  overridesOf,
  runtimeWith,
  stdioServer,
  t,
  waitFor,
} from '../support/section-kit.ts'
import { json, liveView } from '../support/runtime-fixtures.ts'

afterEach(() => {
  cleanupSections()
  sessionStorage.clear()
})

describe('servers list', () => {
  it('wraps keyboard focus across tabs and keeps a single active tab stop', async () => {
    const mounted = mountSection({ servers: [stdioServer('alpha')], overrides: {} }, {}, { wsItems: WS })
    await flush()
    const tabs = Array.from(mounted.host.querySelectorAll<HTMLButtonElement>('[role=tab]'))
    expect(tabs.length).toBeGreaterThan(1)
    const first = tabs[0]!
    const last = tabs.at(-1)!
    first.focus()
    for (const [key, target] of [['ArrowLeft', last], ['ArrowRight', first], ['Escape', first]] as const) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      document.activeElement!.dispatchEvent(event)
      await flush()
      expect(event.defaultPrevented).toBe(key !== 'Escape')
      expect(document.activeElement).toBe(target)
      expect(target.getAttribute('aria-selected')).toBe('true')
      expect(tabs.filter(tab => tab.tabIndex === 0)).toEqual([target])
    }
  })

  it('renders an empty state with the add affordance', async () => {
    const mounted = mountSection({ servers: [], overrides: {} })
    await flush()
    expect(mounted.text()).toContain(t('empty.serversTitle'))
    expect(mounted.text()).toContain(t('empty.serversBody'))
    expect(buttonByText(mounted.host, t('add.add'))).toBeDefined()
  })


  it('shows the read-only Host MCP tab when the official plane is available', async () => {
    const runtime = {
      ...runtimeWith('alpha'),
      host: {
        v: 1 as const,
        at: 5,
        available: true,
        servers: [{ name: 'official', configured: true, phase: 'connected' as const, toolCount: 3 }],
        truncated: false,
        total: 1,
      },
    }
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {},
      { runtime },
    )
    await flush()
    const hostTab = buttonByText(mounted.host, t('tab.host'))
    expect(hostTab).toBeDefined()
    hostTab!.click()
    await flush()
    expect(mounted.text()).toContain(t('host.title'))
    expect(mounted.text()).toContain('official')
    expect(mounted.host.querySelector('[data-mcp-host-view]')).not.toBeNull()
    expect(mounted.host.querySelector('[data-host-server] button')).toBeNull()
  })

  it('shows the Host tab with an empty document and falls back when it disappears', async () => {
    const runtime = {
      phase: 'ready' as const,
      servers: {},
      host: {
        v: 1 as const,
        at: 5,
        available: true,
        servers: [],
        truncated: false,
        total: 0,
      },
    }
    const mounted = mountSection({ servers: [], overrides: {} }, {}, { runtime })
    await flush()
    const hostTab = buttonByText(mounted.host, t('tab.host'))
    expect(hostTab).toBeDefined()
    hostTab!.click()
    await flush()
    expect(mounted.host.querySelector('[data-mcp-host-view]')).not.toBeNull()
    expect(mounted.text()).toContain(t('host.emptyTitle'))
    // The official plane can disappear (host unmount): return to the servers view.
    mounted.live.runtime = { phase: 'ready', servers: {} }
    mounted.rerender()
    await flush()
    expect(buttonByText(mounted.host, t('tab.host'))).toBeUndefined()
    expect(mounted.text()).toContain(t('empty.serversTitle'))
  })

  it('opens the import modal directly from the empty state', async () => {
    const mounted = mountSection({ servers: [], overrides: {} })
    await flush()
    buttonByText(mounted.host, t('empty.importClipboard'))!.click()
    await flush()
    expect(dialog().querySelector('textarea')).not.toBeNull()
  })


  it('keeps focus inside the auto-opened import dialog instead of the name field behind it', async () => {
    const mounted = mountSection({ servers: [], overrides: {} })
    await flush()
    buttonByText(mounted.host, t('empty.importClipboard'))!.click()
    await flush()
    const modal = dialog()
    expect(modal.contains(document.activeElement)).toBe(true)
    // Tab must remain trapped even if focus was somehow moved outside.
    ;(document.activeElement as HTMLElement | null)?.blur()
    document.body.focus()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    await flush()
    expect(modal.contains(document.activeElement)).toBe(true)
  })

  it('renders one scannable row per server with status, scope and tools', async () => {
    const mounted = mountSection(
      {
        servers: [stdioServer('alpha'), stdioServer('beta')],
        overrides: overridesOf({ 'ws-a': ['alpha'], 'ws-b': ['alpha'] }),
      },
      {},
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const alpha = serverRow(mounted, 'alpha')
    expect(alpha.textContent).toContain('alpha')
    expect(alpha.textContent).toContain(t('server.scopeCount', { enabled: 2, total: 3 }))
    expect(alpha.textContent).toContain(t('status.tools', { count: 2 }))
    expect(alpha.textContent).toContain(t('status.connected'))
    const beta = serverRow(mounted, 'beta')
    expect(beta.textContent).toContain(t('server.unusedTag'))
  })

  it('filters by name and by state, and clears the filters', async () => {
    const servers = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'].map((name) => stdioServer(name))
    const mounted = mountSection(
      { servers, overrides: overridesOf({ 'ws-a': ['alpha'] }) },
      {},
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const search = mounted.host.querySelector<HTMLInputElement>('input[type="search"]')!
    setValue(search, 'bet')
    await flush()
    expect(mounted.host.querySelector('[data-server="beta"]')).not.toBeNull()
    expect(mounted.host.querySelector('[data-server="alpha"]')).toBeNull()
    setValue(search, '')
    await flush()
    const unused = buttonsOf(mounted.host).find((button) => button.textContent === t('filter.unused'))!
    unused.click()
    await flush()
    expect(mounted.host.querySelector('[data-server="alpha"]')).toBeNull()
    expect(mounted.host.querySelector('[data-server="beta"]')).not.toBeNull()
    // alpha exists, but the active "unused" filter hides it. Clearing must
    // reset both the search and the filter, even when they disagree.
    setValue(search, 'alpha')
    await flush()
    expect(mounted.text()).toContain(t('empty.filterTitle'))
    buttonByText(mounted.host, t('empty.clearFilter'))!.click()
    await flush()
    expect(search.value).toBe('')
    expect(mounted.host.querySelectorAll('[data-server]')).toHaveLength(servers.length)
    expect(buttonByText(mounted.host, t('filter.all'))!.getAttribute('aria-pressed')).toBe('true')
  })
})

describe('server detail', () => {
  it('opens the detail, shows scope/tools/config/availability and returns to the list', async () => {
    const mounted = mountSection(
      { servers: [httpServer('github', 'https://example.test/mcp', [{ name: 'Authorization', ref: 'TOKEN' }])], overrides: {} },
      {},
      { wsItems: WS, credentials: { TOKEN: view(true) }, runtime: runtimeWith('github') },
    )
    await flush()
    await openServer(mounted, 'github')
    const detail = mounted.host.querySelector('[data-mcp-server-detail="github"]')!
    expect(detail.textContent).toContain(t('server.workspacesTitle'))
    expect(detail.textContent).toContain(t('server.configTitle'))
    expect(detail.textContent).toContain(t('server.availabilityTitle'))
    expect(detail.textContent).toContain('https://example.test/mcp')
    expect(detail.textContent).toContain(t('secret.configured'))
    const back = buttonsOf(detail).find((button) => (button.textContent ?? '').includes(t('server.back')))!
    back.click()
    await flush()
    expect(mounted.host.querySelector('[data-server="github"]')).not.toBeNull()
  })


  it('moves focus to the detail heading and back to the originating row', async () => {
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {},
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    expect(document.activeElement?.getAttribute('data-mcp-detail-title')).not.toBeNull()
    buttonByText(detail, t('server.back'))!.click()
    await flush()
    expect(document.activeElement).toBe(serverRow(mounted, 'alpha').querySelector('button'))
  })

  it('toggles only the selected workspace in a shared directory and offers Undo', async () => {
    const calls: unknown[][] = []
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {
        toggleWorkspace: async (...args) => {
          calls.push(args)
          return { ok: true }
        },
      },
      { wsItems: WS.map(ws => ({ ...ws, path: '/shared' })), runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    const switchInput = detail.querySelector<HTMLInputElement>('input[aria-label="' + t('server.workspacesTitle') + ': beta"]')!
    const sibling = detail.querySelector<HTMLInputElement>('input[aria-label="' + t('server.workspacesTitle') + ': alpha"]')!
    expect(switchInput.checked).toBe(false)
    switchInput.click()
    await waitFor(
      () => calls.length === 1
        && switchInput.checked
        && mounted.text().includes(t('toast.scopeOn', { server: 'alpha', workspace: 'beta' })),
      'workspace toggle reported',
    )
    expect(sibling.checked).toBe(false)
    expect(calls).toEqual([['ws-b', 'alpha', true]])
    expect(detail.querySelector<HTMLInputElement>('input[aria-label="' + t('server.workspacesTitle') + ': beta"]')!.checked).toBe(true)
    expect(mounted.text()).toContain(t('toast.scopeOn', { server: 'alpha', workspace: 'beta' }))
    const undo = buttonByText(mounted.host, t('toast.undo'))!
    undo.click()
    await waitFor(() => calls.length === 2, 'undo write issued')
    expect(calls).toEqual([
      ['ws-b', 'alpha', true],
      ['ws-b', 'alpha', false],
    ])
  })

  it('allows a server named toString to be toggled without an inherited pending state', async () => {
    const setServerEnabled = vi.fn(async () => ({ ok: true as const }))
    const mounted = mountSection(
      { servers: [stdioServer('toString')], overrides: {} },
      { setServerEnabled },
      { wsItems: WS, runtime: runtimeWith('toString') },
    )
    await flush()
    const detail = await openServer(mounted, 'toString')
    const allow = detail.querySelector<HTMLInputElement>('input[aria-label="' + t('server.allowedLabel') + '"]')!
    expect(allow.disabled).toBe(false)
    expect(allow.hasAttribute('aria-busy')).toBe(false)
    allow.click()
    await waitFor(
      () => setServerEnabled.mock.calls.length === 1
        && mounted.text().includes(t('toast.allowOff', { server: 'toString' })),
      'availability toggle reported',
    )
    expect(setServerEnabled).toHaveBeenCalledWith('toString', false)
    expect(mounted.text()).toContain(t('toast.allowOff', { server: 'toString' }))
  })

  it('renders the global kill switch consistently in list, detail and workspace views', async () => {
    const calls: unknown[][] = []
    const mounted = mountSection(
      {
        servers: [stdioServer('alpha')],
        overrides: overridesOf({ 'ws-a': ['alpha'] }),
        disabled: { alpha: true },
      },
      {
        setServerEnabled: async (...args) => {
          calls.push(args)
          return { ok: true }
        },
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    expect(serverRow(mounted, 'alpha').textContent).toContain(t('server.disabledTag'))
    const detail = await openServer(mounted, 'alpha')
    const allow = detail.querySelector<HTMLInputElement>('input[aria-label="' + t('server.allowedLabel') + '"]')!
    expect(allow.checked).toBe(false)
    expect(detail.textContent).toContain(t('server.disabledNotice'))
    const scopeSwitch = detail.querySelector<HTMLInputElement>(
      'input[aria-label="' + t('server.workspacesTitle') + ': alpha"]',
    )!
    expect(scopeSwitch.checked).toBe(true)
    expect(scopeSwitch.disabled).toBe(true)
    allow.click()
    await flush()
    expect(calls).toEqual([['alpha', true]])
    await openWorkspacesTab(mounted)
    mounted.host.querySelector<HTMLElement>('[data-workspace="ws-a"] button')!.click()
    await flush()
    const workspaceDetail = mounted.host.querySelector('[data-mcp-workspace-detail="ws-a"]')!
    expect(workspaceDetail.textContent).toContain(t('workspace.disabledServer'))
    expect(workspaceDetail.querySelector<HTMLInputElement>('input[aria-label="alpha: alpha"]')!.disabled).toBe(true)
  })

  it('toggles availability immediately and exposes the disabled notice', async () => {
    const calls: unknown[][] = []
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {
        setServerEnabled: async (...args) => {
          calls.push(args)
          return { ok: true }
        },
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    const allow = detail.querySelector<HTMLInputElement>('input[aria-label="' + t('server.allowedLabel') + '"]')!
    expect(allow.checked).toBe(true)
    allow.click()
    await waitFor(
      () => calls.length === 1 && mounted.text().includes(t('toast.allowOff', { server: 'alpha' })),
      'availability toggle reported',
    )
    expect(calls).toEqual([['alpha', false]])
    expect(mounted.text()).toContain(t('toast.allowOff', { server: 'alpha' }))
  })

  it('batches all visible workspaces through one write', async () => {
    const calls: unknown[][] = []
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {
        toggleWorkspaces: async (...args) => {
          calls.push(args)
          return { ok: true }
        },
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('row.allOn'))!.click()
    await waitFor(
      () => calls.length === 1
        && mounted.text().includes(t('toast.scopeBulk', { server: 'alpha', count: 3 })),
      'bulk toggle reported',
    )
    expect(calls).toEqual([['alpha', true, WS.map((workspace) => workspace.workspaceId)]])
    expect(mounted.text()).toContain(t('toast.scopeBulk', { server: 'alpha', count: 3 }))
  })


  it('restores the exact pre-batch values when undoing a mixed bulk toggle', async () => {
    const calls: unknown[][] = []
    const mounted = mountSection(
      {
        servers: [stdioServer('alpha')],
        overrides: overridesOf({ 'ws-a': ['alpha'] }),
      },
      {
        toggleWorkspaces: async (...args) => {
          calls.push(args)
          return { ok: true }
        },
        restoreScopeValues: async (entries) => {
          calls.push(['restore', entries.map((entry) => ({ ...entry }))])
          return { ok: true }
        },
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('row.allOn'))!.click()
    await waitFor(() => calls.length === 1, 'bulk write issued')
    expect(calls[0]).toEqual(['alpha', true, ['ws-a', 'ws-b', 'ws-c']])
    buttonByText(mounted.host, t('toast.undo'))!.click()
    await waitFor(
      () => calls.length === 2 && mounted.text().includes(t('toast.undone')),
      'undo write reported',
    )
    // ONE mutation carries the mixed pre-batch values: no half-restored
    // document is possible if a second write would have failed.
    expect(calls.slice(1)).toEqual([
      [
        'restore',
        [
          { workspaceId: 'ws-a', serverName: 'alpha', enabled: true },
          { workspaceId: 'ws-b', serverName: 'alpha', enabled: false },
          { workspaceId: 'ws-c', serverName: 'alpha', enabled: false },
        ],
      ],
    ])
    expect(mounted.text()).toContain(t('toast.undone'))
  })


  it('keeps a failed connection test visible and lets Retry run it again', async () => {
    let calls = 0
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {
        testServer: async () => {
          calls += 1
          return calls === 1
            ? { ok: false, code: 'timeout', error: 'timed out' }
            : { ok: true, toolCount: 2 }
        },
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('action.test'))!.click()
    await waitFor(() => detail.textContent?.includes(t('runtime.error.timeout')) === true, 'test timeout note')
    expect(detail.textContent).toContain(t('runtime.error.timeout'))
    buttonByText(detail, t('action.retry'))!.click()
    await waitFor(
      () => calls === 2 && detail.textContent?.includes(t('server.testNote', { count: 2 })) === true,
      'test retry note',
    )
    expect(calls).toBe(2)
    expect(detail.textContent).toContain(t('server.testNote', { count: 2 }))
  })

  it('forwards the advanced probe options to the test action', async () => {
    let seen: unknown
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {
        testServer: async (_name, probe) => {
          seen = probe
          return { ok: true, toolCount: 1 }
        },
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    const inputs = Array.from(detail.querySelectorAll<HTMLInputElement>('input[type="number"]'))
    expect(inputs).toHaveLength(3)
    setValue(inputs[0]!, '500')
    setValue(inputs[1]!, '3')
    setValue(inputs[2]!, '9')
    detail.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click()
    buttonByText(detail, t('action.test'))!.click()
    await flush()
    expect(seen).toEqual({ timeoutMs: 500, maxPages: 3, maxToolNames: 9, fresh: true })
  })

  it('keeps runtime actions available and discloses tools with aria-expanded', async () => {
    const calls: string[] = []
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {
        loadTools: async (name) => {
          calls.push(name)
          return {
            mode: 'definitions',
            tools: [
              { publicName: 'mcp__alpha__search', description: 'Search issues' },
              { publicName: 'mcp__alpha__read', description: 'Read an issue' },
            ],
            truncated: false,
            total: 2,
          }
        },
        testServer: async () => ({ ok: true, toolCount: 2 }),
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    const toolsButton = buttonByText(detail, t('tools.title'))!
    expect(toolsButton.getAttribute('aria-expanded')).toBe('false')
    toolsButton.click()
    await waitFor(
      () => toolsButton.getAttribute('aria-expanded') === 'true'
        && calls.includes('alpha')
        && detail.textContent?.includes('search') === true
        && detail.textContent?.includes('Search issues') === true,
      'tools loaded',
    )
    expect(toolsButton.getAttribute('aria-expanded')).toBe('true')
    expect(calls).toEqual(['alpha'])
    expect(detail.textContent).toContain('search')
    expect(detail.textContent).toContain('Search issues')
  })

  it('keeps a failed action visible and offers retry instead of auto-dismissing', async () => {
    const originalSet = window.setTimeout.bind(window)
    const timers: { handler: TimerHandler; delay: number; args: unknown[] }[] = []
    const setSpy = vi.spyOn(window, 'setTimeout').mockImplementation(((
      handler: TimerHandler,
      delay?: number,
      ...args: unknown[]
    ) => {
      timers.push({ handler, delay: Number(delay ?? 0), args })
      return originalSet(handler, delay, ...args)
    }) as typeof window.setTimeout)
    try {
      let attempts = 0
      const mounted = mountSection(
        { servers: [stdioServer('alpha')], overrides: {} },
        {
          removeServer: async () => {
            attempts += 1
            return { ok: false, reason: 'conflict' }
          },
        },
        { wsItems: WS, runtime: runtimeWith('alpha') },
      )
      await flush()
      const detail = await openServer(mounted, 'alpha')
      buttonByText(detail, t('server.remove'))!.click()
      await flush()
      const failureTimerBaseline = timers.length
      buttonByText(dialog(), t('server.removeAction'))!.click()
      await flush()
      expect(attempts).toBe(1)
      expect(mounted.text()).toContain(t('error.conflict'))
      // Run every positive-delay timer the failure action armed: a persistent
      // failure notice must survive its own timers firing.
      for (const timer of timers.slice(failureTimerBaseline).filter((entry) => entry.delay > 0)) {
        if (typeof timer.handler === 'function') timer.handler(...(timer.args as never[]))
      }
      await flush()
      expect(mounted.text()).toContain(t('error.conflict'))
      expect(buttonByText(mounted.host, t('action.retry'))).toBeDefined()
    } finally {
      setSpy.mockRestore()
    }
  })

  it('confirms removal with specific scope and credential consequences', async () => {
    const mounted = mountSection(
      {
        servers: [stdioServer('alpha', ['TOKEN']), stdioServer('beta')],
        overrides: overridesOf({ 'ws-a': ['alpha'], 'ws-b': ['alpha'] }),
      },
      {},
      { wsItems: WS, credentials: { TOKEN: view(true) }, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('server.remove'))!.click()
    await flush()
    const text = dialog().textContent ?? ''
    expect(text).toContain(t('server.removeTitle', { name: 'alpha' }))
    expect(text).toContain(t('server.removeBody', { count: 2, refs: 'TOKEN' }))
    const cancel = buttonByText(dialog(), t('server.keep'))!
    cancel.click()
    await flush()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })


  it('focuses the safe action and closes the confirmation on Escape', async () => {
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {},
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('server.remove'))!.click()
    await flush()
    expect((document.activeElement?.textContent ?? '').includes(t('server.keep'))).toBe(true)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flush()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('warns that a cleared credential is shared with other servers', async () => {
    const calls: string[] = []
    const mounted = mountSection(
      { servers: [stdioServer('alpha', ['TOKEN']), stdioServer('beta', ['TOKEN'])], overrides: {} },
      {
        unsetCredential: async (ref) => {
          calls.push(ref)
          return { ok: true }
        },
      },
      { wsItems: WS, credentials: { TOKEN: view(true) }, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('server.clearCredential'))!.click()
    await flush()
    const text = dialog().textContent ?? ''
    expect(text).toContain(t('server.clearConfirmTitle', { ref: 'TOKEN' }))
    expect(text).toContain('beta')
    buttonByText(dialog(), t('server.clearConfirmAction'))!.click()
    await waitFor(
      () => calls.length === 1 && mounted.text().includes(t('toast.cleared', { ref: 'TOKEN' })),
      'credential cleared notice',
    )
    expect(calls).toEqual(['TOKEN'])
    expect(mounted.text()).toContain(t('toast.cleared', { ref: 'TOKEN' }))
  })
})

describe('workspaces view', () => {
  it('filters batch targets, skips disabled matches and undoes only the mixed selection', async () => {
    const toggle = vi.fn(async () => ({ ok: true as const }))
    const restore = vi.fn(async () => ({ ok: true as const }))
    const mounted = mountSection(
      {
        servers: ['db-one', 'db-two', 'db-paused', 'api', 'docs'].map((name) => stdioServer(name)),
        overrides: overridesOf({ 'ws-a': ['db-one', 'db-paused', 'api'] }),
        disabled: { 'db-paused': true },
      },
      { toggleWorkspaceServers: toggle, restoreScopeValues: restore },
      { wsItems: WS, runtime: { phase: 'unavailable', servers: {} } },
    )
    await flush()
    await openWorkspacesTab(mounted)
    mounted.host.querySelector<HTMLElement>('[data-workspace="ws-a"] button')!.click()
    await flush()
    const detail = mounted.host.querySelector<HTMLElement>('[data-mcp-workspace-detail]')!
    const search = detail.querySelector<HTMLInputElement>('input[type=search]')!
    setValue(search, 'no-match')
    await flush()
    expect(detail.textContent).toContain(t('list.emptyFiltered'))
    expect(buttonByText(detail, t('row.allOnShown', { count: 0 }))!.disabled).toBe(true)
    setValue(search, ' DB- ')
    await flush()
    expect(detail.textContent).toContain(t('server.statusUnavailable'))
    expect(detail.querySelectorAll('input[role=switch]')).toHaveLength(3)
    expect(detail.querySelectorAll('input[role=switch]:disabled')).toHaveLength(1)
    buttonByText(detail, t('row.allOffShown', { count: 2 }))!.click()
    await flush()
    expect(toggle).toHaveBeenCalledExactlyOnceWith('ws-a', ['db-one', 'db-two'], false)
    buttonByText(mounted.host, t('toast.undo'))!.click()
    await flush()
    expect(restore).toHaveBeenCalledExactlyOnceWith([
      { workspaceId: 'ws-a', serverName: 'db-one', enabled: true },
      { workspaceId: 'ws-a', serverName: 'db-two', enabled: false },
    ])
    buttonByText(detail, t('workspace.back'))!.click()
    await flush()
    expect(mounted.host.querySelector('[data-mcp-workspace-detail]')).toBeNull()
  })

  it.each([true, false])('offers Add in an empty workspace only when writable=%s', async (writable) => {
    const mounted = mountSection({ servers: [], overrides: {} }, {}, { wsItems: WS, writable })
    await flush()
    await openWorkspacesTab(mounted)
    mounted.host.querySelector<HTMLElement>('[data-workspace="ws-a"] button')!.click()
    await flush()
    const detail = mounted.host.querySelector('[data-mcp-workspace-detail]')!
    expect(detail.textContent).toContain(t('workspace.noServers'))
    const add = buttonByText(detail, t('add.add'))
    expect(Boolean(add)).toBe(writable)
    if (add) {
      add.click()
      await flush()
      expect(mounted.text()).toContain(t('editor.backTo', { target: 'alpha' }))
    }
  })

  it('lists workspaces and toggles one server from the workspace detail', async () => {
    const calls: unknown[][] = []
    const mounted = mountSection(
      { servers: [stdioServer('alpha'), stdioServer('beta')], overrides: {} },
      {
        toggleWorkspace: async (...args) => {
          calls.push(args)
          return { ok: true }
        },
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    await openWorkspacesTab(mounted)
    expect(mounted.host.querySelector('[data-workspace="ws-a"]')).not.toBeNull()
    mounted.host.querySelector<HTMLElement>('[data-workspace="ws-a"] button')!.click()
    await flush()
    const detail = mounted.host.querySelector('[data-mcp-workspace-detail="ws-a"]')!
    const switchInput = detail.querySelector<HTMLInputElement>('input[aria-label="alpha: alpha"]')!
    switchInput.click()
    await flush()
    expect(calls).toEqual([['ws-a', 'alpha', true]])
  })

  it('batches every eligible server for one workspace through one write', async () => {
    const calls: unknown[][] = []
    const mounted = mountSection(
      { servers: [stdioServer('alpha'), stdioServer('beta'), stdioServer('gamma')], overrides: { 'ws-b': { gamma: true } } },
      {
        toggleWorkspaceServers: async (...args) => {
          calls.push(args)
          return { ok: true }
        },
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    await openWorkspacesTab(mounted)
    mounted.host.querySelector<HTMLElement>('[data-workspace="ws-a"] button')!.click()
    await flush()
    const detail = mounted.host.querySelector('[data-mcp-workspace-detail="ws-a"]')!
    buttonByText(detail, t('row.allOn'))!.click()
    await flush()
    expect(calls).toEqual([['ws-a', ['alpha', 'beta', 'gamma'], true]])
    expect(mounted.text()).toContain(t('toast.workspaceBulk', { count: 3, workspace: 'alpha' }))
  })
})

describe('degraded and read-only states', () => {
  it('renders the workspace-list loading and error phases', async () => {
    const loading = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {},
      { wsState: 'loading', wsPhase: 'pending' },
    )
    await flush()
    await openServer(loading, 'alpha')
    expect(loading.text()).toContain(t('workspaces.loading'))
    loading.unmount()
    const error = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {},
      { wsState: 'error' },
    )
    await flush()
    await openServer(error, 'alpha')
    expect(error.text()).toContain(t('workspaces.error'))
  })


  it('falls back to the list when the open workspace disappears externally', async () => {
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: overridesOf({ 'ws-a': ['alpha'] }) },
      {},
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    await openWorkspacesTab(mounted)
    mounted.host.querySelector<HTMLElement>('[data-workspace="ws-a"] button')!.click()
    await flush()
    expect(mounted.host.querySelector('[data-mcp-workspace-detail="ws-a"]')).not.toBeNull()
    mounted.live.wsItems = WS.filter((workspace) => workspace.workspaceId !== 'ws-a')
    mounted.rerender()
    await waitFor(
      () => mounted.host.querySelector('[data-mcp-workspace-detail]') === null
        && mounted.host.querySelector('[data-workspace="ws-b"]') !== null,
      'workspace fallback rendered',
    )
    expect(mounted.host.querySelector('[data-mcp-workspace-detail]')).toBeNull()
    expect(mounted.host.querySelector('[data-workspace="ws-b"]')).not.toBeNull()
    expect(mounted.live.doc.overrides).toEqual(overridesOf({ 'ws-a': ['alpha'] }))
  })

  it('hides write affordances and disables switches when the document is read-only', async () => {
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: overridesOf({ 'ws-a': ['alpha'] }) },
      {},
      { writable: false, wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    expect(buttonByText(mounted.host, t('add.add'))).toBeUndefined()
    expect(mounted.text()).toContain(t('state.readonly'))
    await openServer(mounted, 'alpha')
    const swaps = Array.from(mounted.host.querySelectorAll<HTMLInputElement>('input[role="switch"]'))
    expect(swaps.length).toBeGreaterThan(0)
    expect(swaps.every((input) => input.disabled)).toBe(true)
    expect(buttonByText(mounted.host, t('server.remove'))).toBeUndefined()
  })
})

describe('fix-round regressions', () => {
  it('renders a wire "unknown" state as status unknown, never as not started', async () => {
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {},
      {
        wsItems: WS,
        runtime: {
          phase: 'ready',
          servers: {
            alpha: { name: 'alpha', phase: 'unknown', configured: true, attempts: 0, maxAttempts: 10, toolCount: 0 },
          },
        },
      },
    )
    await flush()
    const row = serverRow(mounted, 'alpha')
    expect(row.textContent).toContain(t('status.unknown'))
    // The retired wording ("Not started") must never come back: it claims a
    // state the host never reported.
    expect(row.textContent).not.toContain('Not started')
  })

  it('keeps the hook order across document status changes', async () => {
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {},
      { wsItems: WS, docStatus: 'loading' },
    )
    await flush()
    expect(mounted.text()).toContain(t('state.loading'))
    mounted.live.docStatus = 'ready'
    mounted.rerender()
    await flush()
    expect(serverRow(mounted, 'alpha')).not.toBeNull()
    mounted.live.docStatus = 'unavailable'
    mounted.rerender()
    await flush()
    expect(mounted.text()).toContain(t('state.unavailable'))
    mounted.live.docStatus = 'ready'
    mounted.rerender()
    await flush()
    expect(serverRow(mounted, 'alpha')).not.toBeNull()
  })

  it('rolls the availability switch back and offers Retry when the write fails', async () => {
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      { setServerEnabled: CONFLICT },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    const allow = detail.querySelector<HTMLInputElement>('input[aria-label="' + t('server.allowedLabel') + '"]')!
    expect(allow.checked).toBe(true)
    allow.click()
    await waitFor(
      () => allow.checked === true
        && mounted.text().includes(t('error.conflict'))
        && buttonByText(mounted.host, t('action.retry')) !== undefined,
      'availability rollback and retry',
    )
    expect(allow.checked).toBe(true)
    expect(mounted.text()).toContain(t('error.conflict'))
    expect(buttonByText(mounted.host, t('action.retry'))).toBeDefined()
  })


  it('keeps the workspace filter reachable when the list shrinks under the threshold', async () => {
    const many = Array.from({ length: 6 }, (_, index) => ({
      workspaceId: 'ws-' + index,
      title: 'w' + index,
      path: '/w' + index,
    }))
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {},
      { wsItems: many, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    const search = detail.querySelector<HTMLInputElement>('input[aria-label="' + t('wsFilter.placeholder') + '"]')!
    setValue(search, 'w1')
    await flush()
    mounted.live.wsItems = many.slice(0, 1)
    mounted.rerender()
    await flush()
    // A query still narrows the rows, so its input must still be there to clear.
    expect(
      mounted.host.querySelector<HTMLInputElement>('input[aria-label="' + t('wsFilter.placeholder') + '"]'),
    ).not.toBeNull()
  })


  it('never restores an override for a workspace that vanished before Undo', async () => {
    const restores: { workspaceId: string; serverName: string; enabled: boolean }[][] = []
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {
        toggleWorkspaces: async () => ({ ok: true }),
        restoreScopeValues: async (entries) => {
          restores.push(entries.map((entry) => ({ ...entry })))
          return { ok: true }
        },
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('row.allOn'))!.click()
    await waitFor(() => mounted.text().includes(t('toast.undo')), 'batch toast')
    // gamma disappears (another tab) before the Undo lands.
    mounted.live.wsItems = WS.slice(0, 2)
    mounted.rerender()
    await waitFor(
      () => mounted.host.querySelector(
        'input[aria-label="' + t('server.workspacesTitle') + ': gamma"]',
      ) === null && mounted.text().includes(t('toast.undo')),
      'gamma workspace row removed while the Undo toast survives',
    )
    buttonByText(mounted.host, t('toast.undo'))!.click()
    await waitFor(() => restores.length === 1, 'undo write issued')
    expect(restores[0]!.map((entry) => entry.workspaceId)).toEqual(['ws-a', 'ws-b'])
  })


  it('fills the command line from the clipboard', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: async () => 'npx -y @some/mcp --flag' },
    })
    try {
      const mounted = mountSection({ servers: [], overrides: {} })
      await flush()
      buttonByText(mounted.host, t('add.add'))!.click()
      await flush()
      buttonByText(mounted.host, t('add.pasteCommand'))!.click()
      await waitFor(
        () => (document.getElementById('mcp-scope-editor-command') as HTMLInputElement).value === 'npx',
        'pasted command filled',
      )
      expect((document.getElementById('mcp-scope-editor-command') as HTMLInputElement).value).toBe('npx')
      // "npx -y @some/mcp --flag" → command "npx" + three arguments.
      expect(mounted.text()).toContain(t('paste.argsImported', { count: 3 }))
    } finally {
      if (descriptor === undefined) delete (navigator as unknown as { clipboard?: unknown }).clipboard
      else Object.defineProperty(navigator, 'clipboard', descriptor)
    }
  })

  it('copies a reference-only server JSON payload', async () => {
    let copied = ''
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => { copied = text } },
    })
    try {
      const mounted = mountSection(
        { servers: [stdioServer('alpha', ['TOKEN'])], overrides: {} },
        {},
        { wsItems: WS, runtime: runtimeWith('alpha') },
      )
      await flush()
      const detail = await openServer(mounted, 'alpha')
      buttonByText(detail, t('server.copyJson'))!.click()
      await waitFor(() => copied.includes('"envKeys"'), 'copied server JSON')
      expect(copied).toContain('"envKeys"')
      expect(copied).toContain('TOKEN')
      // The payload is the definition only: no credential value ever rides it.
      expect(copied).not.toContain('supersecret')
    } finally {
      if (descriptor === undefined) delete (navigator as unknown as { clipboard?: unknown }).clipboard
      else Object.defineProperty(navigator, 'clipboard', descriptor)
    }
  })

  it('excludes a globally disabled server from the workspace batch', async () => {
    const calls: unknown[][] = []
    const mounted = mountSection(
      {
        servers: [stdioServer('alpha'), stdioServer('beta')],
        overrides: { 'ws-a': { beta: true } },
        disabled: { beta: true },
      },
      {
        toggleWorkspaceServers: async (...args) => {
          calls.push(args)
          return { ok: true }
        },
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    await openWorkspacesTab(mounted)
    mounted.host.querySelector<HTMLElement>('[data-workspace="ws-a"] button')!.click()
    await flush()
    const workspaceDetail = mounted.host.querySelector('[data-mcp-workspace-detail="ws-a"]')!
    buttonByText(workspaceDetail, t('row.allOn'))!.click()
    await flush()
    // beta is globally disabled, so its switch is inert and the batch skips it.
    expect(calls[0]).toEqual(['ws-a', ['alpha'], true])
  })

  it('stays silent when every row of a failed batch was superseded', async () => {
    let failBatch!: (outcome: SaveOutcome) => void
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {
        toggleWorkspaces: () =>
          new Promise((resolve) => {
            failBatch = resolve
          }),
        toggleWorkspace: async () => ({ ok: true }),
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('row.allOn'))!.click()
    await flush()
    const scopeSwitch = (title: string): HTMLInputElement =>
      mounted.host.querySelector<HTMLInputElement>(
        'input[aria-label="' + t('server.workspacesTitle') + ': ' + title + '"]',
      )!
    // Every row gets a newer click pair, so no row still belongs to the batch.
    for (const workspace of WS) {
      scopeSwitch(workspace.title).click()
      await flush()
      scopeSwitch(workspace.title).click()
      await flush()
    }
    failBatch({ ok: false, reason: 'conflict' })
    await flush()
    // The batch's intent is gone: a banner here would only offer a Retry that
    // replays the stale targets over the user's newer choices.
    expect(mounted.text()).not.toContain(t('error.conflict'))
    expect(buttonByText(mounted.host, t('action.retry'))).toBeUndefined()
    expect(scopeSwitch(WS[0]!.title).checked).toBe(true)
    expect(scopeSwitch(WS[1]!.title).checked).toBe(true)
    expect(scopeSwitch(WS[2]!.title).checked).toBe(true)
  })

  it('names the editor back control after the surface it returns to', async () => {
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: { 'ws-b': { alpha: true } } },
      {},
      { wsItems: WS },
    )
    await flush()
    await openWorkspacesTab(mounted)
    mounted.host.querySelector<HTMLElement>('[data-workspace="ws-b"] button')!.click()
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    const back = buttonByText(mounted.host, t('editor.backTo', { target: 'beta' }))
    expect(back).toBeDefined()
    back!.click()
    await flush()
    expect(mounted.host.querySelector('[data-mcp-workspace-detail="ws-b"]')).not.toBeNull()
  })

  it('counts the removal confirmation over the live workspace list', async () => {
    const mounted = mountSection(
      {
        servers: [stdioServer('alpha')],
        overrides: { 'ws-a': { alpha: true }, 'ws-gone': { alpha: true } },
      },
      {},
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('server.remove'))!.click()
    await flush()
    // The stored row for a deleted workspace must not inflate the promise.
    expect(dialog().textContent).toContain(t('server.removeBodyNoRefs', { count: 1 }))
  })

  it('copies a machine-readable diagnostic payload', async () => {
    let copied = ''
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied = text
        },
      },
    })
    try {
      const mounted = mountSection(
        { servers: [stdioServer('alpha')], overrides: {} },
        {},
        {
          wsItems: WS,
          runtime: {
            phase: 'ready',
            servers: {
              alpha: {
                name: 'alpha',
                phase: 'failed',
                configured: true,
                attempts: 3,
                maxAttempts: 10,
                toolCount: 0,
                error: { code: 'timeout' },
              },
            },
          },
        },
      )
      await flush()
      const detail = await openServer(mounted, 'alpha')
      buttonByText(detail, t('server.copyDiagnostic'))!.click()
      await waitFor(() => copied !== '', 'copied diagnostic JSON')
      expect(JSON.parse(copied)).toMatchObject({
        server: 'alpha',
        transport: 'stdio',
        state: 'failed',
        code: 'timeout',
        attempts: 3,
        maxAttempts: 10,
      })
    } finally {
      if (descriptor === undefined) delete (navigator as unknown as { clipboard?: unknown }).clipboard
      else Object.defineProperty(navigator, 'clipboard', descriptor)
    }
  })

  it('uses the workspace wording for an empty workspace filter', async () => {
    const many = Array.from({ length: 5 }, (_, index) => ({
      workspaceId: 'ws-' + index,
      title: 'w' + index,
      path: '/w' + index,
    }))
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {},
      { wsItems: many },
    )
    await flush()
    await openWorkspacesTab(mounted)
    const search = mounted.host.querySelector<HTMLInputElement>(
      'input[aria-label="' + t('wsFilter.placeholder') + '"]',
    )!
    setValue(search, 'zzz')
    await flush()
    expect(mounted.text()).toContain(t('empty.workspacesFiltered'))
    expect(mounted.text()).not.toContain(t('list.emptyFiltered'))
  })

  it('reads a missing runtime view as unknown, never as stopped', async () => {
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {},
      { wsItems: WS, runtime: { phase: 'ready', servers: {} } },
    )
    await flush()
    const row = serverRow(mounted, 'alpha')
    expect(row.textContent).toContain(t('status.unknown'))
    expect(row.textContent).not.toContain(t('status.stopped'))
  })

  it('reports an Undo whose workspaces all disappeared', async () => {
    const restores: unknown[] = []
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {
        toggleWorkspaces: async () => ({ ok: true }),
        restoreScopeValues: async (entries) => {
          restores.push(entries)
          return { ok: true }
        },
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('row.allOn'))!.click()
    await flush()
    mounted.live.wsItems = []
    mounted.rerender()
    await flush()
    buttonByText(mounted.host, t('toast.undo'))!.click()
    await flush()
    expect(restores).toHaveLength(0)
    expect(mounted.text()).toContain(t('toast.undoNothing'))
  })

})


describe('server detail: actions and authorization (wire v2)', () => {
  const httpAuthServer = () => ({
    serverName: 'remote',
    transport: 'streamable-http' as const,
    url: 'https://example.test/mcp',
    oauth: {},
  })
  const runtimeWithView = (name: string, extra: Record<string, unknown> = {}) => ({
    phase: 'ready' as const,
    servers: { [name]: liveView(name, { toolCount: 0, ...extra }) },
  })

  it('offers Restart beside Connect/Test and single-flights it', async () => {
    // The store owns the single-flight lane now: two clicks in the same tick
    // join the SENT session instead of delivering a second host action.
    const posts: string[] = []
    let releaseAction!: (response: Response) => void
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        const url = String(input)
        if (url === RUNTIME_STATUS_PATH) {
          return json({ ok: true, value: { v: 1, at: 1, servers: [liveView('alpha', { toolCount: 0 })] } })
        }
        if (url === RUNTIME_ACTION_PATH) {
          posts.push(url)
          return new Promise<Response>((resolve) => {
            releaseAction = resolve
          })
        }
        return json({ error: 'not_found' }, 404)
      },
    })
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {},
      { wsItems: WS, runtimeStore: store },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    const restart = buttonByText(detail, t('action.restart'))!
    expect(restart).toBeDefined()
    expect(buttonByText(detail, t('action.disconnect'))).toBeDefined()
    expect(buttonByText(detail, t('action.test'))).toBeDefined()
    restart.click()
    restart.click()
    await flush()
    // ONE action per click burst: the host owns cleanup/serialization.
    expect(posts).toHaveLength(1)
    expect(mounted.text()).toContain(t('action.restarting'))
    releaseAction(json({ ok: true, value: { name: 'alpha', phase: 'connecting' } }))
    await waitFor(
      () => buttonByText(mounted.host, t('action.restart'))?.disabled === false,
      'restart action settled',
    )
    expect(buttonByText(mounted.host, t('action.restart'))!.disabled).toBe(false)
    store.dispose()
  })

  it('disables Connect while the server waits for authorization', async () => {
    const mounted = mountSection(
      { servers: [httpAuthServer()], overrides: {} },
      {},
      {
        wsItems: WS,
        runtime: runtimeWithView('remote', { phase: 'waiting-authorization', authReason: 'missing' }),
      },
    )
    await flush()
    const detail = await openServer(mounted, 'remote')
    const connect = buttonByText(detail, t('action.connect'))!
    expect(connect.disabled).toBe(true)
    expect(buttonByText(detail, t('action.test'))!.disabled).toBe(true)
    expect(detail.textContent).toContain(t('auth.reason.missing'))
    expect(detail.textContent).toContain(t('auth.status.waiting'))
  })

  it('renders the five authorization reasons', async () => {
    for (const reason of ['missing', 'expired', 'binding', 'rejected', 'scope'] as const) {
      const mounted = mountSection(
        { servers: [httpAuthServer()], overrides: {} },
        {},
        {
          wsItems: WS,
          runtime: runtimeWithView('remote', { phase: 'waiting-authorization', authReason: reason }),
        },
      )
      await flush()
      const detail = await openServer(mounted, 'remote')
      expect(detail.textContent, reason).toContain(t(('auth.reason.' + reason) as Parameters<typeof t>[0]))
      mounted.unmount()
    }
  })

  it('renders the attempt phases: authorizing with Cancel, authorized with Sign out', async () => {
    const cancelAuthorization = vi.fn(async () => {})
    const signOutServer = vi.fn(async () => {})
    const authorizing = mountSection(
      { servers: [httpAuthServer()], overrides: {} },
      { cancelAuthorization },
      {
        wsItems: WS,
        runtime: runtimeWithView('remote', {
          phase: 'waiting-authorization',
          authorization: { id: 'attempt-1', phase: 'waiting-browser', authorizationUrl: 'https://auth.example/start' },
        }),
      },
    )
    await flush()
    let detail = await openServer(authorizing, 'remote')
    expect(detail.textContent).toContain(t('auth.status.authorizing'))
    expect(detail.textContent).toContain('https://auth.example/start')
    buttonByText(detail, t('auth.cancel'))!.click()
    await flush()
    expect(cancelAuthorization).toHaveBeenCalledExactlyOnceWith('remote', 'attempt-1')
    authorizing.unmount()

    const authorized = mountSection(
      { servers: [httpAuthServer()], overrides: {} },
      { signOutServer },
      {
        wsItems: WS,
        runtime: runtimeWithView('remote', {
          phase: 'connected',
          authorization: { id: 'attempt-2', phase: 'authorized' },
        }),
      },
    )
    await flush()
    detail = await openServer(authorized, 'remote')
    expect(detail.textContent).toContain(t('auth.status.connected'))
    expect(buttonByText(detail, t('auth.authorizeAgain'))).toBeDefined()
    expect(buttonByText(detail, t('auth.signOut'))).toBeDefined()
    // Sign-out is destructive and asks first.
    buttonByText(detail, t('auth.signOut'))!.click()
    await flush()
    expect(dialog().textContent).toContain(t('auth.signOutConfirm'))
    expect(signOutServer).not.toHaveBeenCalled()
    buttonByText(dialog(), t('action.cancel'))!.click()
    await flush()
    expect(signOutServer).not.toHaveBeenCalled()
    buttonByText(detail, t('auth.signOut'))!.click()
    await flush()
    buttonByText(dialog(), t('auth.signOut'))!.click()
    await flush()
    expect(signOutServer).toHaveBeenCalledExactlyOnceWith('remote')
  })

  it.each(['navigate', 'closed', 'no-url', 'failed'])('isolates the authorization popup and handles %s', async (outcome) => {
    const url = 'https://auth.example/consent'
    const popup = { opener: window as Window | null, location: { href: '' }, close: vi.fn() }
    if (outcome === 'closed') Object.freeze(popup.location)
    const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)
    try {
      const mounted = mountSection(
        { servers: [httpAuthServer()], overrides: {} },
        {
          authorizeServer: async (name) => {
            if (outcome === 'failed') throw new Error('authorization failed')
            if (outcome === 'no-url') return { name, phase: 'connected' }
            return {
              name, phase: 'waiting-authorization',
              authorization: { id: 'attempt', phase: 'waiting-browser', authorizationUrl: url },
            }
          },
        },
        { runtime: runtimeWithView('remote', { phase: 'waiting-authorization', authReason: 'missing' }) },
      )
      await flush()
      const detail = await openServer(mounted, 'remote')
      buttonByText(detail, t('auth.authorize'))!.click()
      // The user gesture must open a blank window and detach the opener synchronously.
      expect(open).toHaveBeenCalledExactlyOnceWith('', '_blank')
      expect(popup.opener).toBeNull()
      if (outcome === 'failed' || outcome === 'no-url') {
        await waitFor(
          () => popup.close.mock.calls.length === 1 && !mounted.text().includes(url),
          'authorization popup closed without a URL',
        )
      } else {
        await waitFor(
          () => mounted.text().includes(url)
            && popup.location.href === (outcome === 'navigate' ? url : ''),
          'authorization result applied',
        )
      }
      expect(popup.location.href).toBe(outcome === 'navigate' ? url : '')
      if (outcome === 'failed' || outcome === 'no-url') {
        expect(popup.close).toHaveBeenCalledOnce()
        expect(mounted.text()).not.toContain(url)
      } else {
        expect(popup.close).not.toHaveBeenCalled()
        expect(mounted.text()).toContain(url)
      }
    } finally {
      open.mockRestore()
    }
  })

  it('falls back to a copyable authorization URL when the popup is blocked', async () => {
    const originalOpen = window.open
    const authorizeCalls: string[] = []
    window.open = (() => null) as typeof window.open
    try {
      const mounted = mountSection(
        { servers: [httpAuthServer()], overrides: {} },
        {
          authorizeServer: async (name) => {
            authorizeCalls.push(name)
            return {
              name,
              phase: 'waiting-authorization',
              authorization: {
                id: 'attempt-1',
                phase: 'waiting-browser',
                authorizationUrl: 'https://auth.example/consent',
              },
            }
          },
        },
        {
          wsItems: WS,
          runtime: runtimeWithView('remote', { phase: 'waiting-authorization', authReason: 'missing' }),
        },
      )
      await flush()
      const detail = await openServer(mounted, 'remote')
      buttonByText(detail, t('auth.authorize'))!.click()
      await waitFor(
        () => authorizeCalls.length === 1
          && mounted.text().includes(t('auth.popupBlocked'))
          && mounted.text().includes('https://auth.example/consent'),
        'blocked popup fallback rendered',
      )
      expect(authorizeCalls).toEqual(['remote'])
      // Popup blocking is the NORMAL path, not an error: the URL must render.
      expect(mounted.text()).toContain(t('auth.popupBlocked'))
      expect(mounted.text()).toContain('https://auth.example/consent')
    } finally {
      window.open = originalOpen
    }
  })

  it('shows the on-demand catalog count and no per-tool table', async () => {
    const server = { ...stdioServer('alpha'), toolLoading: 'on-demand' as const }
    const mounted = mountSection(
      { servers: [server], overrides: {} },
      {
        loadTools: async () => ({ mode: 'catalog', tools: [], truncated: false, total: 5 }),
      },
      { wsItems: WS, runtime: runtimeWithView('alpha', { toolCount: 5 }) },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    expect(detail.textContent).toContain(t('status.catalogTools', { count: 5 }))
    buttonByText(detail, t('tools.title'))!.click()
    await waitFor(
      () => detail.textContent?.includes(t('server.catalogCount', { count: 5 })) === true,
      'catalog count rendered',
    )
    expect(detail.textContent).toContain(t('server.catalogCount', { count: 5 }))
    expect(detail.textContent).toContain(t('server.catalogCountHint'))
    // Definitions never cross the wire for an on-demand server: no table.
    expect(detail.querySelector('.' + 'mcpScope_toolList')).toBeNull()
  })

  it('shows the conflict tag, notice and localized fixed code', async () => {
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {},
      {
        wsItems: WS,
        runtime: runtimeWithView('alpha', { phase: 'failed', error: { code: 'conflict' } }),
      },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    expect(detail.textContent).toContain(t('server.conflictTag'))
    expect(detail.textContent).toContain(t('server.conflictNotice'))
    expect(detail.textContent).toContain(t('runtime.error.conflict'))
    expect(detail.textContent).not.toContain('conflict-message-prose')
  })

  it('renders a retained configured:false row as a non-interactive cleanup row', async () => {
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {},
      {
        wsItems: WS,
        runtime: {
          phase: 'ready',
          servers: {
            alpha: liveView('alpha', { toolCount: 0 }),
            ghost: liveView('ghost', {
              toolCount: 0,
              phase: 'failed',
              configured: false,
              error: { code: 'cleanup' },
            }),
          },
        },
      },
    )
    await flush()
    const retained = mounted.host.querySelector<HTMLElement>('[data-server-retained="ghost"]')
    expect(retained).not.toBeNull()
    expect(retained!.textContent).toContain(t('server.cleanupTag'))
    // It is not a detail entry: the server left the document.
    expect(retained!.querySelector('button')).toBeNull()
    expect(mounted.host.querySelector('[data-server="ghost"]')).toBeNull()
  })
})

describe('servers list: attention and on-demand (wire v2)', () => {
  it('keeps waiting-authorization, waiting-credentials and failed in the attention filter', async () => {
    const mounted = mountSection(
      { servers: [stdioServer('alpha'), stdioServer('beta'), stdioServer('gamma'), stdioServer('delta')], overrides: {} },
      {},
      {
        wsItems: WS,
        runtime: {
          phase: 'ready',
          servers: {
            alpha: { name: 'alpha', phase: 'waiting-authorization', configured: true, attempts: 0, maxAttempts: 10, toolCount: 0, authReason: 'missing' },
            beta: { name: 'beta', phase: 'waiting-credentials', configured: true, attempts: 0, maxAttempts: 10, toolCount: 0 },
            gamma: { name: 'gamma', phase: 'failed', configured: true, attempts: 2, maxAttempts: 3, toolCount: 0, error: { code: 'gave-up' } },
            delta: { name: 'delta', phase: 'connected', configured: true, attempts: 0, maxAttempts: 10, toolCount: 1 },
          },
        },
      },
    )
    await flush()
    const attention = buttonsOf(mounted.host).find((button) => button.textContent === t('filter.attention'))!
    attention.click()
    await flush()
    for (const name of ['alpha', 'beta', 'gamma']) {
      expect(mounted.host.querySelector('[data-server="' + name + '"]'), name).not.toBeNull()
    }
    expect(mounted.host.querySelector('[data-server="delta"]')).toBeNull()
  })

  it('labels an on-demand server count as catalog tools', async () => {
    const mounted = mountSection(
      { servers: [{ ...stdioServer('alpha'), toolLoading: 'on-demand' as const }], overrides: {} },
      {},
      {
        wsItems: WS,
        runtime: {
          phase: 'ready',
          servers: {
            alpha: { name: 'alpha', phase: 'connected', configured: true, attempts: 0, maxAttempts: 10, toolCount: 4 },
          },
        },
      },
    )
    await flush()
    const row = serverRow(mounted, 'alpha')
    expect(row.textContent).toContain(t('status.catalogTools', { count: 4 }))
    expect(row.textContent).not.toContain(t('status.tools', { count: 4 }))
  })
})

describe('polling backoff (wire v2)', () => {
  it('backs off to the 30s frame after a failed pass', async () => {
    const originalSet = window.setTimeout.bind(window)
    const timers: number[] = []
    const setSpy = vi.spyOn(window, 'setTimeout').mockImplementation(((
      handler: TimerHandler,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (Number(delay) === 30_000) timers.push(Number(delay))
      return originalSet(handler, delay, ...args)
    }) as typeof window.setTimeout)
    try {
      const mounted = mountSection(
        { servers: [stdioServer('alpha')], overrides: {} },
        {},
        { wsItems: WS, runtime: { phase: 'error', servers: {} } },
      )
      await flush()
      expect(timers).toContain(30_000)
      mounted.unmount()
    } finally {
      setSpy.mockRestore()
    }
  })
})

const REPAINT_WS = [
  { workspaceId: 'ws-1', title: 'tmp', path: '/tmp' },
  { workspaceId: 'ws-2', title: 'daily', path: '/daily' },
  { workspaceId: 'ws-3', title: 'quant', path: '/quant' },
  { workspaceId: 'ws-4', title: 'perf', path: '/perf' },
  { workspaceId: 'ws-5', title: 'literature', path: '/lit' },
]

describe('section repaint discipline', () => {
  it('diffs a settings commit in place: no node is added or removed', async () => {
    const mounted = mountHarnessSection({
      doc: { servers: [stdioServer('alpha'), stdioServer('beta')], overrides: {} },
      wsItems: REPAINT_WS,
      runtime: { phase: 'ready', servers: {} },
    })
    await flush()
    // Open the server detail so the largest subtree (workspace switches) is on
    // screen; the commit then changes one switch and nothing else.
    mounted.host.querySelector<HTMLElement>('[data-server="alpha"] button')!.click()
    await waitFor(
      () => mounted.host.querySelectorAll('.' + styles.scopeRow).length === 5,
      'the workspace switches rendered',
    )
    const switches = mounted.host.querySelectorAll('.' + styles.scopeRow).length
    expect(switches).toBe(5)
    const counts = { added: 0, removed: 0 }
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        counts.added += record.addedNodes.length
        counts.removed += record.removedNodes.length
      }
    })
    observer.observe(mounted.host, { childList: true, subtree: true, attributes: true, characterData: true })
    // ONE settings commit: a workspace enable plus a revision bump.
    mounted.commitDoc({
      ...mounted.live.doc,
      overrides: overridesOf({ 'ws-1': ['alpha'] }),
    })
    await waitFor(
      () => mounted.host.querySelector<HTMLInputElement>(
        'input[aria-label="' + t('server.workspacesTitle') + ': tmp"]',
      )?.checked === true,
      'the committed workspace switch checked',
    )
    observer.disconnect()
    expect(counts).toEqual({ added: 0, removed: 0 })
    expect(
      mounted.host.querySelector<HTMLInputElement>(
        'input[aria-label="' + t('server.workspacesTitle') + ': tmp"]',
      )!.checked,
    ).toBe(true)
  })
})

const hostTr = t as unknown as SectionT

const hostDoc: McpScopeDoc = {
  servers: [{ serverName: 'official', transport: 'stdio', command: 'node' }],
  overrides: {},
  disabled: {},
}

const hostView = (patch: Partial<HostFleetView> = {}): HostFleetView => ({
  v: 1,
  at: 1,
  available: true,
  servers: [
    { name: 'official', configured: true, phase: 'connected', toolCount: 3 },
    { name: 'retained', configured: false, phase: 'failed', error: { code: 'cleanup' } },
  ],
  truncated: false,
  total: 2,
  ...patch,
})

describe('HostListView', () => {
  it('renders read-only rows with the global/retained/conflict tags and no action button', () => {
    const markup = renderToStaticMarkup(<HostListView t={hostTr} host={hostView()} doc={hostDoc} />)
    expect(markup).toContain('official')
    expect(markup).toContain('retained')
    expect(markup).toContain(t('host.globalTag'))
    expect(markup).toContain(t('host.retainedTag'))
    expect(markup).toContain(t('host.nameConflict'))
    expect(markup).toContain(styles.hostRowBody)
    expect(markup).not.toContain('<button')
  })

  it('renders the empty state and the truncation line', () => {
    const empty = renderToStaticMarkup(<HostListView t={hostTr} host={hostView({ servers: [], total: 0 })} doc={hostDoc} />)
    expect(empty).toContain(t('host.emptyTitle'))
    const truncated = renderToStaticMarkup(
      <HostListView t={hostTr} host={hostView({ truncated: true, total: 500 })} doc={hostDoc} />,
    )
    expect(truncated).toContain('500')
  })
})

describe('polling and unmount', () => {
  it('arms the 10s poll, runs exactly one tick, and clears the timer on unmount', async () => {
    const originalSet = window.setTimeout.bind(window)
    const originalClear = window.clearTimeout.bind(window)
    const timers: { id: number; delay: number; handler: TimerHandler }[] = []
    const setSpy = vi.spyOn(window, 'setTimeout').mockImplementation(((
      handler: TimerHandler,
      delay?: number,
      ...args: unknown[]
    ) => {
      const id = originalSet(handler, delay, ...args)
      timers.push({ id, delay: Number(delay ?? 0), handler })
      return id
    }) as typeof window.setTimeout)
    const clearSpy = vi.spyOn(window, 'clearTimeout')
    const refreshes: unknown[] = []
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {
        refreshRuntime: async (options) => {
          refreshes.push(options)
        },
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    try {
      await flush()
      await waitFor(() => refreshes.length === 1, 'initial poll refresh')
      expect(refreshes).toHaveLength(1)
      const poll = timers.find((entry) => entry.delay === 10_000)
      expect(poll, 'no 10s poll timer was armed').toBeDefined()
      if (typeof poll!.handler === 'function') poll!.handler()
      await waitFor(
        () => refreshes.length === 2
          && timers.filter((entry) => entry.delay === 10_000).length >= 2,
        'manual poll tick refresh and the re-armed 10s timer',
      )
      expect(refreshes).toHaveLength(2)
      const latestPoll = [...timers].reverse().find((entry) => entry.delay === 10_000)!
      expect(latestPoll.id).not.toBe(poll!.id)
      mounted.unmount()
      expect(
        clearSpy.mock.calls.some(([id]) => id === latestPoll.id),
        'the armed poll timer was not cleared on unmount',
      ).toBe(true)
      originalClear(poll!.id)
    } finally {
      setSpy.mockRestore()
      clearSpy.mockRestore()
    }
  })

  it('auto-dismisses a success toast on its 6s timer', async () => {
    const originalSet = window.setTimeout.bind(window)
    const originalClear = window.clearTimeout.bind(window)
    const timers: { id: number; delay: number; handler: TimerHandler }[] = []
    const setSpy = vi.spyOn(window, 'setTimeout').mockImplementation(((
      handler: TimerHandler,
      delay?: number,
      ...args: unknown[]
    ) => {
      const id = originalSet(handler, delay, ...args)
      timers.push({ id, delay: Number(delay ?? 0), handler })
      return id
    }) as typeof window.setTimeout)
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {},
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    try {
      await flush()
      const detail = await openServer(mounted, 'alpha')
      detail
        .querySelector<HTMLInputElement>('input[aria-label="' + t('server.workspacesTitle') + ': alpha"]')!
        .click()
      const toastText = t('toast.scopeOn', { server: 'alpha', workspace: 'alpha' })
      await waitFor(
        () => mounted.text().includes(toastText)
          && timers.some((entry) => entry.delay === 6000),
        'scope toast armed its 6s timer',
      )
      expect(mounted.text()).toContain(toastText)
      const toastTimer = [...timers].reverse().find((entry) => entry.delay === 6000)
      expect(toastTimer, 'no 6s toast timer was armed').toBeDefined()
      if (typeof toastTimer!.handler === 'function') toastTimer!.handler()
      await waitFor(() => !mounted.text().includes(toastText), 'toast auto-dismissed')
      expect(mounted.text()).not.toContain(toastText)
      originalClear(toastTimer!.id)
    } finally {
      setSpy.mockRestore()
    }
  })
})

const liveDoc = () => ({ servers: [stdioServer('alpha')], overrides: {} })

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
      return json({ ok: true, value: { v: 1, at: 5, servers: [liveView('alpha', rowExtra)] } })
    },
  })
  return { store, replies }
}

describe('client session liveness in the detail', () => {
  it('clears Restarting on a budget expiry and confirms the mutating retry', async () => {
    const { store, replies } = hangingActionStore({ action: 25 })
    const mounted = mountSection(liveDoc(), {}, { wsItems: WS, runtimeStore: store })
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('action.restart'))!.click()
    await flush()
    expect(mounted.text()).toContain(t('action.restarting'))
    await waitFor(
      () => buttonByText(mounted.host, t('action.restart'))?.disabled === false
        && mounted.text().includes(t('runtime.outcomeUnknown')),
      'restart budget expiry',
    )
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
    ;replies[1]!.resolve?.(json({ ok: true, value: { name: 'alpha', phase: 'connecting' } }))
    await waitFor(
      () => buttonByText(mounted.host, t('action.restart'))?.disabled === false
        && !mounted.text().includes(t('runtime.outcomeUnknown')),
      'restart retry settled',
    )
    expect(buttonByText(mounted.host, t('action.restart'))!.disabled).toBe(false)
    expect(mounted.text()).not.toContain(t('runtime.outcomeUnknown'))
    store.dispose()
  })

  it('retries a read-only Test timeout WITHOUT a confirmation', async () => {
    const { store, replies } = hangingActionStore({ test: 25 })
    const mounted = mountSection(liveDoc(), {}, { wsItems: WS, runtimeStore: store })
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('action.test'))!.click()
    await flush()
    expect(mounted.text()).toContain(t('action.testing'))
    await waitFor(
      () => buttonByText(mounted.host, t('action.test'))?.disabled === false
        && mounted.text().includes(t('runtime.outcomeUnknown')),
      'test budget expiry',
    )
    expect(buttonByText(mounted.host, t('action.test'))!.disabled).toBe(false)
    expect(mounted.text()).toContain(t('runtime.outcomeUnknown'))
    buttonByText(mounted.host, t('action.retry'))!.click()
    await flush()
    // Test is read-only: no confirmation dialog, and a new POST is in flight.
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(replies).toHaveLength(2)
    ;replies[1]!.resolve?.(json({ ok: true, value: { ok: true, toolCount: 3 } }))
    await waitFor(() => mounted.text().includes(t('server.testNote', { count: 3 })), 'test result')
    expect(mounted.text()).toContain(t('server.testNote', { count: 3 }))
    store.dispose()
  })

  it('keeps a sent session across leaving and re-entering the detail', async () => {
    const { store } = hangingActionStore({ action: 10_000 })
    const mounted = mountSection(liveDoc(), {}, { wsItems: WS, runtimeStore: store })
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
    await waitFor(
      () => buttonByText(mounted.host, t('action.restart'))?.disabled === false,
      'reset action session cleared',
    )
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
        return json({ ok: true, value: { v: 1, at: 1, servers: [liveView('alpha', { toolCount: 0 })] } })
      },
    })
    // A hidden tab throttles its real timers: the visibility sweep must settle
    // the budget from the monotonic clock instead of waiting for a 10 s timer.
    const descriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    try {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
      const pending = store.act('alpha', 'restart').catch((error: unknown) => error)
      await waitFor(
        () => store.getSnapshot().actions?.alpha?.control?.state === 'sent',
        'action session started',
      )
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
    const mounted = mountSection(liveDoc(), {}, { wsItems: WS, runtimeStore: store })
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('tools.title'))!.click()
    await flush()
    await waitFor(
      () => detail.textContent?.includes(t('runtime.outcomeUnknown')) === true,
      'tools budget expiry',
    )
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
        return json({
          ok: true,
          value: {
            v: 1,
            at: 5,
            servers: [liveView('alpha', { toolCount: 0, ...(postedId === '' ? {} : { lastAction: journal[0] }), ...(url.includes('?server=') ? { actions: journal } : {}) })],
          },
        })
      },
    })
    const mounted = mountSection(liveDoc(), {}, { wsItems: WS, runtimeStore: store })
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('action.restart'))!.click()
    await flush()
    await waitFor(
      () => store.getSnapshot().actions?.alpha?.control?.state === 'reconciled'
        && mounted.text().includes(t('runtime.actionSettled')),
      '504 action reconciled',
    )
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
          return json({
            ok: true,
            value: { v: 1, at: 5, servers: [liveView('alpha', { toolCount: 0, ...(lastAction === undefined ? {} : { lastAction }) })] },
          })
        }
        return json({ ok: true, value: { mode: 'definitions', tools: [], truncated: false, total: 0 } })
      },
    })
    const mounted = mountSection(liveDoc(), {}, { wsItems: WS, runtimeStore: store })
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('action.restart'))!.click()
    await flush()
    await waitFor(() => mounted.text().includes(t('runtime.outcomeUnknown')), 'mutating retry timeout')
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
    await waitFor(() => document.querySelector('[role="dialog"]') === null, 'retry confirmation closed')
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
    const mounted = mountSection(liveDoc(), {}, { wsItems: WS, runtimeStore: store })
    await flush()
    await waitFor(
      () => statusGets > 0 && mounted.text().includes(t('runtime.stale')),
      'initial failed status pass',
    )
    const detail = await openServer(mounted, 'alpha')
    const afterFirstPass = statusGets
    // The detail Refresh is user-initiated (never the silent poll): it must
    // issue a REAL request instead of resolving locally with zero fetches.
    buttonByText(detail, t('runtime.refresh'))!.click()
    await waitFor(() => statusGets > afterFirstPass, 'visible refresh request')
    expect(statusGets).toBeGreaterThan(afterFirstPass)
    // The failed snapshot keeps its visible Retry; that too must reach the network.
    const retry = buttonByText(mounted.host, t('action.retry'))
    expect(retry, 'the failed snapshot has no Retry').toBeDefined()
    const beforeRetry = statusGets
    retry!.click()
    await waitFor(() => statusGets > beforeRetry, 'retry request')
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
    await waitFor(
      () => statusGets > 0 && mounted.text().includes(t('runtime.stale')),
      'stale empty snapshot',
    )
    expect(statusGets).toBeGreaterThan(0)
    expect(mounted.text()).toContain(t('runtime.stale'))
    const retry = buttonByText(mounted.host, t('action.retry'))
    expect(retry, 'the failed empty snapshot has no visible Retry').toBeDefined()
    const before = statusGets
    retry!.click()
    await waitFor(() => statusGets > before, 'retry request')
    // The visible Retry is non-silent: it re-arms the dead-base cache and
    // issues a real request instead of resolving locally with zero fetches.
    expect(statusGets).toBeGreaterThan(before)
    store.dispose()
  })
})
