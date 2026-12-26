/** Browser-local adapters. Never walk unrelated tables in a full client config. */
import { adaptJsonServer, type JsonSource } from '../shared/import-adapters.js'
import { parse as parseToml } from 'smol-toml'
import type { ImportCandidate, ImportCandidatesOutcome, ImportWarning } from './import.js'

type Table = Record<string, unknown>
type Source = 'codex' | 'claude' | JsonSource

function table(value: unknown): value is Table {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Only field names from this list can reach the warning UI. Authentication
// and tool policies must be reviewed separately in the destination.
const OMITTED = [
  'env', 'env_vars', 'headers', 'http_headers', 'env_http_headers', 'bearer_token_env_var',
  'oauth', 'scopes', 'enabled_tools', 'disabled_tools', 'tools', 'default_tools_approval_mode',
] as const

function literal(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !/[\r\n\0]|\$\{/.test(value)
}

// Arguments are persisted verbatim. Reject common inline credentials instead
// of trying to rewrite the command or displaying their values in a warning.
function commandPart(value: unknown): value is string {
  return literal(value)
    && !/(?:^|\s)--?(?:api[-_]?key|(?:(?:access|auth)[-_]?)?token|password|(?:client[-_]?)?secret)(?:[=\s]|$)/i.test(value)
    && !/(?:^|\s)(?:authorization:|bearer)\s/i.test(value)
    && !/(?:^|\s)[\w-]*(?:token|password|secret|api[-_]?key)=/i.test(value)
}

function remoteUrl(value: unknown): value is string {
  if (!literal(value) || !/^https?:\/\//i.test(value)) return false
  try {
    const url = new URL(value)
    return !url.username && !url.password && !url.search && !url.hash
  } catch {
    return false
  }
}

function candidateOf(
  name: string,
  raw: unknown,
  source: Source,
  project?: string,
  disabled = false,
): ImportCandidate | undefined {
  if (!table(raw) || !literal(name)) return
  let row = raw
  if (row.enabled !== undefined && typeof row.enabled !== 'boolean') return
  if (row.disabled !== undefined && typeof row.disabled !== 'boolean') return
  if (source === 'codex' && row.environment_id !== undefined && row.environment_id !== 'local') return
  const warnings: ImportWarning[] = OMITTED.filter((field) => Object.hasOwn(row, field))
    .map((field) => ({ code: 'dropped-field', field }))
  if (source === 'opencode' && Object.hasOwn(row, 'environment')) {
    warnings.push({ code: 'dropped-field', field: 'environment' })
  }
  const base = { name, enabled: !disabled && row.enabled !== false && row.disabled !== true, env: [], headers: [], warnings }
  if (source !== 'codex' && source !== 'claude') {
    // A standalone mcpServers map has no source label. Recognize the
    // distinctive fields before applying the generic command/URL rules.
    const kind = source !== 'cursor' ? source : row.serverUrl !== undefined ? 'antigravity'
      : row.transport !== undefined || row.executor !== undefined ? 'kimi-code' : 'cursor'
    const adapted = adaptJsonServer(kind, row)
    if (adapted.blocked) return
    base.enabled = base.enabled && !adapted.disabled
    row = adapted.entry
  }
  if (row.command !== undefined) {
    if (row.type !== undefined && row.type !== 'stdio') return
    if (!commandPart(row.command) || row.url !== undefined) return
    // Codex desktop's built-in application tools are not standalone servers.
    if (source === 'codex' && (name === 'node_repl' || name === 'computer-use') && row.command.includes('.app/')) return
    const args = row.args === undefined ? [] : row.args
    if (!Array.isArray(args) || !args.every(commandPart)) return
    if (row.cwd !== undefined && row.cwd !== '' && !literal(row.cwd)) return
    const cwd = project ?? row.cwd
    // The command is one executable path, even when it contains spaces.
    return { name, project, server: {
      ...base, transport: 'stdio', command: row.command, args, ...(cwd ? { cwd } : {}),
    } }
  }
  if (row.type !== undefined && row.type !== 'http' && row.type !== 'streamable-http') return
  if (!remoteUrl(row.url) || (source === 'claude' && row.type === undefined)) return
  return { name, project, server: { ...base, transport: 'streamable-http', url: row.url } }
}

function readTables(source: Source, servers: unknown, projects?: Table, userDisabled?: unknown): ImportCandidatesOutcome {
  const candidates: ImportCandidate[] = []
  let skipped = 0
  function add(entries: unknown, project?: string, disabled?: unknown): void {
    if (!table(entries)) return
    const off = new Set(Array.isArray(disabled) ? disabled : [])
    for (const [name, row] of Object.entries(entries)) {
      const candidate = candidateOf(name, row, source, project, off.has(name))
      if (candidate) candidates.push(candidate)
      else skipped++
    }
  }
  add(servers, undefined, userDisabled)
  // A project-local name can also occur in another project or at user level.
  // Keep those choices separate and never infer a workspace enable from a path.
  for (const [project, settings] of Object.entries(projects ?? {})) {
    if (literal(project) && table(settings)) add(settings.mcpServers, project, settings.disabledMcpServers)
  }
  return candidates.length > 0
    ? { ok: true, candidates, skipped }
    : { ok: false, reason: 'unsupported' }
}

/** Once a TOML table is recognized, never salvage partial JSON from a broken config. */
export function readCodex(text: string): ImportCandidatesOutcome | undefined {
  const mcpTable = /^[ \t]*(?:\[[ \t]*)?(?:mcp_servers|"mcp_servers"|'mcp_servers')[ \t]*[.=\]]/m
  const clientConfig = /^[ \t]*(?:\[(?:model_providers|projects|features)[.\]]|model(?:_provider)?[ \t]*=)/m
  if (!mcpTable.test(text) && !clientConfig.test(text)) return
  const config = parseToml(text, { maxDepth: 64 })
  return readTables('codex', config.mcp_servers)
}

/** Standalone mcpServers JSON retains the existing write-only clipboard flow. */
export function readClaudeProjects(value: unknown): ImportCandidatesOutcome | undefined {
  if (!table(value) || !table(value.projects)) return
  if (!Object.hasOwn(value, 'mcpServers') && (Object.hasOwn(value, 'servers') || Object.hasOwn(value, 'mcp'))) return
  return readTables('claude', value.mcpServers, value.projects, value.disabledMcpServers)
}

/** Files use explicit MCP maps only. */
export function readJsonConfig(value: unknown): ImportCandidatesOutcome {
  const claude = readClaudeProjects(value)
  if (claude) return claude
  if (!table(value)) return { ok: false, reason: 'unsupported' }
  if (value.mcpServers !== undefined) return readTables('cursor', value.mcpServers, undefined, value.disabledMcpServers)
  if (value.servers !== undefined) return readTables('vscode', value.servers)
  if (table(value.mcp) && table(value.mcp.servers) && !Object.hasOwn(value.mcp.servers, 'type')) {
    return readTables('zcode', value.mcp.servers)
  }
  return readTables('opencode', value.mcp)
}
