// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {} from '../../src/client/index.ts'
import { cleanupSections } from '../support/section-harness.tsx'
import { zh } from '../../src/client/locales.ts'
import {
  buttonByText,
  dialog,
  flush,
  labelCheckbox,
  mountSection,
  openImport,
  setValue,
  t,
  waitFor,
  WS,
} from '../support/section-kit.ts'
import type { ImportItemView, ImportScanView, ImportSourceView } from '../../src/shared/wire.ts'

const ID = (n: number): string => 'imp_' + n.toString(16).padStart(32, '0')
const DIGEST = (n: number): string => n.toString(16).padStart(64, '0')

const httpDef = (url = 'https://example.test/mcp') => ({ transport: 'streamable-http' as const, url })
const stdioDef = (command = 'node', args = ['server.js'], cwd = '/work') => ({
  transport: 'stdio' as const,
  command,
  args,
  cwd,
})

const item = (
  id: string,
  name: string,
  definition: ImportItemView['definition'],
  extra: Partial<ImportItemView> = {},
): ImportItemView => ({
  id,
  digest: DIGEST(1),
  name,
  disabled: false,
  ...(definition === undefined ? {} : { definition }),
  ...extra,
})

const read = (kind: 'codex' | 'claude-code', servers: ImportItemView[]): ImportSourceView => ({
  kind,
  path: '/home/u/' + kind,
  state: 'read',
  servers,
})
const missing = (kind: 'codex' | 'claude-code'): ImportSourceView => ({
  kind,
  path: '/home/u/' + kind,
  state: 'missing',
})
const scan = (codex: ImportSourceView, claude: ImportSourceView, workspaceIds = ['ws-a', 'ws-b']): ImportScanView => ({
  v: 1,
  workspaceIds,
  sources: [codex, claude],
})

const emptyClaude = (): ImportSourceView => ({ kind: 'claude-code', path: '/home/u/.claude.json', state: 'missing' })

