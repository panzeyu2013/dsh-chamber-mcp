/**
 * Framework-free domain core of the MCP-servers settings section.
 *
 * Deliberately imports no React and no client UI package: components and the
 * cordis wiring (`apply`) consume this controller, and the pure write-plan
 * helpers (`buildSaveOps`, `toggleOp`, `decodeDoc`, `docsEqual`, …) are
 * unit-tested directly (tests/client/controller.spec.ts).
 *
 * Runtime-write layout (shared with `src/shared/model.ts`):
 *   servers:   ServerDef[]            — whole-array replace is ONE atomic op
 *   overrides: { [workspaceId]: { [serverName]: true } }  — presence = ENABLED
 *   disabled:  { [serverName]: true }                     — presence = globally OFF
 *                (flat sparse map so one switch is one atomic path op)
 *
 * Write-verification contract: this runtime's scope.mutate RESOLVES even when
 * the Host refuses the write (the refusal triggers an internal mirror reload
 * and a silent return), so a resolved promise alone never reports success —
 * `applyOps` re-reads the scope after the mutation and compares the landed
 * document against the intended one (FE-1).
 */

import type { CredentialInfo } from '@deepseek-ai/dsh-credentials/types'
import type { SettingsPathOpView } from '@deepseek-ai/dsh-settings/types'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  CREDENTIAL_REF_PATTERN,
  MCP_SCOPE_NAMESPACE,
  RECONNECT_DEFAULTS,
  SERVER_DEFAULTS,
  canonicalDoc,
  credentialRefsOf,
  normalizeServerDef,
  pruneEmptyOverrideRows,
  removeServerDisabled,
  removeServerOverrides,
  renameDisabledKey,
  setDisabledKey,
  setServerDisabled,
  templateFor,
  transportExtrasOf,
  validateDoc,
  type McpScopeDoc,
  type ServerDef,
  type ServerHeaderRow,
  type WorkspaceOverrides,
} from '../shared/model.js'
import type { SettingsKey } from './locales.js'
import {
  IMPORT_LIMITS,
  boundImportDisplayName,
  validateImportServerInput,
  validateWorkspaceIds,
} from '../shared/import-rules.js'
import type { ImportResultView, ImportSaveOutcome, ImportServerInput } from '../shared/wire.js'

export { MCP_SCOPE_NAMESPACE }
export type { CredentialInfo }

export { pruneEmptyOverrideRows }

/**
 * Canonical shape of one bound-scope document. Host-side the value is already
 * schema-validated; this only guards structure (missing arrays, malformed rows,
 * duplicate serverNames) so the UI never trips on an unexpected wire shape.
 * Shares {@link canonicalDoc} with the host read path so every layer addresses
 * one shape.
 */
export function decodeDoc(raw: unknown): McpScopeDoc {
  return canonicalDoc(raw)
}

/** Copy a doc into canonical shape (pruned rows/keys, resolved duplicates). */
export function normalizeDoc(doc: McpScopeDoc): McpScopeDoc {
  return canonicalDoc(doc)
}

/** Stable structural equality for server lists (arrays: order matters). */
export function serversEqual(left: readonly ServerDef[], right: readonly ServerDef[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

/** Plain-JSON deep equality (arrays by index, object key order ignored). */
function jsonEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((value, index) => jsonEqual(value, right[index]))
  }
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  const leftKeys = Object.keys(leftRecord)
  if (leftKeys.length !== Object.keys(rightRecord).length) return false
  return leftKeys.every((key) => Object.hasOwn(rightRecord, key) && jsonEqual(leftRecord[key], rightRecord[key]))
}

/**
 * ONE comparable projection of a server row: canonical shape through the shared
 * normalizer (legacy timeoutMs/envKeys/header rows translated) plus the shared
 * defaults table applied to absent fields (schema decode materializes
 * args/cwd/envKeys/headers, so the UI's intended row and the host's landed row
 * differ in REPRESENTATION only). This is the single source the landed-write
 * check compares, so a dropped field is a real difference.
 */
function comparableServerDef(def: ServerDef): Record<string, unknown> | undefined {
  const row = normalizeServerDef(def)
  if (row === undefined) return undefined
  const common = {
    serverName: row.serverName,
    transport: row.transport,
    // normalizeServerDef already translated the deprecated timeoutMs alias; the
    // coalesce keeps hand-built in-memory rows comparable too.
    toolCallTimeoutMs: row.toolCallTimeoutMs ?? (row as { timeoutMs?: number }).timeoutMs ?? SERVER_DEFAULTS.toolCallTimeoutMs,
    startupTimeoutMs: row.startupTimeoutMs ?? SERVER_DEFAULTS.startupTimeoutMs,
    closeTimeoutMs: row.closeTimeoutMs ?? SERVER_DEFAULTS.closeTimeoutMs,
    reconnect: { ...RECONNECT_DEFAULTS, ...(row.reconnect ?? {}) },
    toolLoading: row.toolLoading ?? SERVER_DEFAULTS.toolLoading,
    maxSyncTools: row.maxSyncTools ?? 2_000,
    // The read-compat-only fields (maxInstructionBytes / catalogDescriptionMaxLength
    // / failOnStartupError / expandTemplates) are deliberately NOT compared: the
    // editor never writes them (import strips them with a warning), so comparing
    // them would report a false conflict whenever a hand-edited row carrying one
    // is saved from the editor.
  }
  if (row.transport === 'stdio') {
    const env: Record<string, string> = { ...(row.env ?? {}) }
    // Legacy envKeys rows and an explicit env map name the same credentials: see
    // them through ONE value space (the host adapter emits token(ref) for rows).
    for (const ref of row.envKeys ?? []) {
      if (!Object.hasOwn(env, ref)) env[ref] = templateFor(ref)
    }
    return { ...common, command: row.command, args: row.args ?? [], cwd: row.cwd ?? '', env }
  }
  const headers: Record<string, string> = {}
  const rawHeaders: unknown = row.headers
  if (Array.isArray(rawHeaders)) {
    for (const header of rawHeaders as readonly ServerHeaderRow[]) headers[header.name] = templateFor(header.ref)
  } else if (rawHeaders !== undefined) {
    for (const [name, value] of Object.entries(rawHeaders as Record<string, string>)) headers[name] = value
  }
  const oauth = row.oauth
  return {
    ...common,
    url: row.url,
    headers,
    oauth: oauth === undefined ? undefined : { ...oauth },
  }
}

/**
 * Field-wise structural equality of two server definitions, ignoring object key
 * order and representation noise (absent arrays/cwd/env vs schema-materialized
 * defaults, legacy containers vs upstream maps). Used by the landed-write
 * comparison, which must never trip on representation noise — but every field
 * the editor writes is compared, so a DROPPED field is a real difference.
 */
