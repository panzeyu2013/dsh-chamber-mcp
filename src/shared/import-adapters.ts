import type { ImportBlockView, ImportSourceKind } from './wire.js'

type Table = Record<string, unknown>
export type JsonSource = Exclude<ImportSourceKind, 'codex' | 'claude-code'>
type Adapted = { disabled: boolean; entry: Table; blocked?: ImportBlockView }

/** Map only connection and switch fields. Never spread a source row into a definition. */
export function adaptJsonServer(kind: JsonSource, row: Table): Adapted {
  const disabled = row.enabled === false || row.disabled === true || (kind === 'zcode' && row.enable === false)
  const reject = (kind: ImportBlockView['kind']): Adapted => ({ disabled, entry: {}, blocked: { kind } })
  for (const flag of [row.enabled, row.disabled, kind === 'zcode' ? row.enable : undefined]) {
    if (flag !== undefined && typeof flag !== 'boolean') return reject('entry')
  }
  if ((row.executor !== undefined && row.executor !== 'local') ||
      (row.environment_id !== undefined && row.environment_id !== 'local')) return reject('environment')

  let { command, args, url, type } = row
  if (kind === 'opencode') {
    const dynamic = (value: unknown) => typeof value === 'string' && /\{(?:env|file):/.test(value)
    if (dynamic(url) || dynamic(row.cwd) || (Array.isArray(command) && command.some(dynamic))) return reject('template')
    if (type === 'local') {
      if (!Array.isArray(command) || !command.length || args !== undefined) return reject('entry')
      args = command.slice(1)
      command = command[0]
      type = 'stdio'
    } else if (type === 'remote') {
      type = 'http'
    } else return reject('transport')
  }
  if (kind === 'antigravity' && row.serverUrl !== undefined) {
    if (url !== undefined && url !== row.serverUrl) return reject('entry')
    url = row.serverUrl
  }
  if (kind === 'zcode' && (type === 'remote' || type === 'streamableHttp')) type = 'http'
  if (row.transport !== undefined) {
    if (kind === 'kimi-code' && row.transport !== 'stdio' && row.transport !== 'http') return reject('transport')
    if (type !== undefined && type !== row.transport) return reject('transport')
    type = row.transport
  }
  if (type === undefined) type = command !== undefined ? 'stdio' : 'http'
  if (type !== 'stdio' && type !== 'http' && type !== 'streamable-http') return reject('transport')
  if ((type === 'stdio') !== (command !== undefined) || (command !== undefined && url !== undefined)) return reject('entry')
  return { disabled, entry: { type, command, args, url, cwd: row.cwd } }
}
