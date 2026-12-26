/** Shared action/mount helpers for the settings-section render suites. */
import { expect } from 'vitest'
import { buttonsOf, mountSection as mountShared, type Harness, type MountOptions } from './section-harness.tsx'
import { httpServer, overridesOf, runtimeWith, stdioServer, t } from './section-fixtures.ts'
import { flush, waitFor } from './wait.ts'
import type { CredentialInfo } from '@deepseek-ai/dsh-credentials/types'
import type { McpScopeDoc } from '../../src/shared/model.ts'
import type { SaveOutcome, ServerSaveInput } from '../../src/client/controller.ts'
import type {
  RuntimeAuthorizeResult,
  RuntimeProbeOptions,
  RuntimeTestResult,
  ScanResult,
  ToolListView,
} from '../../src/client/runtime.ts'
import type { ImportSaveOutcome } from '../../src/shared/wire.ts'

interface Actions {
  addServer?(input: ServerSaveInput): Promise<SaveOutcome>
  replaceServer?(oldName: string, input: ServerSaveInput): Promise<SaveOutcome>
  removeServer?(name: string): Promise<SaveOutcome>
  toggleWorkspace?(workspaceId: string, serverName: string, enabled: boolean): Promise<SaveOutcome>
  toggleWorkspaces?(serverName: string, enabled: boolean, workspaceIds: readonly string[]): Promise<SaveOutcome>
  toggleWorkspaceServers?(workspaceId: string, serverNames: readonly string[], enabled: boolean): Promise<SaveOutcome>
  restoreScopeValues?(entries: readonly { workspaceId: string; serverName: string; enabled: boolean }[]): Promise<SaveOutcome>
  setServerEnabled?(serverName: string, enabled: boolean): Promise<SaveOutcome>
  unsetCredential?(ref: string): Promise<SaveOutcome>
  currentSessionId?: () => string | undefined
  scanServerImports?(): Promise<ScanResult>
  importServers?(input: unknown): Promise<ImportSaveOutcome>
  connectServer?(serverName: string): Promise<unknown>
  disconnectServer?(serverName: string): Promise<unknown>
  restartServer?(serverName: string): Promise<unknown>
  testServer?(serverName: string, probe?: RuntimeProbeOptions): Promise<RuntimeTestResult>
  authorizeServer?(serverName: string): Promise<RuntimeAuthorizeResult>
  cancelAuthorization?(serverName: string, attemptId: string): Promise<void>
  signOutServer?(serverName: string): Promise<void>
  loadTools?(serverName: string): Promise<ToolListView>
  refreshRuntime?(options?: { silent?: boolean; server?: string }): Promise<void>
}

export const CONFLICT = async (): Promise<SaveOutcome> => ({ ok: false, reason: 'conflict' })

export type Mounted = Harness
type Patch = Partial<Omit<MountOptions, 'doc' | 'actions'>>

/** Positional doc/actions/patch shorthand over the shared options harness. */
export function mountSection(doc: McpScopeDoc, actions: Actions = {}, patch: Patch = {}): Mounted {
  return mountShared({
    doc,
    actions: actions as unknown as MountOptions['actions'],
    ...patch,
  })
}

export function buttonByText(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return buttonsOf(root).find((button) => (button.textContent ?? '').includes(text))
}

export function setValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = input instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

export function serverRow(mounted: Mounted, name: string): HTMLElement {
  const row = mounted.host.querySelector<HTMLElement>('[data-server="' + name + '"]')
  if (row === null) throw new Error('missing server row ' + name)
  return row
}

export async function openServer(mounted: Mounted, name: string): Promise<HTMLElement> {
  serverRow(mounted, name).querySelector('button')!.click()
  const find = (): HTMLElement | null =>
    Array.from(mounted.host.querySelectorAll<HTMLElement>('[data-mcp-server-detail]'))
      .find((detail) => detail.dataset.mcpServerDetail === name) ?? null
  await waitFor(() => find() !== null, 'detail for ' + name)
  return find()!
}

export async function openWorkspacesTab(mounted: Mounted): Promise<void> {
  const tab = buttonsOf(mounted.host).find(
    (button) => button.getAttribute('role') === 'tab' && (button.textContent ?? '').includes(t('tab.workspaces')),
  )
  if (tab === undefined) throw new Error('missing workspaces tab')
  tab.click()
  await waitFor(
    () => mounted.host.querySelector('[data-mcp-workspaces-view]') !== null,
    'workspaces view',
  )
}

export function dialog(): HTMLElement {
  const element = document.querySelector<HTMLElement>('[role="dialog"]')
  if (element === null) throw new Error('missing dialog')
  return element
}

export function labelCheckbox(root: ParentNode, text: string): HTMLInputElement {
  const label = Array.from(root.querySelectorAll<HTMLLabelElement>('label')).find(
    (candidate) => (candidate.textContent ?? '').trim() === text,
  )
  if (label === undefined) throw new Error('missing label ' + text)
  const input = document.getElementById(label.htmlFor)
  if (input === null || input.tagName !== 'INPUT') throw new Error('missing checkbox for ' + text)
  return input as HTMLInputElement
}

export interface OpenImportOptions {
  /** Import entry label; defaults to the frozen English action key. */
  actionLabel?: string
}

export async function openImport(
  mounted: Mounted,
  { actionLabel = t('importScan.action') }: OpenImportOptions = {},
): Promise<HTMLElement> {
  const button = buttonByText(mounted.host, actionLabel)
  expect(button, 'import entry button').toBeDefined()
  button!.click()
  await waitFor(() => document.querySelector('[role="dialog"]') !== null, 'import dialog')
  return dialog()
}

export const view = (configured: boolean, writable = true): CredentialInfo => ({ configured, writable })

export const WS = [
  { workspaceId: 'ws-a', title: 'alpha', path: '/proj/alpha' },
  { workspaceId: 'ws-b', title: 'beta', path: '/proj/beta' },
  { workspaceId: 'ws-c', title: 'gamma', path: '/proj/gamma' },
]

export { buttonsOf, flush, httpServer, overridesOf, runtimeWith, stdioServer, t, waitFor }