export function serverDefEqual(left: ServerDef, right: ServerDef): boolean {
  const a = comparableServerDef(left)
  const b = comparableServerDef(right)
  // An unclassifiable row (typod transport) has no canonical shape; compare it
  // verbatim. validateDoc refuses such rows before any save.
  if (a === undefined || b === undefined) return JSON.stringify(left) === JSON.stringify(right)
  return jsonEqual(a, b)
}

/**
 * Whole-document structural equality over both sides normalized (empty
 * override rows pruned). Servers must match in order, element-wise; override
 * rows are compared as key sets. This is the re-read check that decides
 * whether a mutation actually LANDED (FE-1).
 */
export function docsEqual(left: McpScopeDoc, right: McpScopeDoc): boolean {
  const a = normalizeDoc(left)
  const b = normalizeDoc(right)
  if (a.servers.length !== b.servers.length) return false
  for (let index = 0; index < a.servers.length; index += 1) {
    const server = a.servers[index]
    const other = b.servers[index]
    if (server === undefined || other === undefined || !serverDefEqual(server, other)) return false
  }
  const aKeys = Object.keys(a.overrides)
  const bKeys = Object.keys(b.overrides)
  if (aKeys.length !== bKeys.length) return false
  if (
    !aKeys.every((workspaceId) => {
      const aRow = a.overrides[workspaceId]
      const bRow = b.overrides[workspaceId]
      if (aRow === undefined || bRow === undefined) return false
      const aNames = Object.keys(aRow)
      const bNames = Object.keys(bRow)
      return aNames.length === bNames.length && aNames.every((name) => Object.hasOwn(bRow, name))
    })
  ) {
    return false
  }
  // Global off-switches compared as own-key sets (values are always `true`).
  const aDisabled = Object.keys(a.disabled ?? {})
  const bDisabled = Object.keys(b.disabled ?? {})
  if (aDisabled.length !== bDisabled.length) return false
  return aDisabled.every((name) => Object.hasOwn(b.disabled ?? {}, name))
}

/** All credential refs a whole document references, deduplicated, in doc order. */
export function credentialRefsOfDoc(doc: McpScopeDoc): string[] {
  const seen = new Set<string>()
  const refs: string[] = []
  for (const server of doc.servers) {
    for (const ref of credentialRefsOf(server)) {
      if (!seen.has(ref)) {
        seen.add(ref)
        refs.push(ref)
      }
    }
  }
  return refs
}

/**
 * Set one (workspace, server) ENABLE record; absence is the default (off), so
 * `enabled: true` writes the record and `enabled: false` removes it and prunes
 * a row that becomes empty.
 */
export function overrideDoc(
  doc: McpScopeDoc,
  workspaceId: string,
  serverName: string,
  enabled: boolean,
): McpScopeDoc {
  // Rows live in a Map and land through `Object.fromEntries`: a plain
  // `overrides[workspaceId] = …` assignment for a workspace literally named
  // `__proto__` would set the prototype instead of an own key and the write
  // would silently do nothing.
  const rows = new Map<string, Record<string, true>>()
  for (const [ws, row] of Object.entries(doc.overrides)) rows.set(ws, { ...row })
  const row = rows.get(workspaceId) ?? {}
  if (enabled) {
    rows.set(workspaceId, { ...row, [serverName]: true })
  } else if (Object.hasOwn(row, serverName)) {
    const next = { ...row }
    delete next[serverName]
    if (Object.keys(next).length === 0) rows.delete(workspaceId)
    else rows.set(workspaceId, next)
  }
  const overrides = Object.fromEntries(rows) as WorkspaceOverrides
  // Carry every other document section through untouched (disabled included):
  // dropping it here made the landed-write check misjudge and, worse, emitted
  // unset ops that silently cleared global off-switches.
  return { ...doc, overrides }
}

/**
 * Rename the ENABLE keys of one server across every workspace row
 * (edit-with-rename). Presence semantics are preserved per workspace; rows
 * that did not enable the old name are returned untouched.
 */
export function renameOverrideKey(
  overrides: WorkspaceOverrides,
  from: string,
  to: string,
): WorkspaceOverrides {
  if (from === to) return overrides
  const rows = new Map<string, Record<string, true>>()
  let changed = false
  for (const [workspaceId, row] of Object.entries(overrides)) {
    const rest: Record<string, true> = {}
    for (const name of Object.keys(row)) {
      if (name === from) {
        rest[to] = true
        changed = true
      } else {
        rest[name] = true
      }
    }
    if (Object.keys(rest).length > 0) rows.set(workspaceId, rest)
  }
  return changed ? (Object.fromEntries(rows) as WorkspaceOverrides) : overrides
}

/** Path ops turning `prev`'s overrides into `next`'s (both canonical). */
function diffOverrides(prev: McpScopeDoc, next: McpScopeDoc): SettingsPathOpView[] {
  const ops: SettingsPathOpView[] = []
  const workspaceIds = new Set([...Object.keys(prev.overrides), ...Object.keys(next.overrides)])
  for (const ws of workspaceIds) {
    const prevRow = prev.overrides[ws] ?? {}
    const nextRow = next.overrides[ws] ?? {}
    const names = new Set([...Object.keys(prevRow), ...Object.keys(nextRow)])
    for (const name of names) {
      // Own-property semantics (F1): `in` would read Object.prototype
      // members as phantom enable records for names like `toString`.
      const had = Object.hasOwn(prevRow, name)
      const want = Object.hasOwn(nextRow, name)
      if (had === want) continue
      ops.push(
        want
          ? { op: 'set', path: ['overrides', ws, name], value: true }
          : { op: 'unset', path: ['overrides', ws, name] },
      )
    }
    if (Object.keys(prevRow).length > 0 && Object.keys(nextRow).length === 0) {
      ops.push({ op: 'unset', path: ['overrides', ws] })
    }
  }
  return ops
}

/** Path ops turning `prev`'s global off-switches into `next`'s (both canonical). */
function diffDisabled(prev: McpScopeDoc, next: McpScopeDoc): SettingsPathOpView[] {
  const ops: SettingsPathOpView[] = []
  const before = prev.disabled ?? {}
  const after = next.disabled ?? {}
  const names = new Set([...Object.keys(before), ...Object.keys(after)])
  for (const name of names) {
    // Own-property semantics, exactly like diffOverrides (F1).
    const had = Object.hasOwn(before, name)
    const want = Object.hasOwn(after, name)
    if (had === want) continue
    ops.push(
      want
        ? { op: 'set', path: ['disabled', name], value: true }
        : { op: 'unset', path: ['disabled', name] },
    )
  }
  return ops
}

/** All credential refs prev referenced that no remaining server still uses. */
function orphanedRefs(prev: McpScopeDoc, next: McpScopeDoc): string[] {
  const stillUsed = new Set(credentialRefsOfDoc(next))
  const orphaned: string[] = []
  for (const ref of credentialRefsOfDoc(prev)) {
    if (!stillUsed.has(ref)) orphaned.push(ref)
  }
  return orphaned
}

