/**
 * Browser-safe pure rules for the host-file MCP import feature.
 *
 * This module has no Node or third-party runtime imports so the host scanner,
 * the client controller and the client runtime can share one predicate layer.
 * Scan-only canonical normalization lives in the host importer; existing
 * paste-import rules stay independent.
 */

import { SERVER_NAME_PATTERN } from './defaults.js'
import { RESERVED_OVERRIDE_KEYS } from './model.js'
import {
  IMPORT_BLOCK_KINDS,
  IMPORT_SOURCE_KINDS,
  type ImportBlockKind,
  type ImportBlockView,
  type ImportDefinitionView,
  type ImportItemView,
  type ImportScanView,
  type ImportServerInput,
  type ImportSourceKind,
  type ImportSourceView,
} from './wire.js'

/** Frozen numeric/text bounds of the import scan and write contracts. */
export const IMPORT_LIMITS = Object.freeze({
  fileBytes: 4 * 1024 * 1024,
  nameChars: 32,
  pathBytes: 512,
  projectBytes: 512,
  commandBytes: 4096,
  argBytes: 4096,
  argsCount: 128,
  definitionBytes: 16 * 1024,
  itemBytes: 20 * 1024,
  detailBytes: 128,
  itemsPerSource: 128,
  totalItems: 256,
  responseBytes: 8 * 1024 * 1024,
  workspaceIdsCount: 1024,
  workspaceIdBytes: 256,
  displayNameBytes: 128,
  displayProjectBytes: 512,
  scanTimeoutMs: 15_000,
})

/** Fixed id shape minted by the host importer. */
const IMPORT_ID_PATTERN = /^imp_[0-9a-f]{32}$/
/** Fixed digest shape (HMAC-SHA256 hex). */
const IMPORT_DIGEST_PATTERN = /^[0-9a-f]{64}$/
/** Shared safe-character predicate for the bounded environment-id detail. */
const IMPORT_ENVIRONMENT_DETAIL_PATTERN = /^[A-Za-z0-9._:@-]{1,64}$/

export function isSafeImportEnvironmentDetail(value: string): boolean {
  return IMPORT_ENVIRONMENT_DETAIL_PATTERN.test(value)
}

const ENCODER = new TextEncoder()

/** UTF-8 byte length of a string (TextEncoder is available in Node and browsers). */
export function importUtf8Bytes(value: string): number {
  return ENCODER.encode(value).byteLength
}

const FORBIDDEN_TEXT = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/

function isLoneSurrogate(codePoint: number): boolean {
  return codePoint >= 0xd800 && codePoint <= 0xdfff
}

function isForbiddenCodePoint(ch: string): boolean {
  const cp = ch.codePointAt(0)
  if (cp === undefined) return true
  if (isLoneSurrogate(cp)) return true
  return FORBIDDEN_TEXT.test(ch)
}

/** True when text contains CR/LF/NUL, other controls, bidi controls or lone surrogates. */
export function hasImportForbiddenText(value: string): boolean {
  for (const ch of value) {
    if (isForbiddenCodePoint(ch)) return true
  }
  return false
}

/** True when the string contains any `${...}` template expression. */
export function containsImportTemplate(value: string): boolean {
  const start = value.indexOf('${')
  return start >= 0 && value.indexOf('}', start + 2) >= 0
}

const INLINE_FLAG = /(?:^|\s)--?(?:[\w-]+[-_])?(?:api[-_]?key|(?:(?:access|auth)[-_]?)?token|password|(?:client[-_]?)?secret)(?:[=\s]|$)/i
const INLINE_AUTH = /(?:^|[\s=])(?:(?:proxy-)?authorization:|x-api-key:|bearer\s)/i
const INLINE_KEY_VALUE = /(?:^|\s)[\w-]*(?:token|password|secret|api[-_]?key)=/i
// Stdio bridges can also take an endpoint as an argument or --url=... value.
const INLINE_URL = /(?:^|[\s=])https?:\/\/(\S+)/gi

