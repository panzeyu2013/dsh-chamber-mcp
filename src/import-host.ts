/**
 * Host half of the Codex / Claude Code MCP import: read-only scan of the two
 * user-level configuration files plus the singleton HMAC importer.
 *
 * This module never writes documents, credentials or official state and never
 * connects to or starts a server. All I/O, environment, directory, workspace
 * and name reads go through injectable ports so tests never touch a real HOME.
 *
 * @module
 */

import { createHash, createHmac, randomBytes } from 'node:crypto'
import { readFile as fsReadFile, stat as fsStat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import type { HostLogger } from './log.js'
import { sanitizeLogText } from './log.js'
import type { McpScopeDoc } from './shared/model.js'
import {
  IMPORT_LIMITS,
  boundImportDetail,
  boundImportDisplayName,
  boundImportDisplayProject,
  hasImportForbiddenText,
  importCredentialBlock,
  importTemplateBlock,
  importUrlShapeBlock,
  importUtf8Bytes,
  isSafeImportEnvironmentDetail,
  sanitizeImportDisplay,
  validateImportDefinition,
  validateImportName,
  validateImportProjectEntry,
  validateImportProjectLimit,
  validateWorkspaceIds,
  type ImportBlockKind,
  type ImportBlockView,
  type ImportDefinitionView,
  type ImportItemView,
  type ImportScanView,
  type ImportSourceView,
} from './shared/import-rules.js'
import type { ImportSourceKind } from './shared/wire.js'

/** Injectable host I/O and environment ports (tests never read the real HOME). */
export interface HostImportIo {
  readFile(path: string): Promise<string>
  stat(path: string): Promise<{ isDirectory(): boolean }>
  /** Optional pre-read size probe; lets a source be refused before allocation. */
  fileSize?(path: string): Promise<number>
  env(name: string): string | undefined
  home(): string
}

/** All host-side inputs of one importer instance. */
export interface HostImportPorts extends HostImportIo {
  workspaceRegistry: { list(): readonly unknown[] }
  getDoc(): McpScopeDoc
  managedNames(): readonly string[]
  reservedRuntimeNames(): readonly string[]
  logger?: HostLogger
}

/** Fixed failure codes the scan can return (mapped by the route). */
export type HostImportFailureCode = 'unavailable' | 'too-many' | 'internal'

/** Scan outcome: a frozen ImportScanView or a fixed failure code (never throws). */
export type HostImportOutcome =
  | { readonly ok: true; readonly value: ImportScanView }
  | { readonly ok: false; readonly code: HostImportFailureCode }

/** The singleton importer. */
export interface HostImporter {
  scan(): Promise<HostImportOutcome>
}

/**
 * Frozen launch-environment reading rule: read the optional launchEnvironment
 * service's process layer; only a missing service or an access failure falls
 * back to the provided fallback env (process.env in the entry). A present
 * service with a missing process-layer entry returns undefined and never reads
 * materialized/.env layers.
 */
export function createHostEnvironmentReader(
  readService: () => unknown,
  fallbackEnv: (name: string) => string | undefined,
): (name: string) => string | undefined {
  return (name: string): string | undefined => {
    let environment: unknown
    try {
      environment = readService()
    } catch {
      return fallbackEnv(name)
    }
    if (environment === undefined || environment === null) return fallbackEnv(name)
    if (typeof environment !== 'object') return undefined
    const getFrom = (environment as { getFrom?: unknown }).getFrom
    if (typeof getFrom !== 'function') return undefined
    try {
      const entry: unknown = getFrom.call(environment, name, ['process'])
      if (entry === null || typeof entry !== 'object') return undefined
      const value = (entry as { value?: unknown }).value
      return typeof value === 'string' ? value : undefined
    } catch {
      return fallbackEnv(name)
    }
  }
}

/** Default Node I/O ports; the plugin entry supplies the context-aware env port. */
export const nodeImportIo: HostImportIo = {
  readFile: async (path: string): Promise<string> => fsReadFile(path, 'utf8'),
  stat: async (path: string): Promise<{ isDirectory(): boolean }> => {
    const info = await fsStat(path)
    return { isDirectory: () => info.isDirectory() }
  },
  fileSize: async (path: string): Promise<number> => (await fsStat(path)).size,
  env: (name: string): string | undefined => process.env[name],
  home: (): string => homedir(),
}

interface RawEntry {
  readonly name: string
  readonly project: string | undefined
  readonly disabled: boolean
  readonly entry: unknown
}

type SourceRead =
  | { readonly kind: ImportSourceKind; readonly path: string; readonly state: 'missing' }
  | {
      readonly kind: ImportSourceKind
      readonly path: string
      readonly state: 'unreadable'
      readonly reason: 'access' | 'syntax' | 'limit'
    }
  | {
      readonly kind: ImportSourceKind
      readonly path: string
      readonly state: 'read'
      readonly entries: readonly RawEntry[]
    }

interface ScanContext {
  readonly key: Buffer
  readonly taken: ReadonlySet<string>
  readonly isDirectory: (path: string) => Promise<boolean>
}

const APP_ENTRY_NAMES: ReadonlySet<string> = new Set(['node_repl', 'computer-use'])

function isTable(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean'
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(isString)
}

function isNotFound(error: unknown): boolean {
  return error !== null && typeof error === 'object' && (error as { code?: unknown }).code === 'ENOENT'
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function fileIn(named: string | undefined, fallback: string, file: string): string {
  return resolve(named === undefined || named.trim() === '' ? fallback : named, file)
}

function isAppCommand(command: string): boolean {
  return command.includes('/ChatGPT.app/') || (!command.startsWith('/') && command.includes('.app/'))
}

function block(kind: ImportBlockKind, detail?: string): ImportBlockView {
  if (detail === undefined) return { kind }
  return { kind, detail: boundImportDetail(detail) }
}

function safeEnvironmentDetail(value: string): string | undefined {
  return isSafeImportEnvironmentDetail(value) ? value : undefined
}

function itemId(kind: ImportSourceKind, name: string, project: string | undefined): string {
  const hash = createHash('sha256')
    .update(JSON.stringify([kind, project === undefined ? null : project, name]), 'utf8')
    .digest('hex')
  return 'imp_' + hash.slice(0, 32)
}

function itemDigest(
  key: Buffer,
  id: string,
  definition: ImportDefinitionView | undefined,
  disabled: boolean,
  blocked: ImportBlockView | undefined,
): string {
  const payload = [id, definition === undefined ? null : definition, disabled, blocked === undefined ? null : blocked]
  return createHmac('sha256', key).update(JSON.stringify(payload), 'utf8').digest('hex')
}

function logSource(ports: HostImportPorts, kind: ImportSourceKind, path: string, reason: string): void {
  ports.logger?.warn(
    'mcp-scope(import): event=source-read source=' + kind + ' state=unreadable reason=' + reason +
      ' path=' + sanitizeLogText(path),
  )
}

function tableAt(owner: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = owner[key] ?? {}
  if (!isTable(value)) throw new TypeError(key + ' is not an object')
  return value
}

function parseCodex(text: string): RawEntry[] {
  const document: unknown = parseToml(text)
  if (!isTable(document)) throw new TypeError('document is not a table')
  const serversValue = document['mcp_servers'] ?? {}
  if (!isTable(serversValue)) throw new TypeError('mcp_servers is not a table')
  const entries: RawEntry[] = []
  for (const [name, entry] of Object.entries(serversValue)) {
    entries.push({
      name,
      project: undefined,
      disabled: isTable(entry) && entry['enabled'] === false,
      entry,
    })
  }
  return entries
}

function parseClaude(text: string): RawEntry[] {
  const document: unknown = JSON.parse(text)
  if (!isTable(document)) throw new TypeError('document is not an object')
  const entries: RawEntry[] = []
  const user = tableAt(document, 'mcpServers')
  for (const [name, entry] of Object.entries(user)) {
    entries.push({ name, project: undefined, disabled: false, entry })
  }
  const projects = tableAt(document, 'projects')
  for (const project of Object.keys(projects)) {
    const settings = tableAt(projects, project)
    const off = settings['disabledMcpServers']
    const local = tableAt(settings, 'mcpServers')
    for (const [name, entry] of Object.entries(local)) {
      entries.push({
        name,
        project,
        disabled: Array.isArray(off) && off.includes(name),
        entry,
      })
    }
  }
  return entries
}

function firstBadField(kind: ImportSourceKind, record: Record<string, unknown>): string | undefined {
  if (kind === 'codex') {
    const order: readonly (readonly [string, (value: unknown) => boolean])[] = [
      ['command', isString],
      ['url', isString],
      ['args', isStringArray],
      ['cwd', isString],
      ['environment_id', isString],
      ['enabled', isBoolean],
      ['type', isString],
    ]
    for (const [key, check] of order) {
      const value = record[key]
      if (value !== undefined && !check(value)) return key
    }
    return undefined
  }
  const order: readonly (readonly [string, (value: unknown) => boolean])[] = [
    ['type', isString],
    ['command', isString],
    ['url', isString],
    ['args', isStringArray],
  ]
  for (const [key, check] of order) {
    const value = record[key]
    if (value !== undefined && !check(value)) return key
  }
  return undefined
}

function argsContentBlock(args: readonly string[] | undefined): ImportBlockView | undefined {
  if (args === undefined) return undefined
  if (args.some((arg) => arg === '' || arg !== arg.trim())) return block('entry', 'args')
  return undefined
}

async function buildItem(kind: ImportSourceKind, entry: RawEntry, ctx: ScanContext): Promise<ImportItemView> {
  const id = itemId(kind, entry.name, entry.project)
  const displayName = boundImportDisplayName(entry.name)
  const displayProject = entry.project === undefined ? undefined : boundImportDisplayProject(entry.project)

  const finishBlocked = (verdict: ImportBlockView): ImportItemView => {
    const digest = itemDigest(ctx.key, id, undefined, entry.disabled, verdict)
    return {
      id,
      digest,
      name: displayName,
      ...(displayProject === undefined ? {} : { project: displayProject }),
      disabled: entry.disabled,
      blocked: verdict,
    }
  }

  const finishImported = (definition: ImportDefinitionView): ImportItemView => {
    const digest = itemDigest(ctx.key, id, definition, entry.disabled, undefined)
    const item: ImportItemView = {
      id,
      digest,
      name: displayName,
      ...(displayProject === undefined ? {} : { project: displayProject }),
      disabled: entry.disabled,
      definition,
    }
    return importUtf8Bytes(JSON.stringify(item)) > IMPORT_LIMITS.itemBytes
      ? finishBlocked(block('limit', 'item'))
      : item
  }

  const record = entry.entry
  if (!isTable(record)) return finishBlocked(block('entry'))

  const badField = firstBadField(kind, record)
  if (badField !== undefined) return finishBlocked(block('entry', badField))

  const rawCommand = typeof record['command'] === 'string' ? record['command'] : undefined
  const rawUrl = typeof record['url'] === 'string' ? record['url'] : undefined
  const rawArgs = Array.isArray(record['args']) ? (record['args'] as string[]) : undefined
  const rawCwd = kind === 'codex' && typeof record['cwd'] === 'string' ? record['cwd'] : undefined
  const rawEnvironmentId =
    kind === 'codex' && typeof record['environment_id'] === 'string' ? record['environment_id'] : undefined
  const rawType = typeof record['type'] === 'string' ? record['type'] : undefined
  const hasCommand = rawCommand !== undefined
  const hasUrl = rawUrl !== undefined

  if (hasCommand && hasUrl) return finishBlocked(block('entry', 'url'))

  if (kind === 'codex') {
    if (hasCommand) {
      if (rawType !== undefined && rawType !== 'stdio') return finishBlocked(block('transport', 'type'))
    } else if (hasUrl) {
      if (rawType !== undefined && rawType !== 'http' && rawType !== 'streamable-http') {
        return finishBlocked(block('transport', 'type'))
      }
    }
  } else {
    const type = rawType ?? 'stdio'
    if (type !== 'stdio' && type !== 'http' && type !== 'streamable-http') {
      return finishBlocked(block('transport', 'type'))
    }
  }

  const isStdio = kind === 'codex' ? hasCommand : (rawType ?? 'stdio') === 'stdio'

  if (kind === 'codex') {
    if (!hasCommand && !hasUrl) return finishBlocked(block('entry', 'command'))
    if (hasCommand) {
      if (rawCommand.trim() === '') return finishBlocked(block('entry', 'command'))
      const argsBlock = argsContentBlock(rawArgs)
      if (argsBlock !== undefined) return finishBlocked(argsBlock)
    } else if (hasUrl) {
      const argsBlock = argsContentBlock(rawArgs)
      if (argsBlock !== undefined) return finishBlocked(argsBlock)
      const shape = importUrlShapeBlock(rawUrl)
      if (shape !== undefined) return finishBlocked(shape)
    }
  } else if (isStdio) {
    if (rawCommand === undefined) {
      if (rawUrl !== undefined) return finishBlocked(block('entry', 'type'))
      return finishBlocked(block('entry', 'command'))
    }
    if (rawCommand.trim() === '') return finishBlocked(block('entry', 'command'))
    const argsBlock = argsContentBlock(rawArgs)
    if (argsBlock !== undefined) return finishBlocked(argsBlock)
  } else {
    if (rawUrl === undefined) return finishBlocked(block('entry', 'url'))
    const argsBlock = argsContentBlock(rawArgs)
    if (argsBlock !== undefined) return finishBlocked(argsBlock)
    const shape = importUrlShapeBlock(rawUrl)
    if (shape !== undefined) return finishBlocked(shape)
  }

  if (kind === 'claude-code' && entry.project !== undefined) {
    const projectBlock = validateImportProjectEntry(entry.project)
    if (projectBlock !== undefined) return finishBlocked(projectBlock)
  }

  if (kind === 'codex' && hasCommand && rawCommand !== undefined && APP_ENTRY_NAMES.has(entry.name) && isAppCommand(rawCommand)) {
    return finishBlocked(block('app-entry'))
  }

  if (kind === 'codex' && rawEnvironmentId !== undefined && rawEnvironmentId !== 'local') {
    return finishBlocked(block('environment', safeEnvironmentDetail(rawEnvironmentId)))
  }

  const checkValues: string[] = []
  if (kind === 'codex') {
    if (rawCommand !== undefined) checkValues.push(rawCommand)
    if (rawArgs !== undefined) checkValues.push(...rawArgs)
    if (rawCwd !== undefined) checkValues.push(rawCwd)
    if (rawUrl !== undefined) checkValues.push(rawUrl)
  } else {
    if (rawCommand !== undefined) checkValues.push(rawCommand)
    if (rawArgs !== undefined) checkValues.push(...rawArgs)
    if (isStdio && entry.project !== undefined) checkValues.push(entry.project)
    if (rawUrl !== undefined) checkValues.push(rawUrl)
  }
  const template = importTemplateBlock(checkValues)
  if (template !== undefined) return finishBlocked(template)
  const credential = importCredentialBlock(checkValues, isStdio ? undefined : rawUrl)
  if (credential !== undefined) return finishBlocked(credential)

  const nameBlock = validateImportName(entry.name)
  if (nameBlock !== undefined) return finishBlocked(nameBlock)
  if (ctx.taken.has(entry.name)) {
    const holder = hasImportForbiddenText(entry.name) || importUtf8Bytes(entry.name) > IMPORT_LIMITS.detailBytes
      ? undefined
      : entry.name
    return finishBlocked(block('name-taken', holder))
  }

  if (kind === 'claude-code' && isStdio && entry.project !== undefined) {
    if (!(await ctx.isDirectory(entry.project))) return finishBlocked(block('directory'))
  }

  if (kind === 'claude-code' && typeof entry.project === 'string') {
    const projectLimit = validateImportProjectLimit(entry.project)
    if (projectLimit !== undefined) return finishBlocked(projectLimit)
  }

  let definition: ImportDefinitionView
  if (isStdio) {
    if (rawCommand === undefined) return finishBlocked(block('entry', 'command'))
    const command = rawCommand.trim()
    const args = rawArgs !== undefined && rawArgs.length > 0 ? rawArgs : undefined
    let cwd: string | undefined
    if (kind === 'codex') {
      if (rawCwd !== undefined) {
        const trimmed = rawCwd.trim()
        if (trimmed !== '') cwd = trimmed
      }
    } else if (entry.project !== undefined) {
      cwd = entry.project
    }
    definition = {
      transport: 'stdio',
      command,
      ...(args === undefined ? {} : { args }),
      ...(cwd === undefined ? {} : { cwd }),
    }
  } else {
    if (rawUrl === undefined) return finishBlocked(block('entry', 'url'))
    definition = { transport: 'streamable-http', url: rawUrl.trim() }
  }

  // Remote entries carry fields the shared definition DTO omits (Codex cwd and
  // raw args), so enforce their portion of the frozen limit table here in
  // order; the final shared predicate below enforces command/cwd/arg/args/
  // definition limits for stdio and URL/definition limits for remote.
  if (definition.transport === 'streamable-http') {
    if (kind === 'codex' && rawCwd !== undefined && rawCwd.trim() !== '' && importUtf8Bytes(rawCwd.trim()) > IMPORT_LIMITS.commandBytes) {
      return finishBlocked(block('limit', 'cwd'))
    }
    if (importUtf8Bytes(definition.url) > IMPORT_LIMITS.commandBytes) {
      return finishBlocked(block('limit', 'url'))
    }
    if (rawArgs !== undefined) {
      for (const arg of rawArgs) {
        if (importUtf8Bytes(arg) > IMPORT_LIMITS.argBytes) return finishBlocked(block('limit', 'arg'))
      }
      if (rawArgs.length > IMPORT_LIMITS.argsCount) return finishBlocked(block('limit', 'args'))
    }
  }
  // Final cross-check through the shared predicate/normalizer (the same one the
  // controller and runtime use). Codex entry.cwd was trimmed above; a Claude
  // project-local cwd is kept raw by the shared validator too.
  const checked = validateImportDefinition(definition)
  if (!checked.ok) return finishBlocked(checked.blocked)
  return finishImported(checked.definition)
}

async function readSource(
  kind: ImportSourceKind,
  rawPath: string,
  parse: (text: string) => RawEntry[],
  ports: HostImportPorts,
): Promise<SourceRead> {
  const path = sanitizeImportDisplay(rawPath, IMPORT_LIMITS.pathBytes)
  if (ports.fileSize !== undefined) {
    try {
      const size = await ports.fileSize(rawPath)
      if (size > IMPORT_LIMITS.fileBytes) {
        logSource(ports, kind, path, 'limit')
        return { kind, path, state: 'unreadable', reason: 'limit' }
      }
    } catch (error) {
      if (isNotFound(error)) return { kind, path, state: 'missing' }
      logSource(ports, kind, path, 'access')
      return { kind, path, state: 'unreadable', reason: 'access' }
    }
  }
  let text: string
  try {
    text = await ports.readFile(rawPath)
  } catch (error) {
    if (isNotFound(error)) return { kind, path, state: 'missing' }
    logSource(ports, kind, path, 'access')
    return { kind, path, state: 'unreadable', reason: 'access' }
  }
  if (importUtf8Bytes(text) > IMPORT_LIMITS.fileBytes) {
    logSource(ports, kind, path, 'limit')
    return { kind, path, state: 'unreadable', reason: 'limit' }
  }
  let entries: RawEntry[]
  try {
    entries = parse(stripBom(text))
  } catch {
    logSource(ports, kind, path, 'syntax')
    return { kind, path, state: 'unreadable', reason: 'syntax' }
  }
  return { kind, path, state: 'read', entries }
}

async function toSourceView(read: SourceRead, ctx: ScanContext): Promise<ImportSourceView> {
  if (read.state === 'missing') return { kind: read.kind, path: read.path, state: 'missing' }
  if (read.state === 'unreadable') {
    return { kind: read.kind, path: read.path, state: 'unreadable', reason: read.reason }
  }
  const servers: ImportItemView[] = []
  for (const entry of read.entries) servers.push(await buildItem(read.kind, entry, ctx))
  return { kind: read.kind, path: read.path, state: 'read', servers }
}

async function scanOnce(ports: HostImportPorts, key: Buffer): Promise<HostImportOutcome> {
  const fail = (code: HostImportFailureCode): HostImportOutcome => {
    ports.logger?.warn('mcp-scope(import): event=scan result=' + code)
    return { ok: false, code }
  }

  let doc: McpScopeDoc
  try {
    const rawDoc: unknown = ports.getDoc()
    if (rawDoc === null || typeof rawDoc !== 'object' || !Array.isArray((rawDoc as { servers?: unknown }).servers)) {
      return fail('unavailable')
    }
    doc = rawDoc as McpScopeDoc
  } catch {
    return fail('unavailable')
  }

  let runtimeNames: readonly string[]
  try {
    const raw = ports.reservedRuntimeNames()
    if (!Array.isArray(raw)) return fail('unavailable')
    runtimeNames = raw.filter(isString)
  } catch {
    return fail('unavailable')
  }

  let officialNames: readonly string[] = []
  try {
    const raw = ports.managedNames()
    if (Array.isArray(raw)) officialNames = raw.filter(isString)
  } catch {
    officialNames = []
  }

  let workspaceIds: readonly string[]
  try {
    const rawList = ports.workspaceRegistry.list()
    if (!Array.isArray(rawList)) return fail('internal')
    const rawIds: unknown[] = []
    for (const workspace of rawList) {
      if (workspace === null || typeof workspace !== 'object' || Array.isArray(workspace)) {
        return fail('too-many')
      }
      const id = (workspace as { id?: unknown }).id
      if (typeof id !== 'string') return fail('too-many')
      rawIds.push(id)
    }
    const validated = validateWorkspaceIds(rawIds)
    if (!validated.ok) return fail('too-many')
    workspaceIds = validated.ids
  } catch {
    return fail('unavailable')
  }

  const taken = new Set<string>()
  for (const row of doc.servers) {
    const serverName = row !== null && typeof row === 'object' ? (row as { serverName?: unknown }).serverName : undefined
    if (isString(serverName)) taken.add(serverName)
  }
  for (const name of officialNames) taken.add(name)
  for (const name of runtimeNames) taken.add(name)

  let home: string
  let codexHome: string | undefined
  let claudeConfigDir: string | undefined
  try {
    home = ports.home()
    codexHome = ports.env('CODEX_HOME')
    claudeConfigDir = ports.env('CLAUDE_CONFIG_DIR')
  } catch {
    return fail('internal')
  }

  const codexPath = fileIn(codexHome, join(home, '.codex'), 'config.toml')
  const claudePath = fileIn(claudeConfigDir, home, '.claude.json')

  const codexRead = await readSource('codex', codexPath, parseCodex, ports)
  const claudeRead = await readSource('claude-code', claudePath, parseClaude, ports)
  const codexCount = codexRead.state === 'read' ? codexRead.entries.length : 0
  const claudeCount = claudeRead.state === 'read' ? claudeRead.entries.length : 0
  if (
    codexCount > IMPORT_LIMITS.itemsPerSource ||
    claudeCount > IMPORT_LIMITS.itemsPerSource ||
    codexCount + claudeCount > IMPORT_LIMITS.totalItems
  ) {
    return fail('too-many')
  }

  const directoryCache = new Map<string, boolean>()
  const isDirectory = async (path: string): Promise<boolean> => {
    const cached = directoryCache.get(path)
    if (cached !== undefined) return cached
    let result = false
    try {
      const info = await ports.stat(path)
      result = info.isDirectory()
    } catch {
      result = false
    }
    directoryCache.set(path, result)
    return result
  }
  const ctx: ScanContext = { key, taken, isDirectory }
  const sources = [await toSourceView(codexRead, ctx), await toSourceView(claudeRead, ctx)]
  const view: ImportScanView = { v: 1, workspaceIds, sources }
  if (importUtf8Bytes(JSON.stringify(view)) > IMPORT_LIMITS.responseBytes) return fail('too-many')
  ports.logger?.info(
    'mcp-scope(import): event=scan result=ok items=' + String(codexCount + claudeCount),
  )
  return { ok: true, value: view }
}

/** Create the single host importer instance (with its one random HMAC key). */
export function createHostImporter(ports: HostImportPorts): HostImporter {
  const key = randomBytes(32)
  return {
    scan: async (): Promise<HostImportOutcome> => {
      try {
        return await scanOnce(ports, key)
      } catch {
        ports.logger?.warn('mcp-scope(import): event=scan result=internal')
        return { ok: false, code: 'internal' }
      }
    },
  }
}