/**
 * Pure write plan diffing two canonical documents.
 *
 * One `set ['servers']` op carries the whole array (atomic, redacted-writer
 * safe: the UI holds the full document it writes, unlike per-index ops which
 * would need confirmed host array-path semantics); overrides move through
 * one path op per toggled (workspace, server) with empty-row pruning, exactly
 * the atomic per-workspace toggle the shared model stores.
 */
export function buildSaveOps(
  prev: McpScopeDoc,
  next: McpScopeDoc,
  forceServers = false,
): { ops: SettingsPathOpView[]; unsetRefs: string[] } {
  const from = normalizeDoc(prev)
  const to = normalizeDoc(next)
  const ops: SettingsPathOpView[] = []
  if (forceServers || !serversEqual(from.servers, to.servers)) {
    ops.push({ op: 'set', path: ['servers'], value: to.servers as unknown as JsonValue })
  }
  ops.push(...diffOverrides(from, to))
  ops.push(...diffDisabled(from, to))
  return { ops, unsetRefs: orphanedRefs(from, to) }
}

/** Pure plan for one workspace enable switch. Empty when nothing would change. */
export function toggleOp(
  prev: McpScopeDoc,
  workspaceId: string,
  serverName: string,
  enabled: boolean,
): SettingsPathOpView[] {
  const from = normalizeDoc(prev)
  const to = overrideDoc(from, workspaceId, serverName, enabled)
  return diffOverrides(from, to)
}

/** Whether the staged document passes the shared host-side validation. */
/**
 * Classify a rejected settings write (revision fence or other).
 *
 * Platform rule: failures are discriminated by their typed surface — a
 * RemoteError carries `code` plus the `isDSHRemoteError` marker, and the
 * host's own conflict error carries `code: 'SETTINGS_CONFLICT'` — never by
 * message text. Check the typed surface first; the message scan is only a
 * backstop for non-platform errors (FE-2).
 */
export function classifySaveError(error: unknown): 'conflict' | 'save-failed' {
  if (error !== null && typeof error === 'object') {
    const typed = error as { code?: unknown; isDSHRemoteError?: unknown }
    if (typeof typed.code === 'string') {
      return typed.code === 'settings/conflict' || typed.code === 'SETTINGS_CONFLICT'
        ? 'conflict'
        : 'save-failed'
    }
    if (typed.isDSHRemoteError === true) return 'save-failed'
  }
  const candidate =
    error !== null && typeof error === 'object' && 'message' in error
      ? String((error as { message: unknown }).message)
      : String(error)
  if (/conflict|revision|stale/i.test(candidate)) return 'conflict'
  return 'save-failed'
}

/** Outcome of a full save pipeline, keyed for localized display. */
export type SaveOutcome =
  | { ok: true }
  | {
      ok: false
      reason: 'invalid' | 'conflict' | 'save-failed' | 'secret-write-failed' | 'transport'
      /** A timed-out host mutation: it may still land after this outcome. */
      uncertain?: boolean
      /** Transport-incompatible field names for a `transport` refusal. */
      fields?: string[]
      refs?: string[]
      /** Refs this attempt overwrote (had a stored value before) whose new
       * literal remains stored although the document write was refused —
       * surfaced so the UI can tell the user the truth (R2U-02). */
      keptSecretRefs?: string[]
    }

export type SaveFailure = SaveOutcome & { ok: false }

/** Locale key of one failed outcome's message (components call `t(key)`). */
export function failureKey(failure: SaveFailure): SettingsKey {
  switch (failure.reason) {
    case 'conflict':
      return 'error.conflict'
    case 'secret-write-failed':
      return 'error.secretWriteFailed'
    case 'save-failed':
      return 'error.saveFailed'
    case 'transport':
      return 'error.transportFields'
    case 'invalid':
      return 'error.unexpected'
  }
}

/** Interpolation params for the failed-outcome message, when it has any. */
export function failureParams(failure: SaveFailure): Record<string, string> | undefined {
  if (failure.reason === 'secret-write-failed') return { refs: (failure.refs ?? []).join(', ') }
  if (failure.reason === 'transport') return { fields: (failure.fields ?? []).join(', ') }
  return undefined
}

/** Minimal structural translate seat (compatible with the injected `t`). */
export interface TextSeat {
  (key: SettingsKey, params?: Record<string, string | number>): string
}

/** Localized text of a failed outcome through the caller's translate seat. */
export function failureText(t: TextSeat, failure: SaveFailure): string {
  const params = failureParams(failure)
  const key = failure.reason === 'save-failed' && failure.uncertain === true ? 'error.saveUnknown' : failureKey(failure)
  const base = params === undefined ? t(key) : t(key, params)
  const kept = failure.keptSecretRefs
  if (kept === undefined || kept.length === 0) return base
  return `${base} ${t('error.conflictKeptRefs', { refs: kept.join(', ') })}`
}

export interface SecretWrite {
  ref: string
  value: string
}

/**
 * Structural fold of the 0.2.2-generation Typert Remote result union (business failures
 * ride the `{ok:false}` branch instead of throwing).
 */
export type RemoteResultLike<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code?: string; message?: string } }

/**
 * Structural subset of the settings form the controller needs. 0.1.7 binds a
 * `ConfigForm<T>` (`ctx.configForms.get('mcp-scope')`); its `mutate` resolves
 * `true` for Host acceptance and `false` for a refusal or skipped write
 * instead of resolving void, which is why the port accepts any settlement —
 * the landed-document comparison in {@link McpScopeController} stays the
 * single source of truth for "did the write land".
 */
export interface ConfigFormPort {
  getSnapshot(): {
    status: 'loading' | 'ready' | 'unavailable'
    value: McpScopeDoc | undefined
    revision: number | undefined
    writable: boolean
  }
  subscribe(listener: () => void): () => void
  mutate(ops: readonly SettingsPathOpView[], expectedRevision?: number): Promise<unknown>
}

/** Construction options of the settings controller (tests inject a short budget). */
export interface ControllerOptions {
  /** Absolute budget of one host/credential write before it maps to save-failed. */
  readonly writeBudgetMs?: number
}

/** A guarded write exceeded its budget; the underlying operation may still land. */
export class WriteTimeoutError extends Error {
  readonly code = 'settings/write-timeout'
  constructor(label: string) {
    super('settings write did not settle: ' + label)
    this.name = 'WriteTimeoutError'
  }
}

/** Structural subset of the 0.2.2-generation `remote.credentials` namespace. */
export interface CredentialsGateway {
  describe(refs: readonly string[]): Promise<Readonly<Record<string, CredentialInfo>>>
  set(ref: string, value: string): Promise<void>
  unset(ref: string): Promise<void>
}

