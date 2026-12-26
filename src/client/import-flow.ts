/**
 * Pure UI model of the host-file import dialog.
 *
 * React-free and DOM-free: the section and dialog call these helpers directly
 * and the unit/flow tests drive them without a host or clipboard. Nothing here
 * performs I/O or holds mutable state.
 */

import type {
  ImportBlockKind,
  ImportBlockView,
  ImportClientFailureCode,
  ImportDefinitionView,
  ImportItemView,
  ImportResultView,
  ImportScanView,
  ImportServerInput,
  ImportSkipCode,
  ImportSourceKind,
  ImportSourceView,
} from '../shared/wire.js'
import type { SettingsKey } from './locales.js'

/** Risk confirmation sub-state of the preview step. */
type ImportRiskState =
  | { phase: 'idle' }
  | { phase: 'confirming'; acknowledged: boolean }

/** Frozen state of the host-file import dialog. */
export type ImportScope = { mode: 'all' | 'none' } | { mode: 'current' | 'custom'; ids: readonly string[] }

export function importTargets(scope: ImportScope, registered: readonly string[]): readonly string[] {
  if (scope.mode === 'all') return registered
  if (!('ids' in scope)) return []
  const selected = new Set(scope.ids)
  return registered.filter(id => selected.has(id))
}

export type ImportDialogState =
  | { phase: 'closed' }
  | { phase: 'scanning' }
  | { phase: 'failed'; messageKey: SettingsKey; stale: boolean }
  | {
      phase: 'preview'
      scan: number
      sources: readonly ImportSourceView[]
      workspaceIds: readonly string[]
      picks: ReadonlySet<string>
      stale: boolean
      risk: ImportRiskState
      importing: boolean
      failureKey?: SettingsKey
    }
  | {
      phase: 'done'
      results: readonly ImportResultView[]
      enabledWorkspaces: number
    }

/** A new scan resets the selection and any previous command acknowledgement. */
export function importPreview(scan: number, view: ImportScanView, stale: boolean): ImportDialogState {
  return {
    phase: 'preview',
    scan,
    sources: view.sources,
    workspaceIds: view.workspaceIds,
    picks: defaultImportPicks(view.sources),
    stale,
    risk: { phase: 'idle' },
    importing: false,
  }
}

interface ImportProjectGroup {
  /** Full project path; absent for user-scope entries. */
  project?: string
  /** Folder label shown to the user; empty for user-scope entries. */
  label: string
  items: readonly ImportItemView[]
}

/** Whether an item carries a definition and can be picked. */
export function isImportable(item: ImportItemView): boolean {
  return item.blocked === undefined && item.definition !== undefined
}

/** Flatten every item in source order. */
export function importItemsOf(sources: readonly ImportSourceView[]): ImportItemView[] {
  const items: ImportItemView[] = []
  for (const source of sources) {
    if (source.state === 'read') items.push(...source.servers)
  }
  return items
}

/** Default picks: importable, user-scope, source-enabled, first exact name wins. */
export function defaultImportPicks(sources: readonly ImportSourceView[]): ReadonlySet<string> {
  const picked = new Set<string>()
  const seen = new Set<string>()
  for (const item of importItemsOf(sources)) {
    if (!isImportable(item) || item.project !== undefined || item.disabled) continue
    if (seen.has(item.name)) continue
    seen.add(item.name)
    picked.add(item.id)
  }
  return picked
}

/** Toggle one pick; duplicate exact names are mutually exclusive. */
export function toggleImportPick(
  sources: readonly ImportSourceView[],
  picks: ReadonlySet<string>,
  id: string,
): ReadonlySet<string> {
  const items = importItemsOf(sources)
  const target = items.find((item) => item.id === id)
  if (target === undefined || !isImportable(target)) return picks
  const next = new Set(picks)
  if (next.has(id)) {
    next.delete(id)
    return next
  }
  for (const item of items) {
    if (item.id !== id && item.name === target.name) next.delete(item.id)
  }
  next.add(id)
  return next
}

/** Items currently picked, in source order. */
export function pickedImportItems(
  sources: readonly ImportSourceView[],
  picks: ReadonlySet<string>,
): ImportItemView[] {
  return importItemsOf(sources).filter((item) => picks.has(item.id))
}

