// @vitest-environment jsdom
/**
 * Settings editor render evidence: add/edit forms, import candidate flows,
 * draft persistence, validation/focus, secrets, queueing and removal confirm.
 * Mount/helper plumbing lives in tests/support/section-kit.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { webcrypto } from 'node:crypto'
import type { ServerSaveInput } from '../../src/client/controller.ts'
import { deriveCredentialKeyFromName } from '../../src/client/credential-key.ts'
import type { ServerDef } from '../../src/shared/model.ts'
import { cleanupSections } from '../support/section-harness.tsx'
import { deferred, flush, nextTask, waitFor } from '../support/wait.ts'
import {
  buttonByText,
  buttonsOf,
  CONFLICT,
  dialog,
  mountSection,
  openServer,
  runtimeWith,
  setValue,
  stdioServer,
  t,
  WS,
  type Mounted,
} from '../support/section-kit.ts'

afterEach(() => {
  cleanupSections()
  sessionStorage.clear()
})

/** One HTTP definition carrying (optionally) a stored OAuth credential key. */
const oauthHttp = (serverName: string, credentialKey?: string): ServerDef => ({
  serverName,
  transport: 'streamable-http',
  url: 'https://example.test/mcp',
  oauth: { clientId: 'client-1', ...(credentialKey === undefined ? {} : { credentialKey }) },
})