/** The reactive store snapshot the section subscribes to. */
export interface McpStoreSnapshot {
  /** Mirrors the bound scope's document status. */
  status: 'loading' | 'ready' | 'unavailable'
  /** Decoded document (empty while loading/unavailable). */
  doc: McpScopeDoc
  /** Namespace revision fencing the next write. */
  revision: number | undefined
  /** Whether the host document accepts writes. */
  writable: boolean
  /** Configured/writable views per credential ref, refreshed via describe. */
  credentials: Readonly<Record<string, CredentialInfo>>
  /** Monotone counter bumped whenever credentials were re-described. */
  credentialsAt: number
}

/** Observable store source handed to the renderer (`hooks.doc` seat). */
export interface McpStoreSource {
  getSnapshot(): McpStoreSnapshot
  subscribe(listener: () => void): () => void
}

/** One staged server save (add or whole-array replace). */
export interface ServerSaveInput {
  server: ServerDef
  secrets: readonly SecretWrite[]
  /** Global allowed flag staged by the form; absent = allowed (the workspace enables still decide). */
  enabled?: boolean
}

/** Input of one atomic host-file import write (the controller validates it). */
export interface ImportServersInput {
  servers: readonly ImportServerInput[]
  workspaceIds: readonly string[]
}

/** Build the canonical document row for one validated import input. */
function importServerDef(input: Pick<ImportServerInput, 'name' | 'definition'>): ServerDef {
  const definition = input.definition
  if (definition.transport === 'stdio') {
    return {
      serverName: input.name,
      transport: 'stdio',
      command: definition.command,
      ...(definition.args === undefined || definition.args.length === 0 ? {} : { args: [...definition.args] }),
      ...(definition.cwd === undefined ? {} : { cwd: definition.cwd }),
    }
  }
  return { serverName: input.name, transport: 'streamable-http', url: definition.url }
}

/** Face the section registration injects (hooks → `useDoc` + actions). */
export interface McpScopeFace {
  hooks: {
    doc: McpStoreSource
  }
  addServer(input: ServerSaveInput): Promise<SaveOutcome>
  /** Replace an existing server (edit): whole-array save under its old name. */
  replaceServer(oldServerName: string, input: ServerSaveInput): Promise<SaveOutcome>
  removeServer(serverName: string): Promise<SaveOutcome>
  toggleWorkspace(workspaceId: string, serverName: string, off: boolean): Promise<SaveOutcome>
  /**
   * Batch per-workspace switch: every named workspace moves to `off` in ONE
   * revision-fenced mutation (one path op per workspace, never a whole-map
   * rewrite), used by the server detail's "all on / all off" controls.
   */
  toggleWorkspaces(serverName: string, off: boolean, workspaceIds: readonly string[]): Promise<SaveOutcome>
  /**
   * Batch server switch for ONE workspace (the workspace-centric view): every
   * named server moves to `enabled` in one revision-fenced mutation. The
   * mirror image of {@link toggleWorkspaces}, with one path op per server.
   */
  toggleWorkspaceServers(
    workspaceId: string,
    serverNames: readonly string[],
    enabled: boolean,
  ): Promise<SaveOutcome>
  /**
   * Restore an arbitrary set of (workspace, server) enable records in ONE
   * revision-fenced mutation. This is what a bulk Undo needs: the pre-batch
   * state is a MIX of on and off rows, and writing it back as two successive
   * single-value batches would leave a half-restored document if the second
   * write failed.
   */
  restoreScopeValues(
    entries: readonly { workspaceId: string; serverName: string; enabled: boolean }[],
  ): Promise<SaveOutcome>
  /** Global enable/disable of one server (the detail's Availability switch). */
  setServerEnabled(serverName: string, enabled: boolean): Promise<SaveOutcome>
  /** Clear one stored credential literal (badge "Clear" affordance). */
  unsetCredential(ref: string): Promise<SaveOutcome>
  /**
   * Import scanned servers in ONE revision-fenced mutation: append the valid
   * rows, enable each in every fresh workspace, and clear their stale global
   * off-switches. No credentials are written; blocked/invalid inputs become
   * per-item skipped results in input order.
   */
  importServers(input: ImportServersInput): Promise<ImportSaveOutcome>
}

const EMPTY_CREDENTIALS: Readonly<Record<string, CredentialInfo>> = Object.freeze({})

/**
 * Owns the scope subscription and the save pipelines; components hold no
 * domain logic. Constructor binds nothing — call {@link start} from an
 * effect (returns its disposer) so teardown is fiber-owned.
 */
export class McpScopeController {
  private readonly scope: ConfigFormPort
  private readonly credentials: CredentialsGateway
  private snapshot: McpStoreSnapshot
  private readonly listeners = new Set<() => void>()
  private disposed = false
  private unsubscribeScope: (() => void) | undefined
  /** Bumped at every describe start; stale runs must not publish (FE-6). */
  private credentialsGeneration = 0
  /**
   * Serializes every mutation across section mounts. The section also has a
   * queue, but that queue dies with its component; a settings panel closed
   * mid-write and reopened would otherwise read a stale revision and hit a
   * spurious fence conflict. The tail is swallowed so one failure never
   * blocks the next write.
   */
  private writeTail: Promise<unknown> = Promise.resolve()

  constructor(
    scope: ConfigFormPort,
    credentials: CredentialsGateway,
    options: ControllerOptions = {},
  ) {
    this.scope = scope
    this.credentials = credentials
    this.writeBudgetMs = options.writeBudgetMs ?? 30_000
    this.snapshot = this.derive()
  }

  /** Default write budget: settings mutations are local and normally sub-second. */
  private readonly writeBudgetMs: number
  private readonly guardTimers = new Set<ReturnType<typeof setTimeout>>()
  /** Per-ref write generation: a later set supersedes an earlier late cleanup. */
  private readonly secretGeneration = new Map<string, number>()