/** Ids whose exact name occurs more than once among IMPORTABLE items. */
export function sameNameItemIds(sources: readonly ImportSourceView[]): ReadonlySet<string> {
  const importable = importItemsOf(sources).filter(isImportable)
  const counts = new Map<string, number>()
  for (const item of importable) {
    counts.set(item.name, (counts.get(item.name) ?? 0) + 1)
  }
  const ids = new Set<string>()
  for (const item of importable) {
    if ((counts.get(item.name) ?? 0) > 1) ids.add(item.id)
  }
  return ids
}

/** Folder label of a project path (last path segment, either separator). */
export function projectFolderOf(project: string): string {
  const parts = project.split(/[\\/]+/).filter((part) => part !== '')
  return parts.length > 0 ? parts[parts.length - 1]! : project
}

/** Group a source's items: user scope first, then project groups in file order. */
export function importGroupsOf(source: ImportSourceView): readonly ImportProjectGroup[] {
  if (source.state !== 'read' || source.servers.length === 0) return []
  const user: ImportItemView[] = []
  const projects = new Map<string, ImportItemView[]>()
  for (const item of source.servers) {
    if (item.project === undefined) {
      user.push(item)
      continue
    }
    const list = projects.get(item.project)
    if (list === undefined) projects.set(item.project, [item])
    else list.push(item)
  }
  const groups: ImportProjectGroup[] = []
  if (user.length > 0) groups.push({ label: '', items: user })
  for (const [project, items] of projects) {
    groups.push({ project, label: projectFolderOf(project), items })
  }
  return groups
}

/** The risk dialog and the final submit guard must agree on local commands. */
export function isStdioImport(
  item: ImportItemView,
): item is ImportItemView & { definition: Extract<ImportDefinitionView, { transport: 'stdio' }> } {
  return item.definition?.transport === 'stdio'
}

/** Only write definitions that still match the preview on the second scan. */
export function recheckImports(
  preview: readonly ImportSourceView[],
  picked: readonly ImportItemView[],
  fresh: readonly ImportSourceView[],
): { servers: ImportServerInput[]; skipped: ImportResultView[] } {
  const items = importItemsOf(fresh)
  const byId = new Map(items.map(item => [item.id, item]))
  // A same-name entry may have moved between projects without changing the count.
  const known = new Set(importItemsOf(preview).map(item => item.id))
  const newNames = new Set(items.filter(item => !known.has(item.id)).map(item => item.name))
  const servers: ImportServerInput[] = []
  const skipped: ImportResultView[] = []
  for (const { id, name, digest } of picked) {
    const item = byId.get(id)
    let code: ImportSkipCode
    if (!item) code = 'gone'
    else if (newNames.has(name) || item.blocked?.kind === 'name-taken' || item.blocked?.kind === 'already-imported') code = 'name-taken'
    else if (item.blocked) code = 'blocked'
    else if (item.digest !== digest || item.name !== name || !item.definition) code = 'changed'
    else {
      servers.push({ id, name, definition: item.definition })
      continue
    }
    skipped.push({ id, name, status: 'skipped', code })
  }
  return { servers, skipped }
}

/** Count imported/skipped results for the result summary. */
export function summarizeImportResults(results: readonly ImportResultView[]): {
  imported: number
  skipped: number
} {
  let imported = 0
  for (const result of results) if (result.status === 'imported') imported += 1
  return { imported, skipped: results.length - imported }
}

/** Number of distinct workspace ids (the controller dedupes preserving order). */
export function workspaceCountOf(workspaceIds: readonly string[]): number {
  return new Set(workspaceIds).size
}

const SOURCE_LABEL: Record<ImportSourceKind, SettingsKey> = {
  codex: 'importScan.source.codex',
  'claude-code': 'importScan.source.claudeCode',
  'kimi-code': 'importScan.source.kimi',
  zcode: 'importScan.source.zcode',
  antigravity: 'importScan.source.antigravity',
  cursor: 'importScan.source.cursor',
  vscode: 'importScan.source.vscode',
  opencode: 'importScan.source.opencode',
}