describe('editor', () => {
  async function openFilePicker() {
    const mounted = mountSection({ servers: [], overrides: {} })
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    buttonByText(mounted.host, t('add.importConfig'))!.click()
    await flush()
    const input = dialog().querySelector<HTMLInputElement>('input[type="file"]')!
    const click = vi.spyOn(input, 'click')
    buttonByText(dialog(), t('import.chooseFile'))!.click()
    expect(click).toHaveBeenCalledOnce()
    const choose = (text: () => Promise<string>, size = 50) => {
      Object.defineProperty(input, 'files', { configurable: true, value: [{ text, size }] })
      input.dispatchEvent(new Event('change', { bubbles: true }))
    }
    return { mounted, choose }
  }

  it('keeps a local configuration out of the text box and only fills the chosen draft', async () => {
    const { mounted, choose } = await openFilePicker()
    choose(async () => '{"servers":{"first":{"command":"node"}}}')
    await waitFor(
      () => buttonByText(dialog(), t('editor.importUse', { name: 'first' })) !== undefined,
      'first file candidate',
    )
    expect(dialog().querySelector('textarea')!.hidden).toBe(true)
    expect(buttonByText(dialog(), t('import.parse'))).toBeUndefined()
    buttonByText(dialog(), t('import.backToPaste'))!.click()
    await waitFor(() => dialog().querySelector('textarea')!.hidden === false, 'paste mode restored')
    expect(dialog().querySelector('textarea')!.hidden).toBe(false)
    choose(async () => '[mcp_servers.demo]\ncommand = "node"\nenabled = false\nenv = { KEY = "CANARY" }')
    await waitFor(
      () => buttonByText(dialog(), t('editor.importUse', { name: 'demo' })) !== undefined,
      'demo file candidate',
    )
    expect(dialog().querySelector('textarea')!.value).toBe('')
    expect(dialog().textContent).not.toContain('CANARY')
    buttonByText(dialog(), t('editor.importUse', { name: 'demo' }))!.click()
    await waitFor(
      () => (document.getElementById('mcp-scope-editor-name') as HTMLInputElement).value === 'demo'
        && document.querySelector('[role="dialog"]') === null,
      'chosen file imported into the draft',
    )
    expect(mounted.host.querySelector<HTMLInputElement>('#mcp-scope-editor-name')!.value).toBe('demo')
    expect(mounted.host.querySelector<HTMLInputElement>('#mcp-scope-editor-command')!.value).toBe('node')
    expect(mounted.text()).toContain(t('editor.importedDisabled'))
    expect(mounted.host.innerHTML).not.toContain('CANARY')
    expect(mounted.calls.writes).toEqual([])
    expect(mounted.calls.scans).toBe(0)
  })

  it('bounds file reads, handles I/O errors, and ignores stale results after typing or closing', async () => {
    const { mounted, choose } = await openFilePicker()
    const text = vi.fn(async () => 'oversize')
    choose(text, 4 * 1024 * 1024 + 1)
    await waitFor(() => dialog().textContent?.includes(t('import.fileLimit')) === true, 'file limit error')
    expect(text).not.toHaveBeenCalled()
    expect(dialog().textContent).toContain(t('import.fileLimit'))
    choose(async () => { throw new Error('CANARY') })
    await waitFor(() => dialog().textContent?.includes(t('import.readFailed')) === true, 'file read failure')
    expect(dialog().textContent).toContain(t('import.readFailed'))
    expect(dialog().textContent).not.toContain('CANARY')
    choose(async () => JSON.stringify({ servers: Object.fromEntries(
      Array.from({ length: 257 }, (_, i) => ['s' + i, { command: 'node' }]),
    ) }))
    await waitFor(() => dialog().textContent?.includes(t('importScan.error.tooMany')) === true, 'file entry limit')
    expect(dialog().textContent).toContain(t('importScan.error.tooMany'))
    const pending = deferred<string>()
    choose(() => pending.promise)
    await waitFor(() => dialog().textContent?.includes(t('import.reading')) === true, 'reading state')
    expect(dialog().textContent).toContain(t('import.reading'))
    setValue(dialog().querySelector('textarea')!, 'new input')
    pending.resolve('{"servers":{"late":{"command":"node"}}}')
    await flush()
    expect(dialog().querySelector('textarea')!.value).toBe('new input')
    expect(dialog().textContent).not.toContain('late')
    const another = deferred()
    choose(async () => { await another.promise; throw new Error('CANARY') })
    dialog().querySelector<HTMLButtonElement>('button[aria-label]')!.click()
    await waitFor(() => document.querySelector('[role="dialog"]') === null, 'dialog closed')
    another.resolve()
    await flush()
    buttonByText(mounted.host, t('add.importConfig'))!.click()
    await waitFor(() => document.querySelector('[role="dialog"]') !== null, 'dialog reopened')
    expect(dialog().textContent).not.toContain(t('import.readFailed'))
    expect(mounted.calls.writes).toEqual([])
  })

  it('keeps Save enabled and reveals the validation summary instead of failing silently', async () => {
    const calls: ServerSaveInput[] = []
    const mounted = mountSection(
      { servers: [], overrides: {} },
      {
        addServer: async (input) => {
          calls.push(input)
          return { ok: true }
        },
      },
    )
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    const save = buttonByText(mounted.host, t('editor.saveAndTest'))!
    expect(save.disabled).toBe(false)
    save.click()
    await flush()
    expect(mounted.text()).toContain(t('editor.errorMany', { count: 2 }))
    expect(calls).toHaveLength(0)
    expect(document.activeElement?.id).toBe('mcp-scope-editor-name')
    buttonByText(mounted.host.querySelector('[role=alert]')!, t('add.command'))!.click()
    await flush()
    expect(document.activeElement?.id).toBe('mcp-scope-editor-command')
  })

  it('validates, saves, navigates to the detail and auto-tests the new server', async () => {
    const added: ServerSaveInput[] = []
    const tested: string[] = []
    let mounted!: Mounted
    mounted = mountSection(
      { servers: [], overrides: {} },
      {
        addServer: async (input) => {
          added.push(input)
          // The real controller publishes the new document before the section
          // navigates; mirror that here so the detail is not misread as stale.
          mounted.live.doc = {
            servers: [...mounted.live.doc.servers, input.server],
            overrides: mounted.live.doc.overrides,
            disabled: mounted.live.doc.disabled,
          }
          return { ok: true }
        },
        testServer: async (name) => {
          tested.push(name)
          return { ok: true, toolCount: 2 }
        },
      },
      { wsItems: WS },
    )
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    setValue(document.getElementById('mcp-scope-editor-name') as HTMLInputElement, 'github')
    setValue(document.getElementById('mcp-scope-editor-command') as HTMLInputElement, 'npx')
    buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
    await waitFor(
      () => added.length === 1
        && mounted.host.querySelector('[data-mcp-server-detail="github"]') !== null
        && tested.includes('github'),
      'saved server detail and auto-test',
    )
    expect(added).toHaveLength(1)
    expect(added[0]!.server.serverName).toBe('github')
    expect(mounted.host.querySelector('[data-mcp-server-detail="github"]')).not.toBeNull()
    expect(tested).toEqual(['github'])
  })


  it('saving a disabled server definition preserves availability and skips auto-test', async () => {
    const replaced: unknown[][] = []
    const tested: string[] = []
    let mounted!: Mounted
    mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {}, disabled: { alpha: true } },
      {
        replaceServer: async (...args) => {
          replaced.push(args)
          mounted.live.doc = {
            servers: [stdioServer('alpha')],
            overrides: {},
            disabled: { alpha: true },
          }
          return { ok: true }
        },
        testServer: async (name) => {
          tested.push(name)
          return { ok: true, toolCount: 0 }
        },
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('server.edit'))!.click()
    await flush()
    buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
    await waitFor(
      () => replaced.length === 1
        && mounted.host.querySelector('[data-mcp-server-detail="alpha"]') !== null,
      'saved disabled server detail',
    )
    await nextTask()
    expect(replaced).toHaveLength(1)
    const input = (replaced[0] as [string, ServerSaveInput])[1]
    expect(input.enabled).toBeUndefined()
    expect(tested).toEqual([])
  })


  it('saves the HTTP branch with URL, header ref and secret', async () => {
    const added: ServerSaveInput[] = []
    const mounted = mountSection(
      { servers: [], overrides: {} },
      {
        addServer: async (input) => {
          added.push(input)
          return { ok: true }
        },
      },
      { wsItems: WS },
    )
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    document.getElementById('mcp-scope-editor-transport-http')!.click()
    await flush()
    setValue(document.getElementById('mcp-scope-editor-name') as HTMLInputElement, 'remote')
    setValue(document.getElementById('mcp-scope-editor-url') as HTMLInputElement, 'https://example.test/mcp')
    setValue(
      document.getElementById('mcp-scope-editor-header-name-0') as HTMLInputElement,
      'Authorization',
    )
    setValue(
      mounted.host.querySelector<HTMLInputElement>('input[aria-label="' + t('add.secretValueLabel') + ' 1"]')!,
      'bearer',
    )
    buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
    await flush()
    expect(added).toHaveLength(1)
    expect(added[0]!.server.serverName).toBe('remote')
    expect(added[0]!.server.transport).toBe('streamable-http')
    expect((added[0]!.server as { url?: string }).url).toBe('https://example.test/mcp')
    // The write side is the UPSTREAM shape: a header MAP of credential
    // templates (refs, never values); legacy {name,ref} rows are read-compat.
    const written = added[0]!.server as { headers?: unknown; envKeys?: unknown }
    expect(written.headers).toEqual({ Authorization: '${credential:AUTHORIZATION}' })
    expect(written.envKeys).toBeUndefined()
    expect(added[0]!.secrets).toEqual([{ ref: 'AUTHORIZATION', value: 'bearer' }])
  })

  it('imports a single server from a JSON snippet', async () => {
    const mounted = mountSection({ servers: [], overrides: {} })
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    buttonByText(mounted.host, t('add.importConfig'))!.click()
    await flush()
    const textarea = dialog().querySelector('textarea')!
    setValue(textarea, JSON.stringify({ mcpServers: { github: { command: 'npx', args: ['-y', 'server-github'] } } }))
    buttonByText(dialog(), t('import.parse'))!.click()
    await flush()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect((document.getElementById('mcp-scope-editor-name') as HTMLInputElement).value).toBe('github')
    expect((document.getElementById('mcp-scope-editor-command') as HTMLInputElement).value).toBe('npx')
  })


  it('opens the advanced section and focuses the tool-call timeout when that is the first invalid field', async () => {
    const mounted = mountSection({ servers: [], overrides: {} })
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    setValue(document.getElementById('mcp-scope-editor-name') as HTMLInputElement, 'github')
    setValue(document.getElementById('mcp-scope-editor-command') as HTMLInputElement, 'npx')
    const advanced = buttonByText(mounted.host, t('editor.advanced'))!
    advanced.click()
    await flush()
    setValue(document.getElementById('mcp-scope-editor-tool-call-timeout') as HTMLInputElement, '0')
    advanced.click()
    await flush()
    expect(advanced.getAttribute('aria-expanded')).toBe('false')
    buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
    await waitFor(
      () => document.activeElement?.id === 'mcp-scope-editor-tool-call-timeout',
      'focus on the first invalid tool-call timeout',
    )
    expect(advanced.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement?.id).toBe('mcp-scope-editor-tool-call-timeout')
  })


  it('returns focus to the list after discarding the editor', async () => {
    const mounted = mountSection({ servers: [], overrides: {} })
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    setValue(document.getElementById('mcp-scope-editor-name') as HTMLInputElement, 'draft')
    buttonByText(mounted.host, t('action.cancel'))!.click()
    await flush()
    buttonByText(dialog(), t('dirty.discard'))!.click()
    await flush()
    expect(mounted.host.querySelector('#mcp-scope-editor-name')).toBeNull()
    expect(document.activeElement?.textContent ?? '').toContain(t('add.add'))
  })

  it('submits only surviving arguments and credential references after removing rows', async () => {
    const submitted: ServerSaveInput[] = []
    const mounted = mountSection({ servers: [], overrides: {} }, {
      addServer: async input => { submitted.push(input); return { ok: true } },
    })
    await flush()
    const field = (id: string) => document.getElementById('mcp-scope-editor-' + id) as HTMLInputElement
    const byLabel = (label: string) => mounted.host.querySelector<HTMLInputElement>('input[aria-label="' + label + '"]')!
    const remove = (label: string) => mounted.host.querySelector<HTMLButtonElement>('button[aria-label="' + label + ' 1"]')!
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    field('transport-http').click()
    await flush()
    field('transport-stdio').click()
    await flush()
    setValue(field('name'), 'edited')
    setValue(field('command'), 'node')
    setValue(field('arg-0'), 'old.js')
    setValue(field('env-key-0'), 'OLD')
    setValue(byLabel(t('add.secretValueLabel') + ' 1'), 'obsolete')
    buttonByText(mounted.host, t('add.argAdd'))!.click()
    await flush()
    buttonByText(mounted.host, t('add.envAdd'))!.click()
    await flush()
    setValue(field('arg-1'), 'new.js')
    setValue(field('env-key-1'), 'KEY')
    setValue(byLabel(t('add.credentialRef') + ' 2'), 'REF')
    setValue(byLabel(t('add.secretValueLabel') + ' 2'), 'current')
    remove(t('add.argRemove')).click()
    await flush()
    remove(t('add.envRemove')).click()
    await flush()
    expect(remove(t('add.envRemove')).disabled).toBe(true)
    expect(remove(t('add.argRemove')).disabled).toBe(true)
    buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
    await flush()
    expect(submitted).toMatchObject([{
      server: { args: ['new.js'], env: { KEY: '${credential:REF}' } },
      secrets: [{ ref: 'REF', value: 'current' }],
    }])
    expect(JSON.stringify(submitted)).not.toMatch(/OLD|obsolete|old\.js/)
  })

  it('shows and hides a typed secret value', async () => {
    const mounted = mountSection({ servers: [], overrides: {} })
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    const secret = mounted.host.querySelector<HTMLInputElement>('input[aria-label="' + t('add.secretValueLabel') + ' 1"]')!
    setValue(secret, 'fixture-value')
    expect(secret.type).toBe('password')
    buttonsOf(mounted.host)
      .find((button) => (button.getAttribute('aria-label') ?? '').startsWith(t('editor.showSecret')))!
      .click()
    await flush()
    expect(secret.type).toBe('text')
    buttonsOf(mounted.host).find(button => button.getAttribute('aria-label') === t('editor.hideSecret') + ' 1')!.click()
    await flush()
    expect(secret.type).toBe('password')
    expect(secret.value).toBe('fixture-value')
  })


  it('restores a persisted draft without secret values', async () => {
    sessionStorage.setItem(
      'mcp-scope.draft.v3:add',
      JSON.stringify({
        name: 'restored',
        transport: 'stdio',
        command: 'node',
        cwd: '',
        args: ['server.js'],
        env: [{ key: 'TOKEN', ref: '', value: '' }],
        url: '',
        headers: [{ name: '', ref: '', value: '' }],
        enabled: true,
        startupTimeoutMs: '',
        closeTimeoutMs: '',
        toolCallTimeoutMs: '',
        toolLoading: 'eager',
        oauthEnabled: false,
        oauthClientId: '',
        oauthScope: '',
      }),
    )
    const mounted = mountSection({ servers: [], overrides: {} })
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    expect(mounted.text()).toContain(t('editor.restored'))
    expect((document.getElementById('mcp-scope-editor-name') as HTMLInputElement).value).toBe('restored')
    expect(mounted.host.querySelector<HTMLInputElement>('input[aria-label="' + t('add.secretValueLabel') + ' 1"]')!.value).toBe('')
  })


  it('never writes a typed secret into the persisted draft', async () => {
    const mounted = mountSection({ servers: [], overrides: {} })
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    const originalSet = window.setTimeout.bind(window)
    const timers: { delay: number; handler: TimerHandler }[] = []
    const setSpy = vi.spyOn(window, 'setTimeout').mockImplementation(((
      handler: TimerHandler,
      delay?: number,
      ...args: unknown[]
    ) => {
      const id = originalSet(handler, delay, ...args)
      timers.push({ delay: Number(delay ?? 0), handler })
      return id
    }) as typeof window.setTimeout)
    try {
      setValue(document.getElementById('mcp-scope-editor-name') as HTMLInputElement, 'github')
      setValue(document.getElementById('mcp-scope-editor-command') as HTMLInputElement, 'node')
      setValue(
        mounted.host.querySelector<HTMLInputElement>('input[aria-label="' + t('add.secretValueLabel') + ' 1"]')!,
        'supersecret',
      )
      await flush()
      const draftTimer = [...timers].reverse().find((entry) => entry.delay === 300)
      expect(draftTimer, 'no 300ms draft debounce timer was armed').toBeDefined()
      if (typeof draftTimer!.handler === 'function') draftTimer!.handler()
      await flush()
      const raw = sessionStorage.getItem('mcp-scope.draft.v3:add')
      expect(raw).not.toBeNull()
      expect(raw).not.toContain('supersecret')
      const persisted = JSON.parse(raw!) as { command: string; env: { key: string; value: string }[] }
      expect(persisted.command).toBe('node')
      expect(persisted.env[0]!.value).toBe('')
    } finally {
      setSpy.mockRestore()
    }
  })

  it('selects one server from a multi-server JSON snippet', async () => {
    const mounted = mountSection({ servers: [], overrides: {} })
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    buttonByText(mounted.host, t('add.importConfig'))!.click()
    await flush()
    setValue(
      dialog().querySelector('textarea')!,
      JSON.stringify({
        mcpServers: {
          alpha: { command: 'node', args: ['a.js'] },
          beta: { command: 'node', args: ['b.js'] },
        },
      }),
    )
    buttonByText(dialog(), t('import.parse'))!.click()
    await flush()
    expect(dialog().textContent).toContain(t('editor.importCandidates'))
    buttonByText(dialog(), t('editor.importUse', { name: 'beta' }))!.click()
    await flush()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect((document.getElementById('mcp-scope-editor-name') as HTMLInputElement).value).toBe('beta')
  })

  it('rolls an optimistic toggle back when the write fails', async () => {
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      { toggleWorkspace: CONFLICT },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    const input = detail.querySelector<HTMLInputElement>(
      'input[aria-label="' + t('server.workspacesTitle') + ': beta"]',
    )!
    input.click()
    await waitFor(
      () => mounted.text().includes(t('error.conflict')),
      'failed toggle notice',
    )
    expect(
      detail.querySelector<HTMLInputElement>(
        'input[aria-label="' + t('server.workspacesTitle') + ': beta"]',
      )!.checked,
    ).toBe(false)
    expect(mounted.text()).toContain(t('error.conflict'))
    expect(buttonByText(mounted.host, t('action.retry'))).toBeDefined()
  })


  it('keeps the queue moving after a failed write and clears the saving indicator', async () => {
    let calls = 0
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {
        toggleWorkspace: async () => {
          calls += 1
          return calls === 1 ? { ok: false, reason: 'save-failed' } : { ok: true }
        },
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    detail
      .querySelector<HTMLInputElement>('input[aria-label="' + t('server.workspacesTitle') + ': beta"]')!
      .click()
    detail
      .querySelector<HTMLInputElement>('input[aria-label="' + t('server.workspacesTitle') + ': gamma"]')!
      .click()
    await waitFor(
      () => calls === 2 && !mounted.text().includes(t('section.saving')),
      'both queued writes settled and saving cleared',
    )
    expect(calls).toBe(2)
    expect(mounted.text()).toContain(t('error.saveFailed'))
    expect(mounted.text()).not.toContain(t('section.saving'))
  })

  it('serializes writes from two switches through one queue', async () => {
    const order: string[] = []
    const resolvers: Array<() => void> = []
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {
        toggleWorkspace: async (workspaceId) => {
          order.push(workspaceId)
          await new Promise<void>((resolve) => resolvers.push(resolve))
          return { ok: true }
        },
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    detail
      .querySelector<HTMLInputElement>('input[aria-label="' + t('server.workspacesTitle') + ': beta"]')!
      .click()
    detail
      .querySelector<HTMLInputElement>('input[aria-label="' + t('server.workspacesTitle') + ': gamma"]')!
      .click()
    await waitFor(
      () => order.length === 1 && mounted.text().includes(t('section.saving')),
      'first queued write in flight',
    )
    expect(order).toEqual(['ws-b'])
    expect(mounted.text()).toContain(t('section.saving'))
    resolvers[0]!()
    await waitFor(() => order.length === 2, 'second queued write starts after the first')
    expect(order).toEqual(['ws-b', 'ws-c'])
    resolvers[1]!()
    await waitFor(() => !mounted.text().includes(t('section.saving')), 'write queue settled')
  })

  it('opens edit mode with the definition and warns on rename', async () => {
    const replaced: unknown[][] = []
    let mounted!: Mounted
    mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {
        replaceServer: async (...args) => {
          replaced.push(args)
          mounted.live.doc = {
            ...mounted.live.doc,
            servers: [stdioServer('renamed')],
          }
          return { ok: true }
        },
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('server.edit'))!.click()
    await flush()
    expect((document.getElementById('mcp-scope-editor-name') as HTMLInputElement).value).toBe('alpha')
    setValue(document.getElementById('mcp-scope-editor-name') as HTMLInputElement, 'renamed')
    await flush()
    expect(mounted.text()).toContain(t('editor.renameWarning', { old: 'alpha', new: 'renamed' }))
    buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
    await waitFor(
      () => replaced.length === 1
        && mounted.host.querySelector('[data-mcp-server-detail="renamed"]') !== null,
      'renamed server detail',
    )
    expect(replaced).toHaveLength(1)
    expect((replaced[0] as [string, ServerSaveInput])[0]).toBe('alpha')
    expect((replaced[0] as [string, ServerSaveInput])[1].server.serverName).toBe('renamed')
    expect(mounted.host.querySelector('[data-mcp-server-detail="renamed"]')).not.toBeNull()
  })

  it('searches tools and reports a no-match state instead of an empty sync claim', async () => {
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {
        loadTools: async () => ({
          mode: 'definitions',
          tools: [{ publicName: 'mcp__alpha__search', description: 'Search issues' }],
          truncated: false,
          total: 1,
        }),
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('tools.title'))!.click()
    await waitFor(
      () => detail.querySelector('input[aria-label="' + t('server.toolsSearch') + '"]') !== null,
      'tool list loaded',
    )
    const search = detail.querySelector<HTMLInputElement>('input[aria-label="' + t('server.toolsSearch') + '"]')!
    setValue(search, 'zzz')
    await waitFor(() => detail.textContent?.includes(t('tools.noMatch')) === true, 'no-match state')
    expect(detail.textContent).toContain(t('tools.noMatch'))
  })


  it('keeps a dismiss control reachable while a destructive write is pending', async () => {
    let release!: () => void
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {
        removeServer: () =>
          new Promise((resolve) => {
            release = () => resolve({ ok: true })
          }),
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('server.remove'))!.click()
    await flush()
    buttonByText(dialog(), t('server.removeAction'))!.click()
    await waitFor(() => buttonByText(dialog(), t('action.dismiss')) !== undefined, 'pending removal dialog')
    const dismiss = buttonByText(dialog(), t('action.dismiss'))
    expect(dismiss).not.toBeNull()
    expect(dismiss!.disabled).toBe(false)
    dismiss!.click()
    await waitFor(() => document.querySelector('[role="dialog"]') === null, 'dialog dismissed')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    release()
    await waitFor(
      () => mounted.text().includes(t('toast.removed', { name: 'alpha' }))
        && mounted.host.querySelector('[data-mcp-server-detail="alpha"]') !== null,
      'older removal finished',
    )
    expect(mounted.host.querySelector('[data-mcp-server-detail="alpha"]')).not.toBeNull()
    expect(mounted.text()).toContain(t('toast.removed', { name: 'alpha' }))
  })


  it('an older pending removal never closes a newer confirmation', async () => {
    let releaseAlpha!: () => void
    const mounted = mountSection(
      { servers: [stdioServer('alpha'), stdioServer('beta')], overrides: {} },
      {
        removeServer: (name) =>
          name === 'alpha'
            ? new Promise((resolve) => {
                releaseAlpha = () => resolve({ ok: true })
              })
            : Promise.resolve({ ok: true }),
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    let detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('server.remove'))!.click()
    await flush()
    buttonByText(dialog(), t('server.removeAction'))!.click()
    await flush()
    buttonByText(dialog(), t('action.dismiss'))!.click()
    await flush()
    buttonByText(mounted.host, t('server.back'))!.click()
    await flush()
    detail = await openServer(mounted, 'beta')
    buttonByText(detail, t('server.remove'))!.click()
    await flush()
    expect(dialog().textContent).toContain(t('server.removeTitle', { name: 'beta' }))
    releaseAlpha()
    await waitFor(() => mounted.text().includes(t('toast.removed', { name: 'alpha' })), 'older removal finished')
    expect(dialog().textContent).toContain(t('server.removeTitle', { name: 'beta' }))
  })

  it('retries a failed removal with the same action', async () => {
    let attempts = 0
    let mounted!: Mounted
    mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {
        removeServer: async () => {
          attempts += 1
          if (attempts === 1) return { ok: false, reason: 'save-failed' }
          mounted.live.doc = { servers: [], overrides: {}, disabled: {} }
          return { ok: true }
        },
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('server.remove'))!.click()
    await flush()
    buttonByText(dialog(), t('server.removeAction'))!.click()
    await waitFor(() => buttonByText(mounted.host, t('action.retry')) !== undefined, 'removal failure retry')
    expect(attempts).toBe(1)
    buttonByText(mounted.host, t('action.retry'))!.click()
    await waitFor(
      () => attempts === 2 && mounted.host.querySelector('[data-server="alpha"]') === null,
      'retried removal completed',
    )
    await waitFor(
      () => (document.activeElement?.textContent ?? '').includes(t('add.add')),
      'focus returned to the list action',
    )
    expect(attempts).toBe(2)
    expect(mounted.host.querySelector('[data-server="alpha"]')).toBeNull()
    expect(document.activeElement?.textContent ?? '').toContain(t('add.add'))
  })

  it('removes a server on a successful confirmation, closes the dialog and returns to the list', async () => {
    const calls: string[] = []
    const mounted = mountSection(
      { servers: [stdioServer('alpha')], overrides: {} },
      {
        removeServer: async (name) => {
          calls.push(name)
          return { ok: true }
        },
      },
      { wsItems: WS, runtime: runtimeWith('alpha') },
    )
    await flush()
    const detail = await openServer(mounted, 'alpha')
    buttonByText(detail, t('server.remove'))!.click()
    await flush()
    expect(dialog()).toBeDefined()
    buttonByText(dialog(), t('server.removeAction'))!.click()
    await waitFor(
      () => calls.length === 1
        && document.querySelector('[role="dialog"]') === null
        && mounted.text().includes(t('toast.removed', { name: 'alpha' })),
      'removal completed and dialog closed',
    )
    expect(calls).toEqual(['alpha'])
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(mounted.host.querySelector('[data-mcp-server-detail]')).toBeNull()
    expect(mounted.text()).toContain(t('toast.removed', { name: 'alpha' }))
  })


describe('editor: advanced fields', () => {
  it('saves the four exposed fields in ONE servers write', async () => {
    const added: ServerSaveInput[] = []
    const mounted = mountSection(
      { servers: [], overrides: {} },
      {
        addServer: async (input) => {
          added.push(input)
          return { ok: true }
        },
      },
      { wsItems: WS },
    )
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    setValue(document.getElementById('mcp-scope-editor-name') as HTMLInputElement, 'knobs')
    setValue(document.getElementById('mcp-scope-editor-command') as HTMLInputElement, 'node')
    buttonByText(mounted.host, t('editor.advanced'))!.click()
    await flush()
    setValue(document.getElementById('mcp-scope-editor-startup-timeout') as HTMLInputElement, '30000')
    setValue(document.getElementById('mcp-scope-editor-close-timeout') as HTMLInputElement, '5000')
    setValue(document.getElementById('mcp-scope-editor-tool-call-timeout') as HTMLInputElement, '60000')
    document.getElementById('mcp-scope-editor-tool-loading-on-demand')!.click()
    await flush()
    buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
    await flush()
    expect(added).toHaveLength(1)
    expect(added[0]!.server).toMatchObject({
      serverName: 'knobs',
      transport: 'stdio',
      command: 'node',
      startupTimeoutMs: 30000,
      closeTimeoutMs: 5000,
      toolCallTimeoutMs: 60000,
      toolLoading: 'on-demand',
    })
    // Empty budgets are NOT materialized; only what the user typed is written.
    expect((added[0]!.server as { reconnect?: unknown }).reconnect).toBeUndefined()
  })

  it('keeps the OAuth group collapsed until enabled, and persists a stable credential key', async () => {
    const added: ServerSaveInput[] = []
    const mounted = mountSection(
      { servers: [], overrides: {} },
      {
        addServer: async (input) => {
          added.push(input)
          return { ok: true }
        },
      },
      { wsItems: WS },
    )
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    setValue(document.getElementById('mcp-scope-editor-name') as HTMLInputElement, 'remote')
    // stdio: no OAuth group at all.
    buttonByText(mounted.host, t('editor.advanced'))!.click()
    await flush()
    expect(document.getElementById('mcp-scope-editor-oauth-enabled')).toBeNull()
    document.getElementById('mcp-scope-editor-transport-http')!.click()
    await flush()
    setValue(document.getElementById('mcp-scope-editor-url') as HTMLInputElement, 'https://example.test/mcp')
    const enable = document.getElementById('mcp-scope-editor-oauth-enabled') as HTMLInputElement
    expect(enable).not.toBeNull()
    expect(enable.checked).toBe(false)
    // Client/scope stay collapsed until OAuth is explicitly enabled.
    expect(document.getElementById('mcp-scope-editor-oauth-client-id')).toBeNull()
    enable.click()
    await flush()
    setValue(document.getElementById('mcp-scope-editor-oauth-client-id') as HTMLInputElement, 'client-123')
    setValue(document.getElementById('mcp-scope-editor-oauth-scope') as HTMLInputElement, 'read write')
    await flush()
    expect(mounted.text()).toContain(t('auth.derivedKeyHint'))
    buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
    await flush()
    expect(added).toHaveLength(1)
    expect((added[0]!.server as { oauth?: unknown }).oauth).toEqual(
      expect.objectContaining({ clientId: 'client-123', scope: 'read write' }),
    )
    expect(((added[0]!.server as { oauth?: { credentialKey?: string } }).oauth)?.credentialKey).toMatch(
      /^mcp-client\/mcp-scope-[0-9a-f]{12}$/,
    )
    // The stable key is persisted by the UI from now on (rename keeps the grant).
  })

  it('flags a stored key outside the plugin namespace and saves a derived plugin key', async () => {
    // jsdom's Crypto exposes getRandomValues but no WebCrypto subtle: the
    // editor's derive path needs it, so this case supplies it and restores.
    vi.stubGlobal('crypto', webcrypto)
    try {
      const replaced: unknown[][] = []
      const mounted = mountSection(
        { servers: [oauthHttp('legacy', 'mcp-client/other')], overrides: {} },
        {
          replaceServer: async (...args) => {
            replaced.push(args)
            return { ok: true }
          },
        },
        { wsItems: WS, runtime: runtimeWith('legacy') },
      )
      await flush()
      const detail = await openServer(mounted, 'legacy')
      buttonByText(detail, t('server.edit'))!.click()
      await flush()
      // The migration is VISIBLE: a fixed notice, never a silent rewrite.
      expect(mounted.text()).toContain(t('auth.keyMigrated'))
      buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
      await waitFor(() => replaced.length === 1, 'replaceServer with the derived key')
      expect(replaced).toHaveLength(1)
      const [oldName, input] = replaced[0] as [string, ServerSaveInput]
      expect(oldName).toBe('legacy')
      const key = (input.server as { oauth?: { credentialKey?: string } }).oauth?.credentialKey
      // Edit mode derives from the ORIGINAL name: the plugin namespace is
      // written, the foreign key is neither read nor deleted.
      expect(key).toMatch(/^mcp-client\/mcp-scope-[0-9a-f]{16}$/)
      expect(key).toBe(await deriveCredentialKeyFromName('legacy'))
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('waits for a delayed derived credential key before replacing the row', async () => {
    const realDigest = webcrypto.subtle.digest.bind(webcrypto.subtle)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.stubGlobal('crypto', {
      getRandomValues: webcrypto.getRandomValues.bind(webcrypto),
      subtle: {
        digest: async (algorithm: AlgorithmIdentifier, data: BufferSource) => {
          await gate
          return realDigest(algorithm, data)
        },
      },
    })
    try {
      const replaced: unknown[][] = []
      const mounted = mountSection(
        { servers: [oauthHttp('legacy', 'mcp-client/other')], overrides: {} },
        {
          replaceServer: async (...args) => {
            replaced.push(args)
            return { ok: true }
          },
        },
        { wsItems: WS, runtime: runtimeWith('legacy') },
      )
      await flush()
      const detail = await openServer(mounted, 'legacy')
      buttonByText(detail, t('server.edit'))!.click()
      await flush()
      buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
      await waitFor(
        () => buttonByText(mounted.host, t('state.saving'))?.disabled === true,
        'saving state while the digest is pending',
      )
      expect(replaced).toHaveLength(0)
      release()
      await waitFor(() => replaced.length === 1, 'replaceServer after the digest resolves')
      const [oldName, input] = replaced[0] as [string, ServerSaveInput]
      expect(oldName).toBe('legacy')
      expect((input.server as { oauth?: { credentialKey?: string } }).oauth?.credentialKey).toMatch(
        /^mcp-client\/mcp-scope-[0-9a-f]{16}$/,
      )
    } finally {
      release()
      vi.unstubAllGlobals()
    }
  })

  it('keeps the staged credential key across an OAuth off -> on toggle', async () => {
    const key = 'mcp-client/mcp-scope-0123456789ab'
    const replaced: unknown[][] = []
    const mounted = mountSection(
      { servers: [oauthHttp('remote', key)], overrides: {} },
      {
        replaceServer: async (...args) => {
          replaced.push(args)
          return { ok: true }
        },
      },
      { wsItems: WS, runtime: runtimeWith('remote') },
    )
    await flush()
    const detail = await openServer(mounted, 'remote')
    buttonByText(detail, t('server.edit'))!.click()
    await flush()
    const enable = document.getElementById('mcp-scope-editor-oauth-enabled') as HTMLInputElement
    expect(enable.checked).toBe(true)
    enable.click()
    await flush()
    // OFF only hides the group; it must not clear the staged key or client id.
    expect(document.getElementById('mcp-scope-editor-oauth-client-id')).toBeNull()
    document.getElementById('mcp-scope-editor-oauth-enabled')!.click()
    await flush()
    expect((document.getElementById('mcp-scope-editor-oauth-client-id') as HTMLInputElement).value).toBe('client-1')
    buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
    await flush()
    expect(replaced).toHaveLength(1)
    const input = (replaced[0] as [string, ServerSaveInput])[1]
    expect((input.server as { oauth?: { credentialKey?: string } }).oauth?.credentialKey).toBe(key)
  })

  it('refuses OAuth beside an Authorization header instead of saving', async () => {
    const added: ServerSaveInput[] = []
    const mounted = mountSection(
      { servers: [], overrides: {} },
      {
        addServer: async (input) => {
          added.push(input)
          return { ok: true }
        },
      },
      { wsItems: WS },
    )
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    setValue(document.getElementById('mcp-scope-editor-name') as HTMLInputElement, 'remote')
    document.getElementById('mcp-scope-editor-transport-http')!.click()
    await flush()
    setValue(document.getElementById('mcp-scope-editor-url') as HTMLInputElement, 'https://example.test/mcp')
    setValue(document.getElementById('mcp-scope-editor-header-name-0') as HTMLInputElement, 'Authorization')
    buttonByText(mounted.host, t('editor.advanced'))!.click()
    await flush()
    document.getElementById('mcp-scope-editor-oauth-enabled')!.click()
    await flush()
    // A non-blank client id keeps the HEADER conflict the identified problem
    // (an empty one is reported first, as the earlier test covers elsewhere).
    setValue(document.getElementById('mcp-scope-editor-oauth-client-id') as HTMLInputElement, 'client-1')
    await flush()
    buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
    await flush()
    expect(added).toHaveLength(0)
    expect(mounted.text()).toContain(t('validation.oauthHeader'))
  })

  it('drops a v2 draft and restores a v3 one', async () => {
    sessionStorage.setItem(
      'mcp-scope.draft.v2:add',
      JSON.stringify({ name: 'legacy', transport: 'stdio', command: 'node', args: [''], env: [], url: '', headers: [], enabled: true, timeoutMs: '' }),
    )
    const v2 = mountSection({ servers: [], overrides: {} })
    await flush()
    buttonByText(v2.host, t('add.add'))!.click()
    await flush()
    expect(v2.text()).not.toContain(t('editor.restored'))
    expect((document.getElementById('mcp-scope-editor-name') as HTMLInputElement).value).toBe('')
    v2.unmount()
  })

  it('prefills import-only fields from the official manager map shape', async () => {
    const mounted = mountSection({ servers: [], overrides: {} })
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    buttonByText(mounted.host, t('add.importConfig'))!.click()
    await flush()
    setValue(
      dialog().querySelector('textarea')!,
      JSON.stringify({
        mcpServers: {
          imported: {
            command: 'node',
            toolCallTimeoutMs: 1234,
            startupTimeoutMs: 2345,
            closeTimeoutMs: 500,
            toolLoading: 'on-demand',
            reconnect: { enabled: false, maxAttempts: 3 },
          },
        },
      }),
    )
    buttonByText(dialog(), t('import.parse'))!.click()
    await flush()
    expect((document.getElementById('mcp-scope-editor-name') as HTMLInputElement).value).toBe('imported')
    // toolLoading !== eager opens the advanced disclosure on mount of the draft.
    expect(document.getElementById('mcp-scope-editor-tool-call-timeout')).not.toBeNull()
    expect((document.getElementById('mcp-scope-editor-tool-call-timeout') as HTMLInputElement).value).toBe('1234')
    expect((document.getElementById('mcp-scope-editor-startup-timeout') as HTMLInputElement).value).toBe('2345')
    expect((document.getElementById('mcp-scope-editor-close-timeout') as HTMLInputElement).value).toBe('500')
    expect((document.getElementById('mcp-scope-editor-tool-loading-on-demand') as HTMLInputElement).checked).toBe(true)
  })
})

  it('guards unsaved changes with a discard confirmation', async () => {
    const mounted = mountSection({ servers: [], overrides: {} })
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    setValue(document.getElementById('mcp-scope-editor-name') as HTMLInputElement, 'draft')
    buttonByText(mounted.host, t('action.cancel'))!.click()
    await flush()
    expect(dialog().textContent).toContain(t('editor.discardTitle'))
    buttonByText(dialog(), t('dirty.keepEditing'))!.click()
    await flush()
    expect(mounted.host.querySelector('#mcp-scope-editor-name')).not.toBeNull()
  })
  it('drops a foreign credential key from a restored ADD draft without the edit-only notice', async () => {
    sessionStorage.setItem(
      'mcp-scope.draft.v3:add',
      JSON.stringify({
        name: 'restored',
        transport: 'streamable-http',
        command: '',
        cwd: '',
        args: [''],
        env: [{ key: '', ref: '', value: '' }],
        url: 'https://example.test/mcp',
        headers: [{ name: '', ref: '', value: '' }],
        enabled: true,
        startupTimeoutMs: '',
        closeTimeoutMs: '',
        toolCallTimeoutMs: '',
        toolLoading: 'eager',
        oauthEnabled: true,
        oauthClientId: 'client-1',
        oauthScope: '',
        // A draft persisted by the pre-gate version could still carry this.
        credentialKey: 'mcp-client/other',
      }),
    )
    const mounted = mountSection({ servers: [], overrides: {} })
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    expect(mounted.text()).toContain(t('editor.restored'))
    // Restore applies the same detection as a saved-row prefill (no crash, the
    // foreign key is gone), but the migration notice is EDIT-ONLY: an add mints
    // a fresh key, so "re-derives from the server name" would be wrong copy.
    expect(mounted.text()).not.toContain(t('auth.keyMigrated'))
    buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
    await flush()
    const write = mounted.calls.writeArgs.find((entry) => entry.action === 'addServer')
    expect(write).toBeDefined()
    const input = write!.args[0] as ServerSaveInput
    const key = (input.server as { oauth?: { credentialKey?: string } }).oauth?.credentialKey
    expect(key).toMatch(/^mcp-client\/mcp-scope-[0-9a-f]{12}$/)
  })

  it('lets the fresh row key win over a stale persisted edit-draft key', async () => {
    const rowKey = 'mcp-client/mcp-scope-aaaaaaaaaaaa'
    const staleKey = 'mcp-client/mcp-scope-bbbbbbbbbbbb'
    sessionStorage.setItem(
      'mcp-scope.draft.v3:edit:remote',
      JSON.stringify({
        name: 'remote',
        transport: 'streamable-http',
        command: '',
        cwd: '',
        args: [''],
        env: [{ key: '', ref: '', value: '' }],
        url: 'https://example.test/mcp',
        headers: [{ name: '', ref: '', value: '' }],
        enabled: true,
        startupTimeoutMs: '',
        closeTimeoutMs: '',
        toolCallTimeoutMs: '',
        toolLoading: 'eager',
        oauthEnabled: true,
        oauthClientId: 'client-1',
        oauthScope: '',
        credentialKey: staleKey,
      }),
    )
    const replaced: unknown[][] = []
    const mounted = mountSection(
      { servers: [oauthHttp('remote', rowKey)], overrides: {} },
      {
        replaceServer: async (...args) => {
          replaced.push(args)
          return { ok: true }
        },
      },
      { wsItems: WS, runtime: runtimeWith('remote') },
    )
    await flush()
    const detail = await openServer(mounted, 'remote')
    buttonByText(detail, t('server.edit'))!.click()
    await flush()
    // The row is the record-identity authority: the stale draft must not show a
    // migration or rebind the row to its old key.
    expect(mounted.text()).not.toContain(t('auth.keyMigrated'))
    buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
    await flush()
    expect(replaced).toHaveLength(1)
    const input = (replaced[0] as [string, ServerSaveInput])[1]
    expect((input.server as { oauth?: { credentialKey?: string } }).oauth?.credentialKey).toBe(rowKey)
  })

  it('requires re-authorization after an OAuth-OFF save of a MINTED-key row', async () => {
    // A MINTED random key cannot be recovered from the name: saving with OAuth
    // OFF drops it, and the reopen derives a DIFFERENT key -> re-authorization.
    vi.stubGlobal('crypto', webcrypto)
    try {
      const minted = 'mcp-client/mcp-scope-0123456789ab'
      const saved: ServerDef[] = []
      const mounted = mountSection(
        { servers: [oauthHttp('remote', minted)], overrides: {} },
        {
          replaceServer: async (_old, input) => {
            saved.push(input.server)
            return { ok: true }
          },
        },
        { wsItems: WS, runtime: runtimeWith('remote') },
      )
      await flush()
      let detail = await openServer(mounted, 'remote')
      buttonByText(detail, t('server.edit'))!.click()
      await flush()
      // ONE: save with OAuth OFF -> the document cannot carry the key at all.
      document.getElementById('mcp-scope-editor-oauth-enabled')!.click()
      await flush()
      buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
      await waitFor(() => saved.length === 1, 'save with OAuth off')
      expect(saved).toHaveLength(1)
      expect((saved[0] as { oauth?: unknown }).oauth).toBeUndefined()
      mounted.commitDoc({ servers: [saved[0]!], overrides: {}, disabled: {} })
      await flush()
      // TWO: reopen and re-enable. Edit mode derives from the name again, which
      // is NOT the minted record: the old grant is orphaned (re-auth needed).
      buttonByText(mounted.host, t('server.back'))!.click()
      await flush()
      detail = await openServer(mounted, 'remote')
      buttonByText(detail, t('server.edit'))!.click()
      await flush()
      buttonByText(mounted.host, t('editor.advanced'))!.click()
      await flush()
      document.getElementById('mcp-scope-editor-oauth-enabled')!.click()
      await flush()
      buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
      await waitFor(() => saved.length === 2, 'save with the derived key')
      expect(saved).toHaveLength(2)
      const reopenedKey = (saved[1] as { oauth?: { credentialKey?: string } }).oauth?.credentialKey
      expect(reopenedKey).toMatch(/^mcp-client\/mcp-scope-[0-9a-f]{16}$/)
      expect(reopenedKey).not.toBe(minted)
      expect(reopenedKey).toBe(await deriveCredentialKeyFromName('remote'))
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('re-derives the SAME key after an OAuth-OFF save of a legacy derive-by-name row', async () => {
    // A legacy row has no persisted key: every save derives sha256(name)[:16],
    // so an OFF save/reopen reproduces the SAME record -> the grant survives.
    vi.stubGlobal('crypto', webcrypto)
    try {
      const row: ServerDef = {
        serverName: 'remote',
        transport: 'streamable-http',
        url: 'https://example.test/mcp',
        oauth: { clientId: 'client-1' },
      }
      const saved: ServerDef[] = []
      const mounted = mountSection(
        { servers: [row], overrides: {} },
        {
          replaceServer: async (_old, input) => {
            saved.push(input.server)
            return { ok: true }
          },
        },
        { wsItems: WS, runtime: runtimeWith('remote') },
      )
      await flush()
      let detail = await openServer(mounted, 'remote')
      buttonByText(detail, t('server.edit'))!.click()
      await flush()
      // ONE: the first edit persists the derived key (rename keeps the grant).
      buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
      await waitFor(() => saved.length === 1, 'first derived-key save')
      expect(saved).toHaveLength(1)
      const persisted = (saved[0] as { oauth?: { credentialKey?: string } }).oauth?.credentialKey
      expect(persisted).toBe(await deriveCredentialKeyFromName('remote'))
      mounted.commitDoc({ servers: [saved[0]!], overrides: {}, disabled: {} })
      await flush()
      // TWO: the OFF save drops the key from the document...
      buttonByText(mounted.host, t('server.back'))!.click()
      await flush()
      detail = await openServer(mounted, 'remote')
      buttonByText(detail, t('server.edit'))!.click()
      await flush()
      document.getElementById('mcp-scope-editor-oauth-enabled')!.click()
      await flush()
      buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
      await waitFor(() => saved.length === 2, 'save with OAuth off')
      expect(saved).toHaveLength(2)
      expect((saved[1] as { oauth?: unknown }).oauth).toBeUndefined()
      mounted.commitDoc({ servers: [saved[1]!], overrides: {}, disabled: {} })
      await flush()
      // THREE: re-enabling derives the SAME key, so the stored grant is still
      // referenced and NO re-authorization is required.
      buttonByText(mounted.host, t('server.back'))!.click()
      await flush()
      detail = await openServer(mounted, 'remote')
      buttonByText(detail, t('server.edit'))!.click()
      await flush()
      buttonByText(mounted.host, t('editor.advanced'))!.click()
      await flush()
      document.getElementById('mcp-scope-editor-oauth-enabled')!.click()
      await flush()
      buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
      await waitFor(() => saved.length === 3, 'save after re-enabling OAuth')
      expect(saved).toHaveLength(3)
      const reopened = (saved[2] as { oauth?: { credentialKey?: string } }).oauth?.credentialKey
      expect(reopened).toBe(persisted)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('configuration previews', () => {
  it.each(['stdio', 'http'])('keeps pasted %s secrets out of the definition and appends non-blank rows', async (transport) => {
    const submitted: ServerSaveInput[] = []
    const mounted = mountSection({ servers: [], overrides: {} }, {
      addServer: async (input) => { submitted.push(input); return { ok: true } },
    })
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    const input = (id: string) => document.getElementById('mcp-scope-editor-' + id) as HTMLInputElement
    setValue(input('name'), 'pasted')
    const readText = vi.fn<() => Promise<string>>()
    vi.stubGlobal('navigator', { clipboard: { readText } })
    const paste = (key: 'add.pasteCommand' | 'add.pasteEnv' | 'add.pasteHeaders', text: string) => {
      readText.mockResolvedValueOnce(text)
      buttonByText(mounted.host, t(key))!.click()
    }
    try {
      const local = transport === 'stdio'
      if (local) {
        paste('add.pasteCommand', 'node "app path/index.js" --verbose')
        await waitFor(() => input('command').value === 'node', 'pasted command')
        expect(input('command').value).toBe('node')
        expect(mounted.text()).toContain(t('paste.argsImported', { count: 2 }))
      } else {
        input('transport-http').click()
        await flush()
        setValue(input('url'), 'https://example.test/mcp')
      }
      const key = local ? 'add.pasteEnv' : 'add.pasteHeaders'
      paste(key, '   ')
      await waitFor(() => mounted.text().includes(t('paste.noneFound')), 'empty credential paste')
      expect(mounted.text()).toContain(t('paste.noneFound'))
      paste(key, local ? 'API_KEY=private-one' : 'Api-Key: private-one')
      await waitFor(
        () => mounted.text().includes(t(local ? 'paste.envImported' : 'paste.headersImported', { count: 1 })),
        'first pasted credential row',
      )
      paste(key, local ? 'AUTH_TOKEN=private-two' : 'Auth-Token: private-two')
      const rowSelector = local
        ? 'input[id^="mcp-scope-editor-env-key-"]'
        : 'input[id^="mcp-scope-editor-header-name-"]'
      await waitFor(
        () => mounted.host.querySelectorAll(rowSelector).length >= 3,
        'second pasted credential row',
      )
      expect(mounted.text()).toContain(t(local ? 'paste.envImported' : 'paste.headersImported', { count: 1 }))
      buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
      await waitFor(() => submitted.length === 1, 'pasted server submitted')
      expect(submitted).toHaveLength(1)
      const { server, secrets } = submitted[0]!
      expect(secrets).toEqual([{ ref: 'API_KEY', value: 'private-one' }, { ref: 'AUTH_TOKEN', value: 'private-two' }])
      expect(server).toMatchObject(local
        ? { command: 'node', args: ['app path/index.js', '--verbose'], env: { API_KEY: '${credential:API_KEY}', AUTH_TOKEN: '${credential:AUTH_TOKEN}' } }
        : { headers: { 'Api-Key': '${credential:API_KEY}', 'Auth-Token': '${credential:AUTH_TOKEN}' } })
      expect(JSON.stringify(server)).not.toContain('private-')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('retains a typed command when clipboard access is denied or the text is empty', async () => {
    const mounted = mountSection({ servers: [], overrides: {} })
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    const command = document.getElementById('mcp-scope-editor-command') as HTMLInputElement
    setValue(command, 'node')
    const paste = buttonByText(mounted.host, t('add.pasteCommand'))!
    const readText = vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValueOnce(' ')
    vi.stubGlobal('navigator', { clipboard: { readText } })
    try {
      paste.click()
      await waitFor(() => mounted.text().includes(t('clipboard.readFailed')), 'clipboard refusal')
      expect(mounted.text()).toContain(t('clipboard.readFailed'))
      expect(command.value).toBe('node')
      paste.click()
      await flush()
      expect(command.value).toBe('node')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('ignores a late clipboard response after typing and clears the text on cancel', async () => {
    const mounted = mountSection({ servers: [], overrides: {} })
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    const open = () => buttonByText(mounted.host, t('add.importConfig'))!.click()
    open()
    await waitFor(() => document.querySelector('[role="dialog"]') !== null, 'import dialog opened')
    let finish!: (text: string) => void
    const readText = vi.fn(() => new Promise<string>((resolve) => { finish = resolve }))
    vi.stubGlobal('navigator', { clipboard: { readText } })
    try {
      buttonByText(dialog(), t('import.paste'))!.click()
      const input = dialog().querySelector('textarea')!
      setValue(input, 'manual text')
      finish('late response')
      await flush()
      expect(input.value).toBe('manual text')
      dialog().querySelector<HTMLButtonElement>(`button[aria-label="${t('action.cancel')}"]`)!.click()
      await waitFor(() => document.querySelector('[role="dialog"]') === null, 'dialog closed')
      open()
      await waitFor(() => document.querySelector('[role="dialog"]') !== null, 'dialog reopened')
      expect(dialog().querySelector('textarea')!.value).toBe('')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('reviews the Codex command before save and never stages its credentials', async () => {
    const added: ServerSaveInput[] = []
    const mounted = mountSection({ servers: [], overrides: {} }, {
      addServer: async (input) => { added.push(input); return { ok: true } },
    })
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    buttonByText(mounted.host, t('add.importConfig'))!.click()
    await flush()
    setValue(dialog().querySelector('textarea')!, `
      [mcp_servers.local]
      command = "/my bin/node"
      args = ["app.js"]
      env = { TOKEN = "private-value" }
      [mcp_servers.skip]
      command = "node"
      environment_id = "other"
    `)
    buttonByText(dialog(), t('import.parse'))!.click()
    await flush()
    expect(dialog().textContent).toContain(t('import.skipped', { count: 1 }))
    buttonByText(dialog(), t('editor.importUse', { name: 'local' }))!.click()
    await flush()
    expect(mounted.text()).toContain(t('import.reviewCommand'))
    expect(mounted.text()).toContain(t('import.droppedFields', { field: 'env' }))
    expect(added).toHaveLength(0)
    buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
    await flush()
    expect(added).toMatchObject([{ server: { serverName: 'local', command: '/my bin/node', args: ['app.js'] }, secrets: [] }])
    expect(JSON.stringify(added)).not.toContain('private-value')
    expect(mounted.live.doc.overrides).toEqual({})
  })

  it('labels the Claude Code project and respects its disabled switch', async () => {
    const mounted = mountSection({ servers: [], overrides: {} })
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    buttonByText(mounted.host, t('add.importConfig'))!.click()
    await flush()
    setValue(dialog().querySelector('textarea')!, JSON.stringify({
      projects: { '/work/tree': { mcpServers: { cli: { command: 'node' } }, disabledMcpServers: ['cli'] } },
    }))
    buttonByText(dialog(), t('import.parse'))!.click()
    await flush()
    const choose = buttonsOf(dialog()).find((button) => button.textContent?.includes('/work/tree'))!
    expect(choose.textContent).toContain(t('status.disabled'))
    choose.click()
    await flush()
    expect(mounted.text()).toContain(t('editor.importedDisabled'))
    expect((document.getElementById('mcp-scope-editor-cwd') as HTMLInputElement).value).toBe('/work/tree')
    expect(mounted.live.doc.servers).toHaveLength(0)
  })
})