function checkboxes(root: ParentNode): HTMLInputElement[] {
  return Array.from(root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
}

const previewScan = (): ImportScanView => {
  const codex = read('codex', [
    item(ID(1), 'alpha', stdioDef(), { digest: DIGEST(1) }),
    item(ID(2), 'beta', httpDef(), { digest: DIGEST(2) }),
    item(ID(3), 'gamma', httpDef(), { disabled: true, digest: DIGEST(3) }),
    item(ID(4), 'project', httpDef(), { project: '/repo/app', digest: DIGEST(4) }),
    item(ID(5), 'blocked', undefined, {
      blocked: { kind: 'name-taken', detail: 'old' },
      digest: DIGEST(5),
    }),
    item(ID(6), 'beta', httpDef(), { digest: DIGEST(6) }),
  ])
  return scan(codex, missing('claude-code'))
}

afterEach(() => {
  cleanupSections()
  sessionStorage.clear()
})

describe('host-file import dialog and write flow', () => {
  it('keeps an unfinished Add form intact across cancellation and a separate batch import', async () => {
    const value = scan(read('codex', [item(ID(1), 'alpha', httpDef())]), emptyClaude())
    const mounted = mountSection({ servers: [], overrides: {} }, {
      scanServerImports: async () => ({ ok: true, value }),
    })
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    const field = mounted.host.querySelector<HTMLInputElement>('#mcp-scope-editor-name')!
    setValue(field, 'unsaved')
    await flush()
    const trigger = buttonByText(mounted.host, t('importScan.action'))!
    trigger.focus()
    const first = await openImport(mounted)
    await waitFor(
      () => buttonByText(first, t('importScan.import', { count: 1 })) !== undefined,
      'import preview ready',
    )
    buttonByText(first, t('action.cancel'))!.click()
    await flush()
    expect(document.activeElement).toBe(trigger)
    expect(mounted.calls.writes).toEqual([])
    const panel = await openImport(mounted)
    await waitFor(
      () => buttonByText(panel, t('importScan.import', { count: 1 })) !== undefined,
      'import preview ready',
    )
    buttonByText(panel, t('importScan.import', { count: 1 }))!.click()
    await waitFor(() => buttonByText(panel, t('importScan.result.done')) !== undefined, 'import result page')
    buttonByText(panel, t('importScan.result.done'))!.click()
    await waitFor(() => document.activeElement === trigger, 'focus restored to import trigger')
    expect(mounted.calls.writes).toEqual(['importServers'])
    expect(mounted.host.contains(field)).toBe(true)
    expect(field.value).toBe('unsaved')
    expect(document.activeElement).toBe(trigger)
  })

  it('requires a fresh review when a different same-name project appears at the same count', async () => {
    const view = (n: number) => scan(
      read('codex', [item(ID(1), 'alpha', httpDef())]),
      read('claude-code', [item(ID(n), 'alpha', httpDef(), { project: '/repo/' + n })]),
    )
    let n = 1
    const mounted = mountSection({ servers: [], overrides: {} }, {
      scanServerImports: async () => ({ ok: true, value: view(++n) }),
    })
    await flush()
    const panel = await openImport(mounted)
    await waitFor(
      () => buttonByText(panel, t('importScan.import', { count: 1 })) !== undefined,
      'import preview ready',
    )
    buttonByText(panel, t('importScan.import', { count: 1 }))!.click()
    await waitFor(() => panel.textContent?.includes(t('importScan.stale')) === true, 'stale preview')
    expect(mounted.calls.writes).toEqual([])
    expect(panel.textContent).toContain(t('importScan.stale'))
    expect(panel.textContent).toContain(t('importScan.project', { project: '3' }))
  })

  it('scans, previews sources/project groups/tags/blocked reasons, keeps risk inline, writes atomically and shows results', async () => {
    let scanCall = 0
    const first = previewScan()
    const fresh = previewScan()
    const importServers = vi.fn(async (input: unknown) => {
      const typed = input as { servers: { id: string; name: string }[]; workspaceIds: string[] }
      return {
        ok: true as const,
        results: typed.servers.map((server) => ({
          id: server.id,
          name: server.name,
          status: 'imported' as const,
        })),
        enabledWorkspaces: new Set(typed.workspaceIds).size,
      }
    })
    const mounted = mountSection(
      { servers: [], overrides: {} },
      {
        scanServerImports: async () => {
          scanCall += 1
          return { ok: true, value: scanCall === 1 ? first : fresh }
        },
        importServers: importServers as never,
      },
      { wsItems: WS },
    )
    await flush()
    const panel = await openImport(mounted)
    await waitFor(
      () => panel.textContent?.includes(t('importScan.source.codex')) === true,
      'import preview ready',
    )
    expect(mounted.calls.scans).toBe(1)
    expect(document.activeElement, 'focus starts inside the dialog').toBeDefined()
    expect(panel.contains(document.activeElement)).toBe(true)

    const text = panel.textContent ?? ''
    expect(text).toContain(t('importScan.source.codex'))
    expect(text).toContain(t('importScan.source.claudeCode'))
    expect(text).toContain(t('importScan.file.missing', { path: '/home/u/claude-code' }))
    expect(text).toContain(t('importScan.project', { project: 'app' }))
    expect(text).toContain(t('importScan.tag.blocked'))
    expect(text).toContain(t('importScan.tag.disabled'))
    expect(text).toContain(t('importScan.tag.sameName'))
    expect(text).toContain(t('importScan.blocked.name-taken.detail', { detail: 'old' }))
    expect(text).toContain(t('importScan.disabledHint'))
    expect(text).toContain(t('importScan.sameNameHint'))
    expect(text).toContain(t('importScan.enableAllHint', { count: 2 }))
    expect(text).not.toContain(t('importScan.noImportable'))

    // Default picks: alpha + first beta; disabled/project/blocked/same-name second are unchecked.
    const alpha = labelCheckbox(panel, 'alpha')
    const beta = Array.from(panel.querySelectorAll<HTMLLabelElement>('label')).find(
      (label) => (label.textContent ?? '').trim() === 'beta',
    )
    expect(alpha.checked).toBe(true)
    expect(labelCheckbox(panel, 'gamma').checked).toBe(false)
    expect(labelCheckbox(panel, 'project').checked).toBe(false)
    expect(labelCheckbox(panel, 'blocked').checked).toBe(false)
    // The second beta is the last beta checkbox in the list.
    const betaCheckboxes = checkboxes(panel).filter((box) => {
      const label = panel.querySelector('label[for="' + box.id + '"]')
      return (label?.textContent ?? '').trim() === 'beta'
    })
    expect(betaCheckboxes.map((box) => box.checked)).toEqual([true, false])
    expect(beta).toBeDefined()

    // Same-name mutex: pick the second beta, which unchecks the first.
    betaCheckboxes[1]!.click()
    await flush()
    expect(betaCheckboxes.map((box) => box.checked)).toEqual([false, true])
    // Put alpha and beta back for the import.
    betaCheckboxes[0]!.click()
    await flush()
    expect(betaCheckboxes.map((box) => box.checked)).toEqual([true, false])

    // The stdio pick triggers the inline risk step.
    buttonByText(panel, t('importScan.import', { count: 2 }))!.click()
    await flush()
    expect(panel.textContent).toContain(t('importScan.riskTitle'))
    const riskText = panel.textContent ?? ''
    expect(riskText).toContain('node')
    expect(riskText).toContain('server.js')
    expect(riskText).toContain('/work')
    const ack = labelCheckbox(panel, t('importScan.riskAck'))
    expect(ack.checked).toBe(false)
    expect(document.activeElement).toBe(ack)
    const confirm = buttonByText(panel, t('importScan.import', { count: 2 }))!
    expect(confirm.disabled).toBe(true)
    ack.click()
    await flush()
    expect(confirm.disabled).toBe(false)

    // Escape cancels the risk step, preserves picks, and returns focus to Import.
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    document.dispatchEvent(escape)
    await flush()
    expect(panel.textContent).not.toContain(t('importScan.riskTitle'))
    expect(panel.textContent).toContain(t('importScan.intro'))
    expect(labelCheckbox(panel, 'alpha').checked).toBe(true)
    expect(document.activeElement).toBe(buttonByText(panel, t('importScan.import', { count: 2 })))

    // Re-entering risk resets the acknowledgement, then confirm runs the forced second scan + write.
    buttonByText(panel, t('importScan.import', { count: 2 }))!.click()
    await flush()
    expect(labelCheckbox(panel, t('importScan.riskAck')).checked).toBe(false)
    labelCheckbox(panel, t('importScan.riskAck')).click()
    await flush()
    buttonByText(panel, t('importScan.import', { count: 2 }))!.click()
    await waitFor(() => panel.textContent?.includes(t('importScan.result.title')) === true, 'import results')
    expect(mounted.calls.scans).toBe(2)
    expect(importServers).toHaveBeenCalledTimes(1)
    const input = importServers.mock.calls[0]![0] as {
      servers: { id: string; name: string; definition: unknown }[]
      workspaceIds: string[]
    }
    expect(input.servers.map((server) => server.name)).toEqual(['alpha', 'beta'])
    expect(input.servers[0]!.definition).toEqual(stdioDef())
    expect(input.workspaceIds).toEqual(['ws-a', 'ws-b'])

    const resultText = panel.textContent ?? ''
    expect(resultText).toContain(t('importScan.result.title'))
    expect(resultText).toContain(t('importScan.result.summary', { imported: 2, skipped: 0 }))
    expect(resultText).toContain(t('importScan.result.enabledAll', { count: 2 }))
    expect(resultText).toContain(t('importScan.result.futureHint'))
    expect(resultText).toContain(t('importScan.result.outsideHint'))
    expect(resultText).toContain('alpha')
    expect(resultText).toContain('beta')
    const done = buttonByText(panel, t('importScan.result.done'))!
    expect(document.activeElement).toBe(done)
    const results = panel.querySelector('ul[aria-label]')
    expect(results).not.toBeNull()
    expect(done.getAttribute('aria-describedby')?.split(' ')).toContain(results!.id)
    done.click()
    await waitFor(
      () => document.querySelector('[role="dialog"]') === null
        && mounted.calls.refresh.some((entry) => entry.silent === false),
      'dialog closed after done',
    )
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(mounted.calls.refresh.some((entry) => entry.silent === false)).toBe(true)
  })

  it('keeps a partial import with merged skip/import results in original pick order', async () => {
    const initial = scan(
      read('codex', [
        item(ID(1), 'alpha', httpDef(), { digest: DIGEST(1) }),
        item(ID(2), 'beta', httpDef(), { digest: DIGEST(2) }),
      ]),
      emptyClaude(),
    )
    const fresh = scan(
      read('codex', [
        item(ID(1), 'alpha', httpDef(), { digest: DIGEST(9) }),
        item(ID(2), 'beta', httpDef(), { digest: DIGEST(2) }),
      ]),
      emptyClaude(),
      ['ws-a', 'ws-b', 'ws-c'],
    )
    let scanCall = 0
    const importServers = vi.fn(async (input: unknown) => {
      const typed = input as { servers: { id: string; name: string }[]; workspaceIds: string[] }
      return {
        ok: true as const,
        results: typed.servers.map((server) => ({ id: server.id, name: server.name, status: 'imported' as const })),
        enabledWorkspaces: typed.workspaceIds.length,
      }
    })
    const mounted = mountSection(
      { servers: [], overrides: {} },
      {
        scanServerImports: async () => {
          scanCall += 1
          return { ok: true, value: scanCall === 1 ? initial : fresh }
        },
        importServers: importServers as never,
      },
    )
    await flush()
    const panel = await openImport(mounted)
    await waitFor(
      () => buttonByText(panel, t('importScan.import', { count: 2 })) !== undefined,
      'import preview ready',
    )
    buttonByText(panel, t('importScan.import', { count: 2 }))!.click()
    await waitFor(() => panel.textContent?.includes(t('importScan.result.title')) === true, 'import results')
    expect(importServers).toHaveBeenCalledTimes(1)
    const input = importServers.mock.calls[0]![0] as { servers: { name: string }[] }
    expect(input.servers.map((server) => server.name)).toEqual(['beta'])
    const text = panel.textContent ?? ''
    expect(text).toContain(t('importScan.result.summary', { imported: 1, skipped: 1 }))
    expect(text).toContain(t('importScan.skip.changed'))
    expect(text.indexOf('alpha')).toBeLessThan(text.indexOf('beta'))
    expect(text).toContain(t('importScan.result.enabledAll', { count: 3 }))
  })

  it('returns to a stale preview with reset picks and no write when every picked item changed', async () => {
    const initial = scan(
      read('codex', [item(ID(1), 'alpha', httpDef(), { digest: DIGEST(1) })]),
      emptyClaude(),
    )
    const fresh = scan(
      read('codex', [item(ID(2), 'beta', httpDef(), { digest: DIGEST(2) })]),
      emptyClaude(),
    )
    let scanCall = 0
    const importServers = vi.fn(async () => ({ ok: true as const, results: [], enabledWorkspaces: 0 }))
    const mounted = mountSection(
      { servers: [], overrides: {} },
      {
        scanServerImports: async () => {
          scanCall += 1
          return { ok: true, value: scanCall === 1 ? initial : fresh }
        },
        importServers: importServers as never,
      },
    )
    await flush()
    const panel = await openImport(mounted)
    await waitFor(
      () => buttonByText(panel, t('importScan.import', { count: 1 })) !== undefined,
      'import preview ready',
    )
    buttonByText(panel, t('importScan.import', { count: 1 }))!.click()
    await waitFor(() => panel.textContent?.includes(t('importScan.stale')) === true, 'stale preview')
    expect(importServers).not.toHaveBeenCalled()
    expect(mounted.calls.scans).toBe(2)
    expect(panel.textContent).toContain(t('importScan.stale'))
    expect(panel.textContent).not.toContain(t('importScan.result.title'))
    expect(labelCheckbox(panel, 'beta').checked).toBe(true)
    expect(panel.textContent).not.toContain('alpha')
  })

  it('maps a scan failure to a fixed error with Retry, then opens the preview', async () => {
    let scanCall = 0
    const mounted = mountSection(
      { servers: [], overrides: {} },
      {
        scanServerImports: async () => {
          scanCall += 1
          if (scanCall === 1) return { ok: false as const, code: 'timeout' as const }
          return { ok: true as const, value: previewScan() }
        },
      },
    )
    await flush()
    const panel = await openImport(mounted)
    await waitFor(
      () => panel.textContent?.includes(t('importScan.error.timeout')) === true,
      'scan failure',
    )
    expect(panel.textContent).toContain(t('importScan.error.timeout'))
    expect(panel.textContent).not.toContain('raw host')
    const retry = buttonByText(panel, t('action.retry'))!
    expect(document.activeElement).toBe(retry)
    retry.click()
    await waitFor(() => panel.textContent?.includes(t('importScan.intro')) === true, 'preview after retry')
    expect(mounted.calls.scans).toBe(2)
    expect(panel.textContent).toContain(t('importScan.intro'))
    expect(labelCheckbox(panel, 'alpha').checked).toBe(true)
  })

  it('keeps the preview with picks and a fixed error when the forced second scan fails', async () => {
    const view = scan(
      read('codex', [item(ID(1), 'alpha', httpDef(), { digest: DIGEST(1) })]),
      emptyClaude(),
    )
    let scanCall = 0
    const importServers = vi.fn(async () => ({ ok: true as const, results: [], enabledWorkspaces: 0 }))
    const mounted = mountSection(
      { servers: [], overrides: {} },
      {
        scanServerImports: async () => {
          scanCall += 1
          if (scanCall === 1) return { ok: true as const, value: view }
          return { ok: false as const, code: 'timeout' as const }
        },
        importServers: importServers as never,
      },
    )
    await flush()
    const panel = await openImport(mounted)
    await waitFor(
      () => buttonByText(panel, t('importScan.import', { count: 1 })) !== undefined,
      'import preview ready',
    )
    buttonByText(panel, t('importScan.import', { count: 1 }))!.click()
    await waitFor(
      () => panel.textContent?.includes(t('importScan.error.timeout')) === true,
      'second scan failure',
    )
    expect(mounted.calls.scans).toBe(2)
    expect(importServers).not.toHaveBeenCalled()
    expect(panel.textContent).toContain(t('importScan.error.timeout'))
    expect(panel.textContent).toContain(t('importScan.intro'))
    expect(panel.textContent).not.toContain(t('importScan.result.title'))
    const alpha = labelCheckbox(panel, 'alpha')
    expect(alpha.checked).toBe(true)
    expect(alpha.disabled).toBe(false)
    expect(buttonByText(panel, t('importScan.import', { count: 1 }))!.disabled).toBe(false)
  })

  it('locks close, picks and action buttons while the forced second scan is in flight', async () => {
    const view = scan(
      read('codex', [item(ID(1), 'alpha', httpDef(), { digest: DIGEST(1) })]),
      emptyClaude(),
    )
    let resolveSecond!: (value: { ok: true; value: ImportScanView }) => void
    const second = new Promise<{ ok: true; value: ImportScanView }>((resolve) => {
      resolveSecond = resolve
    })
    let scanCall = 0
    const mounted = mountSection(
      { servers: [], overrides: {} },
      {
        scanServerImports: async () => {
          scanCall += 1
          if (scanCall === 1) return { ok: true as const, value: view }
          return second
        },
      },
    )
    await flush()
    const panel = await openImport(mounted)
    await waitFor(
      () => buttonByText(panel, t('importScan.import', { count: 1 })) !== undefined,
      'import preview ready',
    )
    buttonByText(panel, t('importScan.import', { count: 1 }))!.click()
    await flush()
    expect(panel.textContent).toContain(t('importScan.importing'))
    const closeX = panel.querySelector<HTMLButtonElement>(
      'button[aria-label="' + t('importScan.close') + '"]',
    )!
    expect(closeX.disabled).toBe(true)
    expect(buttonByText(panel, t('action.cancel'))!.disabled).toBe(true)
    expect(buttonByText(panel, t('importScan.rescan'))!.disabled).toBe(true)
    expect(buttonByText(panel, t('importScan.importing'))!.disabled).toBe(true)
    expect(labelCheckbox(panel, 'alpha').disabled).toBe(true)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flush()
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
    resolveSecond({ ok: true, value: view })
    await waitFor(() => panel.textContent?.includes(t('importScan.result.title')) === true, 'import results')
    expect(panel.textContent).toContain(t('importScan.result.title'))
  })

  it('shows enabled-in-all 0 plus the no-workspace hint in the N=0 result', async () => {
    const view = scan(
      read('codex', [item(ID(1), 'alpha', httpDef(), { digest: DIGEST(1) })]),
      emptyClaude(),
      [],
    )
    const mounted = mountSection(
      { servers: [], overrides: {} },
      {
        scanServerImports: async () => ({ ok: true as const, value: view }),
        importServers: async () =>
          ({
            ok: true as const,
            results: [{ id: ID(1), name: 'alpha', status: 'imported' as const }],
            enabledWorkspaces: 0,
          }) as never,
      },
    )
    await flush()
    const panel = await openImport(mounted)
    await waitFor(
      () => buttonByText(panel, t('importScan.import', { count: 1 })) !== undefined,
      'import preview ready',
    )
    buttonByText(panel, t('importScan.import', { count: 1 }))!.click()
    await waitFor(
      () => panel.textContent?.includes(t('importScan.result.enabledAll', { count: 0 })) === true,
      'import results',
    )
    expect(panel.textContent).toContain(t('importScan.result.enabledAll', { count: 0 }))
    expect(panel.textContent).toContain(t('importScan.result.enabledNone'))
  })

  it('forces a third stale preview when the controller returns only skipped results', async () => {
    const view = scan(
      read('codex', [item(ID(1), 'alpha', httpDef(), { digest: DIGEST(1) })]),
      emptyClaude(),
    )
    let scanCall = 0
    const mounted = mountSection(
      { servers: [], overrides: {} },
      {
        scanServerImports: async () => {
          scanCall += 1
          return { ok: true as const, value: view }
        },
        importServers: async () =>
          ({
            ok: true as const,
            results: [{ id: ID(1), name: 'alpha', status: 'skipped' as const, code: 'name-taken' as const }],
            enabledWorkspaces: 0,
          }) as never,
      },
    )
    await flush()
    const panel = await openImport(mounted)
    await waitFor(
      () => buttonByText(panel, t('importScan.import', { count: 1 })) !== undefined,
      'import preview ready',
    )
    buttonByText(panel, t('importScan.import', { count: 1 }))!.click()
    await waitFor(() => panel.textContent?.includes(t('importScan.stale')) === true, 'third stale preview')
    expect(mounted.calls.scans).toBe(3)
    expect(panel.textContent).toContain(t('importScan.stale'))
    expect(panel.textContent).not.toContain(t('importScan.result.title'))
    expect(labelCheckbox(panel, 'alpha').checked).toBe(true)
  })

  it('keeps the preview open with a fixed conflict error if the controller refuses, preserving picks', async () => {
    const view = scan(
      read('codex', [item(ID(1), 'alpha', httpDef(), { digest: DIGEST(1) })]),
      emptyClaude(),
    )
    let scanCall = 0
    const importServers = vi.fn(async () => ({ ok: false as const, reason: 'conflict' as const }))
    const mounted = mountSection(
      { servers: [], overrides: {} },
      {
        scanServerImports: async () => {
          scanCall += 1
          return { ok: true as const, value: view }
        },
        importServers: importServers as never,
      },
    )
    await flush()
    const panel = await openImport(mounted)
    await waitFor(
      () => buttonByText(panel, t('importScan.import', { count: 1 })) !== undefined,
      'import preview ready',
    )
    buttonByText(panel, t('importScan.import', { count: 1 }))!.click()
    await waitFor(() => panel.textContent?.includes(t('importScan.error.conflict')) === true, 'import conflict')
    expect(importServers).toHaveBeenCalledTimes(1)
    expect(panel.textContent).toContain(t('importScan.error.conflict'))
    expect(labelCheckbox(panel, 'alpha').checked).toBe(true)
    expect(panel.textContent).toContain(t('importScan.intro'))
    expect(panel.textContent).not.toContain(t('importScan.result.title'))
    // Closing returns to the section list.
    buttonByText(panel, t('action.cancel'))!.click()
    await flush()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('renders zh copy without missing locale keys', async () => {
    const view = scan(
      read('codex', [
        item(ID(1), 'alpha', httpDef(), { digest: DIGEST(1) }),
        item(ID(2), 'beta', stdioDef(), { digest: DIGEST(2) }),
      ]),
      emptyClaude(),
    )
    const mounted = mountSection(
      { servers: [], overrides: {} },
      { scanServerImports: async () => ({ ok: true as const, value: view }) },
      { locale: 'zh' },
    )
    await flush()
    const button = buttonByText(mounted.host, zh['importScan.action'])
    expect(button, 'zh import entry button').toBeDefined()
    button!.click()
    await waitFor(
      () => document.querySelector('[role="dialog"]')?.textContent?.includes(t('importScan.source.codex')) === true,
      'zh import preview',
    )
    const panel = dialog()
    expect(mounted.missing).toEqual([])
    expect(panel.textContent).toContain(t('importScan.source.codex'))
    expect(panel.textContent).toContain('beta')
  })
})

describe('workspace selection on host import', () => {
  it.each(['all', 'none', 'current', 'custom'])('honors %s and only uses fresh workspace ids', async mode => {
    const wsItems = WS.map((ws, i) => ({ ...ws, sessionIds: i === 0 ? ['visible'] : [] }))
    const source = read('codex', [
      item(ID(1), 'new', httpDef()),
      item(ID(2), 'held', undefined, { blocked: { kind: 'already-imported' } }),
    ])
    let calls = 0
    const mounted = mountSection({ servers: [], overrides: {} }, {
      currentSessionId: () => 'visible',
      scanServerImports: async () => ({ ok: true, value: scan(source, emptyClaude(),
        ++calls === 1 ? ['ws-a', 'ws-b', 'gone'] : ['ws-a', 'ws-b', 'added']) }),
    }, { wsItems })
    await flush()
    const panel = await openImport(mounted)
    await waitFor(() => !!panel.querySelector('select'), 'scope picker')
    expect(panel.querySelector('details')?.open).toBe(false)
    expect(panel.querySelector('details')?.textContent).toContain('held')
    const select = panel.querySelector('select')!
    select.value = mode
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    if (mode === 'custom') {
      labelCheckbox(panel, 'beta · /proj/beta').click()
      await flush()
      labelCheckbox(panel, 'gone').click()
      await flush()
    }
    buttonByText(panel, t('importScan.import', { count: 1 }))!.click()
    await waitFor(() => mounted.calls.writeArgs.length > 0, 'workspace write')
    expect(mounted.calls.writeArgs[0]?.args[0]).toMatchObject({
      ...(mode === 'none' ? { saveOnly: true } : {}),
      workspaceIds: mode === 'custom' ? ['ws-b'] : mode === 'all' ? ['ws-a', 'ws-b', 'added'] : mode === 'current' ? ['ws-a'] : [],
    })
  })
})