/** True when text looks like an inline credential flag/header/value pair. */
function hasImportInlineCredential(value: string): boolean {
  if (INLINE_FLAG.test(value) || INLINE_AUTH.test(value) || INLINE_KEY_VALUE.test(value)) return true
  if (value.includes('://')) {
    for (const match of value.matchAll(INLINE_URL)) {
      if (/^[^/]*@|[?#]/.test(match[1]!)) return true
    }
  }
  return false
}

/**
 * Sanitize a display string and truncate it on code-point boundaries to at
 * most maxBytes UTF-8 bytes; an ellipsis is included in the limit.
 */
export function sanitizeImportDisplay(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  let clean = ''
  for (const ch of value) {
    if (!isForbiddenCodePoint(ch)) clean += ch
  }
  if (importUtf8Bytes(clean) <= maxBytes) return clean
  const ellipsis = '\u2026'
  const ellipsisBytes = importUtf8Bytes(ellipsis)
  if (ellipsisBytes > maxBytes) {
    let out = ''
    let used = 0
    for (const ch of clean) {
      const bytes = importUtf8Bytes(ch)
      if (used + bytes > maxBytes) break
      out += ch
      used += bytes
    }
    return out
  }
  const budget = maxBytes - ellipsisBytes
  let out = ''
  let used = 0
  for (const ch of clean) {
    const bytes = importUtf8Bytes(ch)
    if (used + bytes > budget) break
    out += ch
    used += bytes
  }
  return out + ellipsis
}

/** Bounded display form of a candidate name (never the raw string). */
export function boundImportDisplayName(value: unknown): string {
  return typeof value === 'string' ? sanitizeImportDisplay(value, IMPORT_LIMITS.displayNameBytes) : ''
}

/** Bounded display form of a candidate project path. */
export function boundImportDisplayProject(value: unknown): string {
  return typeof value === 'string' ? sanitizeImportDisplay(value, IMPORT_LIMITS.displayProjectBytes) : ''
}

/** Bounded fixed detail form (field names / safe identifiers / holder display). */
export function boundImportDetail(value: string): string {
  return sanitizeImportDisplay(value, IMPORT_LIMITS.detailBytes)
}

/** Name validation; returns the fixed blocked reason or undefined. */
export function validateImportName(name: unknown): ImportBlockView | undefined {
  if (typeof name !== 'string' || !SERVER_NAME_PATTERN.test(name)) return { kind: 'name-invalid' }
  if (RESERVED_OVERRIDE_KEYS.has(name)) return { kind: 'reserved' }
  return undefined
}

/**
 * Project validation for Claude project-local entries. The value is used
 * verbatim as cwd (never trimmed); invalid characters/empty are entry errors
 * and an overlong value is a limit error.
 */
export function validateImportProjectEntry(project: unknown): ImportBlockView | undefined {
  if (typeof project !== 'string' || project.trim() === '' || hasImportForbiddenText(project)) {
    return { kind: 'entry', detail: 'project' }
  }
  return undefined
}

/** Project-size limit (shared by the combined predicate and host priority order). */
export function validateImportProjectLimit(project: string): ImportBlockView | undefined {
  if (importUtf8Bytes(project) > IMPORT_LIMITS.projectBytes) return { kind: 'limit', detail: 'project' }
  return undefined
}

export function validateImportProject(project: unknown): ImportBlockView | undefined {
  const entry = validateImportProjectEntry(project)
  if (entry !== undefined) return entry
  return validateImportProjectLimit(project as string)
}

/** Entry-level URL shape check (empty / unparsable / non-http(s)); credential checks are separate. */
export function importUrlShapeBlock(url: string): ImportBlockView | undefined {
  const trimmed = url.trim()
  if (trimmed === '') return { kind: 'entry', detail: 'url' }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { kind: 'entry', detail: 'url' }
  } catch {
    return { kind: 'entry', detail: 'url' }
  }
  return undefined
}

/** Template rejection across the security-sensitive string fields. */
export function importTemplateBlock(values: readonly (string | undefined)[]): ImportBlockView | undefined {
  for (const value of values) {
    if (typeof value === 'string' && containsImportTemplate(value)) return { kind: 'template' }
  }
  return undefined
}

/**
 * Credential rejection across the security-sensitive string fields plus URL
 * userinfo/query/hash. Call after template checks per the frozen blocked table.
 */
export function importCredentialBlock(values: readonly (string | undefined)[], url?: string): ImportBlockView | undefined {
  for (const value of values) {
    if (typeof value !== 'string') continue
    if (hasImportForbiddenText(value) || hasImportInlineCredential(value)) return { kind: 'credential' }
  }
  if (url !== undefined) {
    try {
      const trimmed = url.trim()
      const parsed = new URL(trimmed)
      if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
        return { kind: 'credential' }
      }
      // Empty query/hash delimiters are still URL credential syntax, and the
      // parser normalizes/reinterprets some empty-userinfo forms (http:@host,
      // https:\\@host, https:////@host). Check the raw authority, not the whole
      // string, so a legitimate '@' in the path stays allowed.
      if (trimmed.includes('?') || trimmed.includes('#')) return { kind: 'credential' }
      const normalized = trimmed.replace(/\\/g, '/')
      const scheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.exec(normalized)
      if (scheme !== null) {
        const rest = normalized.slice(scheme[0].length).replace(/^\/+/, '')
        const authority = rest.split(/[\/?#]/, 1)[0] ?? ''
        if (authority.includes('@')) return { kind: 'credential' }
      }
    } catch {
      return { kind: 'credential' }
    }
  }
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fail(kind: ImportBlockKind, detail?: string): { ok: false; blocked: ImportBlockView } {
  return detail === undefined ? { ok: false, blocked: { kind } } : { ok: false, blocked: { kind, detail } }
}

function checkDefinitionLimits(definition: ImportDefinitionView): ImportBlockView | undefined {
  if (definition.transport === 'stdio') {
    if (importUtf8Bytes(definition.command) > IMPORT_LIMITS.commandBytes) return { kind: 'limit', detail: 'command' }
    if (definition.cwd !== undefined && importUtf8Bytes(definition.cwd) > IMPORT_LIMITS.commandBytes) {
      return { kind: 'limit', detail: 'cwd' }
    }
    if (definition.args !== undefined) {
      for (const arg of definition.args) {
        if (importUtf8Bytes(arg) > IMPORT_LIMITS.argBytes) return { kind: 'limit', detail: 'arg' }
      }
      if (definition.args.length > IMPORT_LIMITS.argsCount) return { kind: 'limit', detail: 'args' }
    }
  } else if (importUtf8Bytes(definition.url) > IMPORT_LIMITS.commandBytes) {
    return { kind: 'limit', detail: 'url' }
  }
  if (importUtf8Bytes(JSON.stringify(definition)) > IMPORT_LIMITS.definitionBytes) {
    return { kind: 'limit', detail: 'definition' }
  }
  return undefined
}

/**
 * Validate and canonically normalize one import definition (the same shared
 * predicate the host scanner and client controller/runtime use).
 */
export function validateImportDefinition(
  raw: unknown,
): { ok: true; definition: ImportDefinitionView } | { ok: false; blocked: ImportBlockView } {
  if (!isRecord(raw)) return fail('entry')
  const transport = raw.transport
  if (transport !== 'stdio' && transport !== 'streamable-http') return fail('transport', 'type')
  if (transport === 'stdio') {
    if (typeof raw.command !== 'string') return fail('entry', 'command')
    const command = raw.command.trim()
    if (command === '') return fail('entry', 'command')
    let rawArgs: string[] | undefined
    let args: string[] | undefined
    if (raw.args !== undefined) {
      if (!Array.isArray(raw.args) || !raw.args.every((arg): arg is string => typeof arg === 'string')) {
        return fail('entry', 'args')
      }
      for (const arg of raw.args) {
        if (arg === '' || arg !== arg.trim()) return fail('entry', 'args')
      }
      if (raw.args.length > 0) {
        rawArgs = raw.args
        args = [...raw.args]
      }
    }
    let rawCwd: string | undefined
    let cwd: string | undefined
    if (raw.cwd !== undefined) {
      if (typeof raw.cwd !== 'string') return fail('entry', 'cwd')
      // cwd is already the final write value: the host scanner trims a Codex
      // entry.cwd before building the definition, while a Claude project-local
      // cwd is the raw project path (never trimmed). Shared validation must not
      // rewrite it or preview and written definitions would diverge.
      rawCwd = raw.cwd
      if (raw.cwd.trim() !== '') cwd = raw.cwd
    }
    // Security predicates run on the RAW values before trim/canonicalization so
    // control characters (for example a trailing newline) can never be erased
    // by whitespace normalization and accepted.
    const checkValues: readonly (string | undefined)[] = [raw.command, ...(rawArgs ?? []), rawCwd]
    const template = importTemplateBlock(checkValues)
    if (template !== undefined) return { ok: false, blocked: template }
    const credential = importCredentialBlock(checkValues)
    if (credential !== undefined) return { ok: false, blocked: credential }
    const definition: ImportDefinitionView = {
      transport: 'stdio',
      command,
      ...(args === undefined ? {} : { args }),
      ...(cwd === undefined ? {} : { cwd }),
    }
    const limit = checkDefinitionLimits(definition)
    if (limit !== undefined) return { ok: false, blocked: limit }
    return { ok: true, definition }
  }
  if (typeof raw.url !== 'string') return fail('entry', 'url')
  const url = raw.url.trim()
  const shape = importUrlShapeBlock(url)
  if (shape !== undefined) return { ok: false, blocked: shape }
  const template = importTemplateBlock([raw.url])
  if (template !== undefined) return { ok: false, blocked: template }
  const credential = importCredentialBlock([raw.url], url)
  if (credential !== undefined) return { ok: false, blocked: credential }
  const definition: ImportDefinitionView = { transport: 'streamable-http', url }
  const limit = checkDefinitionLimits(definition)
  if (limit !== undefined) return { ok: false, blocked: limit }
  return { ok: true, definition }
}

function sameDefinition(raw: Record<string, unknown>, normalized: ImportDefinitionView): boolean {
  const allowed = normalized.transport === 'stdio' ? ['transport', 'command', 'args', 'cwd'] : ['transport', 'url']
  if (Object.keys(raw).some(key => !allowed.includes(key))) return false
  if (normalized.transport === 'stdio') {
    if (raw.transport !== 'stdio' || raw.command !== normalized.command) return false
    const args = raw.args
    if (normalized.args === undefined) {
      if (args !== undefined) return false
    } else {
      if (!Array.isArray(args) || args.length !== normalized.args.length) return false
      if (args.some((arg, index) => arg !== normalized.args?.[index])) return false
    }
    return raw.cwd === normalized.cwd
  }
  return raw.transport === 'streamable-http' && raw.url === normalized.url
}

/** Strict runtime DTO check for one definition in a scan response. */
export function isExactImportDefinition(raw: unknown): boolean {
  if (!isRecord(raw)) return false
  const result = validateImportDefinition(raw)
  if (!result.ok) return false
  return sameDefinition(raw, result.definition)
}

/**
 * Validate one controller input (id + name + definition + item byte cap) and
 * return the canonical whitelisted fields. Extra fields are ignored here (the
 * controller deliberately discards env/headers/oauth/unknown fields).
 */
export function validateImportServerInput(
  raw: unknown,
): { ok: true; value: ImportServerInput } | { ok: false } {
  if (!isRecord(raw)) return { ok: false }
  if (typeof raw.id !== 'string' || !IMPORT_ID_PATTERN.test(raw.id)) return { ok: false }
  const nameBlock = validateImportName(raw.name)
  if (nameBlock !== undefined) return { ok: false }
  const definitionResult = validateImportDefinition(raw.definition)
  if (!definitionResult.ok) return { ok: false }
  const value: ImportServerInput = {
    id: raw.id,
    name: raw.name as string,
    definition: definitionResult.definition,
  }
  if (importUtf8Bytes(JSON.stringify(value)) > IMPORT_LIMITS.itemBytes) return { ok: false }
  return { ok: true, value }
}

/**
 * Validate workspace ids for the write path: array, non-empty bounded strings,
 * count cap, safe first-occurrence deduplication (dangerous literal names are
 * allowed as Map own keys).
 */
export function validateWorkspaceIds(
  raw: unknown,
): { ok: true; ids: readonly string[] } | { ok: false } {
  if (!Array.isArray(raw) || raw.length > IMPORT_LIMITS.workspaceIdsCount) return { ok: false }
  const seen = new Map<string, true>()
  for (const value of raw) {
    if (typeof value !== 'string' || value === '' || importUtf8Bytes(value) > IMPORT_LIMITS.workspaceIdBytes) {
      return { ok: false }
    }
    seen.set(value, true)
  }
  return { ok: true, ids: [...seen.keys()] }
}

function isBoundedDisplay(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && !hasImportForbiddenText(value) && importUtf8Bytes(value) <= maxBytes
}

function isImportBlockView(raw: unknown): raw is ImportBlockView {
  if (!isRecord(raw)) return false
  if (Object.keys(raw).some(key => key !== 'kind' && key !== 'detail')) return false
  if (typeof raw.kind !== 'string' || !Object.hasOwn(IMPORT_BLOCK_KINDS, raw.kind)) return false
  if (raw.detail !== undefined && typeof raw.detail !== 'string') return false
  const kind = raw.kind as ImportBlockKind
  const detail = raw.detail
  if (detail === undefined) return true
  if (!isBoundedDisplay(detail, IMPORT_LIMITS.detailBytes)) return false
  switch (kind) {
    case 'entry':
      return ['command', 'url', 'args', 'cwd', 'type', 'environment_id', 'enabled', 'project'].includes(detail)
    case 'transport':
      return detail === 'type'
    case 'environment':
      return isSafeImportEnvironmentDetail(detail)
    case 'limit':
      return ['command', 'url', 'args', 'arg', 'cwd', 'project', 'definition', 'item'].includes(detail)
    case 'name-taken':
      return importUtf8Bytes(detail) <= IMPORT_LIMITS.detailBytes
    default:
      return false
  }
}

function isImportItemView(raw: unknown): raw is ImportItemView {
  if (!isRecord(raw)) return false
  const allowed = new Set(['id', 'digest', 'name', 'project', 'disabled', 'blocked', 'definition'])
  if (Object.keys(raw).some(key => !allowed.has(key))) return false
  if (typeof raw.id !== 'string' || !IMPORT_ID_PATTERN.test(raw.id)) return false
  if (typeof raw.digest !== 'string' || !IMPORT_DIGEST_PATTERN.test(raw.digest)) return false
  if (!isBoundedDisplay(raw.name, IMPORT_LIMITS.displayNameBytes)) return false
  if (raw.project !== undefined && !isBoundedDisplay(raw.project, IMPORT_LIMITS.displayProjectBytes)) return false
  if (typeof raw.disabled !== 'boolean') return false
  if (raw.blocked !== undefined && !isImportBlockView(raw.blocked)) return false
  if (raw.blocked !== undefined) {
    if (raw.definition !== undefined) return false
  } else {
    if (validateImportName(raw.name) !== undefined) return false
    if (raw.project !== undefined && validateImportProject(raw.project) !== undefined) return false
    if (!isExactImportDefinition(raw.definition)) return false
  }
  return importUtf8Bytes(JSON.stringify(raw)) <= IMPORT_LIMITS.itemBytes
}

function validImportSource(raw: unknown, expectedKind: ImportSourceKind, ids: Set<string>): boolean {
  if (!isRecord(raw) || raw.kind !== expectedKind || !isBoundedDisplay(raw.path, IMPORT_LIMITS.pathBytes)) return false
  if (raw.state === 'missing') {
    return Object.keys(raw).every(key => key === 'kind' || key === 'path' || key === 'state')
  }
  if (raw.state === 'unreadable') {
    return Object.keys(raw).every(key => key === 'kind' || key === 'path' || key === 'state' || key === 'reason')
      && (raw.reason === 'access' || raw.reason === 'syntax' || raw.reason === 'limit')
  }
  if (raw.state !== 'read' || !Array.isArray(raw.servers) || raw.servers.length > IMPORT_LIMITS.itemsPerSource) {
    return false
  }
  if (!Object.keys(raw).every(key => key === 'kind' || key === 'path' || key === 'state' || key === 'servers')) {
    return false
  }
  for (const item of raw.servers) {
    // A pick identifies exactly one definition across all sources.
    if (!isImportItemView(item) || ids.has(item.id)) return false
    ids.add(item.id)
  }
  return true
}

/** Strict runtime DTO validation for a scan response. */
export function isImportScanView(raw: unknown): raw is ImportScanView {
  if (!isRecord(raw) || raw.v !== 1) return false
  if (Object.keys(raw).some(key => key !== 'v' && key !== 'workspaceIds' && key !== 'sources')) return false
  if (!validateWorkspaceIds(raw.workspaceIds).ok) return false
  // Accept the original two-source response during a staggered client update.
  if (!Array.isArray(raw.sources) || (raw.sources.length !== 2 && raw.sources.length !== IMPORT_SOURCE_KINDS.length)) return false
  const ids = new Set<string>()
  for (const [index, source] of raw.sources.entries()) {
    if (!validImportSource(source, IMPORT_SOURCE_KINDS[index]!, ids)) return false
  }
  if (ids.size > IMPORT_LIMITS.totalItems) return false
  return importUtf8Bytes(JSON.stringify(raw)) <= IMPORT_LIMITS.responseBytes
}

export type { ImportBlockKind, ImportBlockView, ImportDefinitionView, ImportItemView, ImportScanView, ImportSourceView }