  /**
   * Bound one host/credential write. A hung write must not keep the settings
   * UI's Saving… state (or the shared write tail) forever: it maps to the
   * existing `save-failed` outcome, and the late result is swallowed. The
   * revision fence still protects a write that lands after the timeout.
   */
  private guard<T>(work: Promise<T>, label: string): Promise<T> {
    const budgetMs = this.writeBudgetMs
    if (!(budgetMs > 0)) return work
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.guardTimers.delete(timer)
        void work.catch(() => undefined)
        reject(new WriteTimeoutError(label))
      }, budgetMs)
      this.guardTimers.add(timer)
      work.then(
        (value) => {
          this.guardTimers.delete(timer)
          clearTimeout(timer)
          resolve(value)
        },
        (error: unknown) => {
          this.guardTimers.delete(timer)
          clearTimeout(timer)
          reject(error)
        },
      )
    })
  }

  /**
   * A credential set that times out may still land after the save was aborted.
   * The document mutation is never attempted in that branch, so the literal has
   * no reference: clean it up best-effort when the late set settles. If the set
   * never settles there is nothing to clean (the value never lands).
   */
  private async guardCredentialSet(work: Promise<void>, ref: string, generation: number): Promise<void> {
    try {
      await this.guard(work, 'set')
    } catch (error) {
      if (error instanceof WriteTimeoutError) {
        void work.then(
          () => this.cleanupLateSecret(ref, generation),
          () => undefined,
        )
      }
      throw error
    }
  }

  /**
   * Best-effort cleanup of a credential set that timed out but landed later.
   * Only safe when the ref is NOT referenced by the current document and no
   * newer write for the ref exists: an edit target or a retry must keep its
   * value. A concurrent document write that adds the ref between this check
   * and the unset is an unavoidable best-effort race (the value stays).
   */
  private async cleanupLateSecret(ref: string, generation: number): Promise<void> {
    if ((this.secretGeneration.get(ref) ?? 0) !== generation) return
    if (credentialRefsOfDoc(this.snapshot.doc).includes(ref)) return
    try {
      await this.guard(this.credentials.unset(ref), 'unset')
    } catch {
      /* best-effort: an unset failure leaves the literal for Clear */
    }
  }

  /** Observable face of the store (getSnapshot stable between publishes). */
  get store(): McpStoreSource {
    return { getSnapshot: () => this.snapshot, subscribe: (fn) => this.subscribe(fn) }
  }

  /** The registration-inject face: store hook seat + bound actions. */
  face(): McpScopeFace {
    const self = this
    return {
      hooks: { doc: this.store },
      addServer: (input) => self.addServer(input),
      replaceServer: (oldServerName, input) => self.replaceServer(oldServerName, input),
      removeServer: (serverName) => self.removeServer(serverName),
      toggleWorkspace: (workspaceId, serverName, off) => self.toggleWorkspace(workspaceId, serverName, off),
      toggleWorkspaces: (serverName, off, workspaceIds) => self.toggleWorkspaces(serverName, off, workspaceIds),
      toggleWorkspaceServers: (workspaceId, serverNames, enabled) =>
        self.toggleWorkspaceServers(workspaceId, serverNames, enabled),
      restoreScopeValues: (entries) => self.restoreScopeValues(entries),
      setServerEnabled: (serverName, enabled) => self.setServerEnabled(serverName, enabled),
      unsetCredential: (ref) => self.unsetCredential(ref),
      importServers: (input) => self.importServers(input),
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Subscribe to the bound scope; returns the combined disposer. */
  start(): () => void {
    this.unsubscribeScope = this.scope.subscribe(() => {
      this.snapshot = this.derive()
      this.publish()
      void this.refreshCredentials()
    })
    // Initial describe pass so badges render on first open.
    void this.refreshCredentials()
    return () => this.dispose()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.credentialsGeneration += 1
    this.unsubscribeScope?.()
    this.unsubscribeScope = undefined
    this.listeners.clear()
    for (const timer of this.guardTimers) clearTimeout(timer)
    this.guardTimers.clear()
  }

  /** Re-read the scope snapshot and re-describe current refs. */
  refresh(): void {
    if (this.disposed) return
    this.snapshot = this.derive()
    this.publish()
    void this.refreshCredentials()
  }

  /**
   * Badge refresh after a credentials-domain change names one of our refs.
   * The gate is the CURRENT DOC's ref set, not badge-map membership: a
   * previous describe may have failed (ref absent from the map) and this
   * event is the quiet retry that must still refresh (UX-08).
   */
  onCredentialRefUpdated(ref: string): void {
    if (this.disposed) return
    if (credentialRefsOfDoc(this.snapshot.doc).includes(ref)) void this.refreshCredentials()
  }

  /**
   * Re-describe every ref the current document names.
   *
   * FE-6: out-of-order-publish guard. Overlapping runs (a doc change or a
   * reference event while a describe is in flight) may settle out of order;
   * a run may publish only while it is still the newest run AND the doc's
   * ref set is still exactly the set it described. Stale results are
   * discarded instead of rolling back fresher views.
   */
  async refreshCredentials(): Promise<void> {
    if (this.disposed) return
    const refs = credentialRefsOfDoc(this.snapshot.doc)
    if (refs.length === 0) {
      this.credentialsGeneration += 1 // invalidate any in-flight describe
      if (Object.keys(this.snapshot.credentials).length > 0) {
        this.snapshot = { ...this.snapshot, credentials: EMPTY_CREDENTIALS, credentialsAt: this.snapshot.credentialsAt + 1 }
        this.publish()
      }
      return
    }
    const generation = ++this.credentialsGeneration
    const refsAtStart = refs
    try {
      const views = await this.guard(this.credentials.describe(refs), 'describe')
      if (this.disposed) return
      if (generation !== this.credentialsGeneration) return // superseded by a newer run
      const refsNow = credentialRefsOfDoc(this.snapshot.doc)
      if (refsNow.length !== refsAtStart.length || refsNow.some((ref, index) => ref !== refsAtStart[index])) {
        return // the document moved on while the describe was in flight
      }
      // Publish only what we asked for; unknown keys are dropped.
      const credentials: Record<string, CredentialInfo> = {}
      for (const ref of refs) {
        const view = views[ref]
        if (view) credentials[ref] = view
      }
      this.snapshot = { ...this.snapshot, credentials, credentialsAt: this.snapshot.credentialsAt + 1 }
      this.publish()
    } catch {
      // A describe failure must not break the section; badges stay
      // last-known/unknown and the next refresh attempt (event or write)
      // retries.
    }
  }

  /** Save one staged server: secrets first, then ONE atomic doc mutation. */
  async addServer(input: ServerSaveInput): Promise<SaveOutcome> {
    return this.enqueueWrite(() => this.addServerNow(input))
  }

  /** Import scanned servers atomically (one revision-fenced mutate). */
  async importServers(input: ImportServersInput): Promise<ImportSaveOutcome> {
    return this.enqueueWrite(() => this.importServersNow(input))
  }

  private async importServersNow(input: ImportServersInput): Promise<ImportSaveOutcome> {
    const base = this.snapshot
    if (base.status === 'loading') return { ok: false, reason: 'invalid' }
    if (base.status === 'unavailable') return { ok: false, reason: 'save-failed' }
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, reason: 'invalid' }
    }
    const workspaceIds = validateWorkspaceIds((input as { workspaceIds?: unknown }).workspaceIds)
    if (!workspaceIds.ok) return { ok: false, reason: 'invalid' }
    const rawServers = (input as { servers?: unknown }).servers
    if (!Array.isArray(rawServers) || rawServers.length > IMPORT_LIMITS.totalItems) {
      return { ok: false, reason: 'invalid' }
    }
    const existingNames = new Set(base.doc.servers.map((server) => server.serverName))
    const claimedNames = new Set<string>()
    const accepted: { server: ServerDef; name: string }[] = []
    const results: ImportResultView[] = []
    for (const raw of rawServers) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, reason: 'invalid' }
      }
      const rawId = (raw as { id?: unknown }).id
      const rawName = (raw as { name?: unknown }).name
      if (typeof rawId !== 'string' || typeof rawName !== 'string') {
        return { ok: false, reason: 'invalid' }
      }
      const displayName = boundImportDisplayName(rawName)
      const validated = validateImportServerInput(raw)
      if (!validated.ok) {
        results.push({ id: rawId, name: displayName, status: 'skipped', code: 'invalid' })
        continue
      }
      const value = validated.value
      if (existingNames.has(value.name)) {
        results.push({ id: value.id, name: displayName, status: 'skipped', code: 'name-taken' })
        continue
      }
      if (claimedNames.has(value.name)) {
        results.push({ id: value.id, name: displayName, status: 'skipped', code: 'duplicate' })
        continue
      }
      claimedNames.add(value.name)
      accepted.push({ name: value.name, server: importServerDef(value) })
      results.push({ id: value.id, name: displayName, status: 'imported' })
    }
    if (accepted.length === 0) {
      return { ok: true, results, enabledWorkspaces: 0 }
    }
    const importedNames = accepted.map((entry) => entry.name)
    const rows = new Map<string, Map<string, true>>()
    for (const [workspaceId, row] of Object.entries(base.doc.overrides)) {
      rows.set(workspaceId, new Map(Object.entries(row)))
    }
    for (const workspaceId of workspaceIds.ids) {
      const row = rows.get(workspaceId) ?? new Map<string, true>()
      for (const name of importedNames) row.set(name, true)
      rows.set(workspaceId, row)
    }
    const overrides = Object.fromEntries(
      [...rows].map(([workspaceId, row]) => [workspaceId, Object.fromEntries(row)]),
    ) as WorkspaceOverrides
    let disabled = base.doc.disabled
    for (const name of importedNames) disabled = setDisabledKey(disabled, name, false)
    const next: McpScopeDoc = {
      servers: [...base.doc.servers, ...accepted.map((entry) => entry.server)],
      overrides,
      disabled,
    }
    const plan = buildSaveOps(base.doc, next)
    if (plan.ops.length === 0) {
      return { ok: true, results, enabledWorkspaces: workspaceIds.ids.length }
    }
    const written = await this.applyOps(plan.ops, base.revision, next)
    if (!written.ok) {
      const reason = written.reason === 'secret-write-failed' ? 'save-failed' : written.reason
      return {
        ok: false,
        reason,
        ...(written.uncertain === true ? { uncertain: true } : {}),
      }
    }
    return { ok: true, results, enabledWorkspaces: workspaceIds.ids.length }
  }

  private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeTail.then(task, task)
    this.writeTail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private async addServerNow(input: ServerSaveInput): Promise<SaveOutcome> {
    const base = this.snapshot
    if (base.status === 'loading' || base.status === 'unavailable') {
      return { ok: false, reason: base.status === 'unavailable' ? 'save-failed' : 'invalid' }
    }
    const next: McpScopeDoc = {
      servers: [...base.doc.servers, input.server],
      overrides: base.doc.overrides,
      disabled: setDisabledKey(base.doc.disabled, input.server.serverName, input.enabled === false),
    }
    return this.submitPlan(base, next, input.secrets)
  }

  /**
   * Replace one server in place (edit flow). The staged definition replaces
   * the original at its index through the same whole-array save pipeline;
   * per-workspace enable records follow a rename (overrides are keyed by
   * serverName). A missing original means the list moved on — surface that
   * as a conflict instead of silently appending.
   */
  async replaceServer(oldServerName: string, input: ServerSaveInput): Promise<SaveOutcome> {
    return this.enqueueWrite(() => this.replaceServerNow(oldServerName, input))
  }

  private async replaceServerNow(
    oldServerName: string,
    input: ServerSaveInput,
  ): Promise<SaveOutcome> {
    const base = this.snapshot
    if (base.status === 'loading' || base.status === 'unavailable') {
      return { ok: false, reason: base.status === 'unavailable' ? 'save-failed' : 'invalid' }
    }
    if (!base.doc.servers.some((server) => server.serverName === oldServerName)) {
      return { ok: false, reason: 'conflict' }
    }
    const extras = transportExtrasOf(input.server)
    if (extras.length > 0) return { ok: false, reason: 'transport', fields: extras }
    const renamed = input.server.serverName !== oldServerName
    const servers = base.doc.servers.map((server) => (server.serverName === oldServerName ? input.server : server))
    const overrides = renamed
      ? renameOverrideKey(base.doc.overrides, oldServerName, input.server.serverName)
      : base.doc.overrides
    // A rename carries the global off-switch to the new name; the form's
    // allowed flag is then applied on top (a no-op when it already matches the
    // default, which is allowed).
    const carried = renamed
      ? renameDisabledKey(base.doc.disabled, oldServerName, input.server.serverName)
      : base.doc.disabled
    // Availability is owned by the detail page. A definition save that does
    // not explicitly stage it must not resurrect a server another surface
    // disabled (an editor draft can be older than the current document).
    const disabled =
      input.enabled === undefined
        ? carried
        : setDisabledKey(carried, input.server.serverName, input.enabled === false)
    // Force the servers array write even if the canonical rows compare equal:
    // this is the write that STRIPS raw cross-transport extras the canonical
    // comparison intentionally ignores, repairing the edited row.
    return this.submitPlan(base, { servers, overrides, disabled }, input.secrets, true)
  }

  /** Remove one server; credentials orphaned by the removal are cleared. */
  async removeServer(serverName: string): Promise<SaveOutcome> {
    return this.enqueueWrite(() => this.removeServerNow(serverName))
  }

  private async removeServerNow(serverName: string): Promise<SaveOutcome> {
    const base = this.snapshot
    const target = base.doc.servers.find((server) => server.serverName === serverName)
    if (!target) return { ok: true }
    const next: McpScopeDoc = {
      servers: base.doc.servers.filter((server) => server.serverName !== serverName),
      // Prune the removed server from every workspace's enable rows so a later
      // re-add cannot resurrect as ENABLED through an orphaned row.
      overrides: removeServerOverrides(base.doc.overrides, serverName),
      // Same for the global off-switch: re-adding starts allowed (and still off
      // in every workspace until one enables it).
      disabled: removeServerDisabled(base.doc.disabled, serverName),
    }
    return this.submitPlan(base, next, [])
  }

  /** Turn one server on or off for one workspace (atomic single-purpose mutation). */
  async toggleWorkspace(workspaceId: string, serverName: string, enabled: boolean): Promise<SaveOutcome> {
    return this.enqueueWrite(() => this.toggleWorkspaceNow(workspaceId, serverName, enabled))
  }

  private async toggleWorkspaceNow(
    workspaceId: string,
    serverName: string,
    enabled: boolean,
  ): Promise<SaveOutcome> {
    const base = this.snapshot
    if (base.status === 'loading' || base.status === 'unavailable') {
      return { ok: false, reason: 'save-failed' }
    }
    // A stale row (removed in another tab) must not write an orphan override:
    // a later re-add with the same name would otherwise start ENABLED there.
    if (!base.doc.servers.some((server) => server.serverName === serverName)) {
      return { ok: false, reason: 'conflict' }
    }
    const ops = toggleOp(base.doc, workspaceId, serverName, enabled)
    if (ops.length === 0) return { ok: true }
    const next = overrideDoc(base.doc, workspaceId, serverName, enabled)
    return this.applyOps(ops, base.revision, next)
  }

  /**
   * Global enable/disable of one server through the same save pipeline as any
   * other document write (revision fence + landed re-read). No secrets.
   */
  async setServerEnabled(serverName: string, enabled: boolean): Promise<SaveOutcome> {
    return this.enqueueWrite(() => this.setServerEnabledNow(serverName, enabled))
  }

  private async setServerEnabledNow(serverName: string, enabled: boolean): Promise<SaveOutcome> {
    const base = this.snapshot
    if (base.status === 'loading' || base.status === 'unavailable') {
      return { ok: false, reason: 'save-failed' }
    }
    if (!base.doc.servers.some((server) => server.serverName === serverName)) {
      return { ok: false, reason: 'conflict' }
    }
    const next = setServerDisabled(base.doc, serverName, !enabled)
    if (next === base.doc) return { ok: true }
    return this.submitPlan(base, next, [])
  }

  /** Batch per-workspace enable switch (one mutation; one path op per workspace). */
  async toggleWorkspaces(
    serverName: string,
    enabled: boolean,
    workspaceIds: readonly string[],
  ): Promise<SaveOutcome> {
    return this.enqueueWrite(() => this.toggleWorkspacesNow(serverName, enabled, workspaceIds))
  }

  private async toggleWorkspacesNow(
    serverName: string,
    enabled: boolean,
    workspaceIds: readonly string[],
  ): Promise<SaveOutcome> {
    const base = this.snapshot
    if (base.status === 'loading' || base.status === 'unavailable') {
      return { ok: false, reason: 'save-failed' }
    }
    if (!base.doc.servers.some((server) => server.serverName === serverName)) {
      return { ok: false, reason: 'conflict' }
    }
    let next = base.doc
    for (const workspaceId of workspaceIds) next = overrideDoc(next, workspaceId, serverName, enabled)
    const plan = buildSaveOps(base.doc, next)
    if (plan.ops.length === 0) return { ok: true }
    return this.applyOps(plan.ops, base.revision, next)
  }

  /**
   * Batch server switch for one workspace. The workspace-centric view can
   * toggle many servers at once, so this builds the whole next document and
   * emits ONE revision-fenced mutation (one path op per server) instead of
   * racing N independent writes.
   */
  async toggleWorkspaceServers(
    workspaceId: string,
    serverNames: readonly string[],
    enabled: boolean,
  ): Promise<SaveOutcome> {
    return this.enqueueWrite(() => this.toggleWorkspaceServersNow(workspaceId, serverNames, enabled))
  }

  private async toggleWorkspaceServersNow(
    workspaceId: string,
    serverNames: readonly string[],
    enabled: boolean,
  ): Promise<SaveOutcome> {
    const base = this.snapshot
    if (base.status === 'loading' || base.status === 'unavailable') {
      return { ok: false, reason: 'save-failed' }
    }
    const known = new Set(base.doc.servers.map((server) => server.serverName))
    let next = base.doc
    for (const serverName of serverNames) {
      if (!known.has(serverName)) continue
      next = overrideDoc(next, workspaceId, serverName, enabled)
    }
    const plan = buildSaveOps(base.doc, next)
    if (plan.ops.length === 0) return { ok: true }
    return this.applyOps(plan.ops, base.revision, next)
  }

  /**
   * Restore a mixed set of enable records in one mutation (bulk Undo). Rows
   * whose server vanished from the document are skipped: writing an orphan
   * override would let a later re-add of that name start ENABLED there.
   * Nothing restorable answers a conflict instead of a silent success.
   */
  async restoreScopeValues(
    entries: readonly { workspaceId: string; serverName: string; enabled: boolean }[],
  ): Promise<SaveOutcome> {
    return this.enqueueWrite(() => this.restoreScopeValuesNow(entries))
  }

  private async restoreScopeValuesNow(
    entries: readonly { workspaceId: string; serverName: string; enabled: boolean }[],
  ): Promise<SaveOutcome> {
    const base = this.snapshot
    if (base.status === 'loading' || base.status === 'unavailable') {
      return { ok: false, reason: 'save-failed' }
    }
    const known = new Set(base.doc.servers.map((server) => server.serverName))
    let next = base.doc
    let restorable = 0
    for (const entry of entries) {
      if (!known.has(entry.serverName)) continue
      restorable += 1
      next = overrideDoc(next, entry.workspaceId, entry.serverName, entry.enabled)
    }
    if (restorable === 0) return { ok: false, reason: 'conflict' }
    const plan = buildSaveOps(base.doc, next)
    if (plan.ops.length === 0) return { ok: true }
    return this.applyOps(plan.ops, base.revision, next)
  }

  /** Clear one stored credential literal (write-only domain, no doc write). */
  async unsetCredential(ref: string): Promise<SaveOutcome> {
    return this.enqueueWrite(() => this.unsetCredentialNow(ref))
  }

  private async unsetCredentialNow(ref: string): Promise<SaveOutcome> {
    if (!CREDENTIAL_REF_PATTERN.test(ref)) return { ok: false, reason: 'invalid' }
    try {
      await this.guard(this.credentials.unset(ref), 'unset')
    } catch {
      return { ok: false, reason: 'secret-write-failed', refs: [ref] }
    }
    void this.refreshCredentials()
    return { ok: true }
  }

  /**
   * Tri-state credential knowledge from the snapshot's badge map:
   * `configured` (a stored value exists), `unset` (describe proved none), or
   * `unknown` (describe failed / has not run). Unknown is NOT "unset": a save
   * failure must never delete a value it could not see.
   */
  private credentialStateOf(
    views: Readonly<Record<string, CredentialInfo>>,
    ref: string,
  ): 'configured' | 'unset' | 'unknown' {
    const view = views[ref]
    if (view === undefined) return 'unknown'
    return view.configured === true ? 'configured' : 'unset'
  }

  /**
   * Shared pipeline: (1) doc pre-validation, (2) sequential credential writes
   * for dirty secrets — any failure aborts BEFORE the document write with
   * auto-cleanup of the values this attempt newly stored, (3) one
   * revision-fenced mutation carrying the whole plan, whose landing is
   * verified by re-read. When the document write is refused or conflicts,
   * the credentials this attempt stored that were CONFIRMED UNSET before are
   * auto-unset: a cancelled/failed add must never leave an untraceable
   * literal behind (FE-1 / UX-02). Refs with a stored value OR an unknown
   * badge state are never unset — the old value cannot be restored, and a
   * failed describe must not be read as "there was nothing there".
   */
  private async submitPlan(
    base: McpStoreSnapshot,
    next: McpScopeDoc,
    secrets: readonly SecretWrite[],
    forceServers = false,
  ): Promise<SaveOutcome> {
    if (validateDoc(next).length > 0) return { ok: false, reason: 'invalid' }
    const dirty: SecretWrite[] = secrets.filter((s) => s.value.length > 0)
    for (const secret of dirty) {
      if (!CREDENTIAL_REF_PATTERN.test(secret.ref)) return { ok: false, reason: 'invalid' }
    }
    // Fresh describe for exactly the dirty refs: the bound snapshot may predate
    // a credential the user just typed, and "unknown" must never be mistaken
    // for "unset" in the failure cleanup below. A describe failure leaves the
    // refs unknown (protected).
    let credentialViews: Readonly<Record<string, CredentialInfo>> = base.credentials
    const dirtyRefs = [...new Set(dirty.map((secret) => secret.ref))]
    if (dirtyRefs.length > 0) {
      try {
        const fresh = await this.guard(this.credentials.describe(dirtyRefs), 'describe')
        credentialViews = { ...base.credentials, ...fresh }
      } catch {
        /* degraded: every dirty ref stays unknown/protected */
      }
    }
    // Refs that are NOT confirmed unset are protected from failure cleanup.
    const protectedRefs = new Set(
      dirty
        .filter((secret) => this.credentialStateOf(credentialViews, secret.ref) !== 'unset')
        .map((secret) => secret.ref),
    )
    const failedRefs: string[] = []
    const newlyStored: string[] = []
    for (const secret of dirty) {
      const generation = (this.secretGeneration.get(secret.ref) ?? 0) + 1
      this.secretGeneration.set(secret.ref, generation)
      try {
        await this.guardCredentialSet(this.credentials.set(secret.ref, secret.value), secret.ref, generation)
        newlyStored.push(secret.ref)
      } catch {
        failedRefs.push(secret.ref)
      }
    }
    if (failedRefs.length > 0) {
      // Abort-on-secret-failure: partial writes of THIS attempt are undone
      // (new values only); the doc itself is untouched.
      await this.cleanupNewlyStored(newlyStored, protectedRefs)
      return { ok: false, reason: 'secret-write-failed', refs: failedRefs }
    }
    const plan = buildSaveOps(base.doc, next, forceServers)
    if (plan.ops.length > 0) {
      const written = await this.applyOps(plan.ops, base.revision, next)
      if (!written.ok) {
        // An uncertain timeout never proved the mutation was refused: the doc
        // may land later, so the newly stored secrets must NOT be deleted.
        if (written.uncertain === true) {
          return dirty.length > 0
            ? { ...written, keptSecretRefs: dirty.map((secret) => secret.ref) }
            : written
        }
        // Doc write refused/conflicted: undo the secrets this attempt wrote
        // (new refs only), then report. Refs that already held a value keep
        // the newly typed literal — the old value cannot be restored — and
        // that fact is surfaced for honest copy.
        await this.cleanupNewlyStored(newlyStored, protectedRefs)
        const kept = dirty
          .filter((secret) => this.credentialStateOf(credentialViews, secret.ref) !== 'unset')
          .map((secret) => secret.ref)
        return kept.length > 0 ? { ...written, keptSecretRefs: kept } : written
      }
    }
    if (plan.unsetRefs.length > 0) {
      await this.unsetQuietly(plan.unsetRefs)
    }
    return { ok: true }
  }

  /**
   * Best-effort cleanup of refs this attempt stored that had no value before.
   * A ref the CURRENT (post-refresh) document still references is never
   * unset: the refusal path is exactly when another writer may have just
   * committed that ref into a document that won — deleting it would destroy
   * the winner's fresh value (R2S-1).
   */
  private async cleanupNewlyStored(
    newlyStored: readonly string[],
    protectedRefs: ReadonlySet<string>,
  ): Promise<void> {
    const referenced = new Set(credentialRefsOfDoc(this.snapshot.doc))
    const cleanup = newlyStored.filter((ref) => !protectedRefs.has(ref) && !referenced.has(ref))
    if (cleanup.length > 0) await this.unsetQuietly(cleanup)
  }

  /** Best-effort credential cleanup after a successful document write. */
  private async unsetQuietly(refs: readonly string[]): Promise<void> {
    for (const ref of refs) {
      try {
        await this.guard(this.credentials.unset(ref), 'unset')
      } catch {
        // Best effort: an unset refusal (e.g. inherited-env shadowing) must
        // not fail an already committed removal.
      }
    }
    if (refs.length > 0) void this.refreshCredentials()
  }

  /**
   * One atomic, revision-fenced scope mutation with LANDED verification.
   *
   * A settled mutation alone cannot report success: 0.1.7's `ConfigForm`
   * resolves `false` for a refusal (reloading Host state internally), and
   * earlier generations resolved void even when the Host refused (a silent
   * mirror reload). After the mutation settles we re-read the scope snapshot
   * and compare the doc against the intended one (both normalized); anything
   * but an exact match means the write did not land and must surface as a
   * conflict — never as ok (FE-1). The catch branch covers local/transport
   * faults only.
   */
  private async applyOps(
    ops: readonly SettingsPathOpView[],
    expectedRevision: number | undefined,
    expectedDoc: McpScopeDoc,
  ): Promise<SaveOutcome> {
    let thrown: unknown
    try {
      await this.guard(this.scope.mutate(ops, expectedRevision), 'mutate')
    } catch (error) {
      thrown = error
    }
    if (this.disposed) return { ok: false, reason: 'save-failed' }
    this.refresh()
    if (thrown !== undefined) {
      if (thrown instanceof WriteTimeoutError) {
        return { ok: false, reason: 'save-failed', uncertain: true }
      }
      return { ok: false, reason: classifySaveError(thrown) }
    }
    return docsEqual(this.snapshot.doc, expectedDoc) ? { ok: true } : { ok: false, reason: 'conflict' }
  }

  private derive(): McpStoreSnapshot {
    const view = this.scope.getSnapshot()
    const prev = this.snapshot?.credentials ?? EMPTY_CREDENTIALS
    const prevAt = this.snapshot?.credentialsAt ?? 0
    return {
      status: view.status,
      doc: decodeDoc(view.value),
      revision: view.revision,
      writable: view.writable,
      credentials: prev,
      credentialsAt: prevAt,
    }
  }

  private publish(): void {
    if (this.disposed) return
    for (const listener of [...this.listeners]) listener()
  }
}