/** Locale key of one source's display label. */
export function sourceLabelKey(kind: ImportSourceKind): SettingsKey {
  return SOURCE_LABEL[kind]
}

const BLOCK_KEYS: Record<ImportBlockKind, { plain: SettingsKey; detail: SettingsKey }> = {
  'already-imported': { plain: 'importScan.held', detail: 'importScan.held' },
  'app-entry': { plain: 'importScan.blocked.app-entry', detail: 'importScan.blocked.app-entry.detail' },
  template: { plain: 'importScan.blocked.template', detail: 'importScan.blocked.template.detail' },
  directory: { plain: 'importScan.blocked.directory', detail: 'importScan.blocked.directory.detail' },
  credential: { plain: 'importScan.blocked.credential', detail: 'importScan.blocked.credential.detail' },
  transport: { plain: 'importScan.blocked.transport', detail: 'importScan.blocked.transport.detail' },
  environment: { plain: 'importScan.blocked.environment', detail: 'importScan.blocked.environment.detail' },
  entry: { plain: 'importScan.blocked.entry', detail: 'importScan.blocked.entry.detail' },
  'name-invalid': { plain: 'importScan.blocked.name-invalid', detail: 'importScan.blocked.name-invalid.detail' },
  reserved: { plain: 'importScan.blocked.reserved', detail: 'importScan.blocked.reserved.detail' },
  'name-taken': { plain: 'importScan.blocked.name-taken', detail: 'importScan.blocked.name-taken.detail' },
  limit: { plain: 'importScan.blocked.limit', detail: 'importScan.blocked.limit.detail' },
}

/** Locale key + interpolation params of one blocked reason. */
export function blockedMessage(blocked: ImportBlockView): {
  key: SettingsKey
  params?: Record<string, string>
} {
  const keys = BLOCK_KEYS[blocked.kind]
  if (blocked.detail !== undefined && blocked.detail !== '') {
    return { key: keys.detail, params: { detail: blocked.detail } }
  }
  return { key: keys.plain }
}

const SKIP_KEY: Record<ImportSkipCode, SettingsKey> = {
  gone: 'importScan.skip.gone',
  changed: 'importScan.skip.changed',
  blocked: 'importScan.skip.blocked',
  'name-taken': 'importScan.skip.nameTaken',
  invalid: 'importScan.skip.invalid',
  duplicate: 'importScan.skip.duplicate',
}

/** Locale key of one skip reason. */
export function skipKey(code: ImportSkipCode): SettingsKey {
  return SKIP_KEY[code]
}

const SCAN_ERROR_KEY: Record<ImportClientFailureCode, SettingsKey> = {
  'bad-request': 'importScan.error.badRequest',
  unavailable: 'importScan.error.unavailable',
  'too-many': 'importScan.error.tooMany',
  timeout: 'importScan.error.timeout',
  internal: 'importScan.error.internal',
}

/** Locale key of one scan failure code. */
export function scanErrorKey(code: ImportClientFailureCode): SettingsKey {
  return SCAN_ERROR_KEY[code]
}

/** Locale key of a controller write failure. */
export function saveFailureKey(
  reason: 'invalid' | 'conflict' | 'save-failed' | 'transport',
  uncertain?: boolean,
): SettingsKey {
  if (uncertain === true) return 'importScan.error.uncertain'
  switch (reason) {
    case 'conflict':
      return 'importScan.error.conflict'
    case 'invalid':
      return 'importScan.error.invalid'
    case 'transport':
      return 'importScan.error.transport'
    default:
      return 'importScan.error.saveFailed'
  }
}

/** Locale key + params of a non-read file state, or undefined for healthy reads. */
export function sourceStateMessage(source: ImportSourceView):
  | { key: SettingsKey; params?: Record<string, string> }
  | undefined {
  if (source.state === 'missing') return { key: 'importScan.file.missing', params: { path: source.path } }
  if (source.state === 'unreadable') {
    const key: SettingsKey =
      source.reason === 'access'
        ? 'importScan.file.access'
        : source.reason === 'syntax'
          ? 'importScan.file.syntax'
          : 'importScan.file.limit'
    return { key, params: { path: source.path } }
  }
  if (source.servers.length === 0) return { key: 'importScan.file.empty' }
  return undefined
}
