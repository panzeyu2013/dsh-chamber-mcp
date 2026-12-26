import { describe, expect, it } from 'vitest'
import {
  IMPORT_LIMITS,
  boundImportDisplayName,
  boundImportDisplayProject,
  containsImportTemplate,
  hasImportForbiddenText,
  importUtf8Bytes,
  isExactImportDefinition,
  isImportScanView,
  sanitizeImportDisplay,
  validateImportDefinition,
  validateImportName,
  validateImportProject,
  validateImportServerInput,
  validateWorkspaceIds,
} from '../../src/shared/import-rules.js'
import { IMPORT_SOURCE_KINDS, type ImportScanView } from '../../src/shared/wire.js'

const ID = 'imp_' + 'a'.repeat(32)
const DIGEST = 'b'.repeat(64)

function blocked(result: ReturnType<typeof validateImportDefinition>) {
  if (result.ok) throw new Error('expected blocked')
  return result.blocked
}

function validScan(): ImportScanView {
  return {
    v: 1,
    workspaceIds: ['w1'],
    sources: [
      {
        kind: 'codex',
        path: '/home/user/.codex/config.toml',
        state: 'read',
        servers: [
          {
            id: ID,
            digest: DIGEST,
            name: 'demo',
            disabled: false,
            definition: {
              transport: 'stdio',
              command: 'node',
              args: ['server.js'],
              cwd: '/tmp',
            },
          },
        ],
      },
      { kind: 'claude-code', path: '/home/user/.claude.json', state: 'missing' },
    ],
  }
}

describe('shared import rules', () => {
  it('distinguishes incomplete expressions from complete templates', () => {
    expect(containsImportTemplate('}${')).toBe(false)
    expect(containsImportTemplate('${'.repeat(10_000))).toBe(false)
    expect(containsImportTemplate('${}')).toBe(true)
  })

  it('rejects repeated item IDs even when they arrive in different source panels', () => {
    const view = validScan()
    const source = view.sources[0]!
    expect(isImportScanView({ ...view, sources: [source, { ...source, kind: 'claude-code' }] })).toBe(false)
  })

  it('blocks authentication in bridge arguments while allowing scoped public paths', () => {
    const check = (arg: string) => validateImportDefinition({ transport: 'stdio', command: 'npx', args: [arg] })
    for (const arg of ['--service-api-key', '--github-token', 'Authorization:Basic x', 'X-Api-Key:x',
      '--url=https://me:pass@host/mcp', 'https://host/mcp?key=x', 'https://host/mcp#token']) {
      expect(blocked(check(arg))).toEqual({ kind: 'credential' })
    }
    expect(check('https://host/@scope/mcp').ok).toBe(true)
  })

  it('normalizes definition fields and optional cwd/args', () => {
    expect(validateImportDefinition({
      transport: 'stdio', command: '  node  ', args: ['a.js'], cwd: '   ',
    })).toEqual({
      ok: true,
      definition: { transport: 'stdio', command: 'node', args: ['a.js'] },
    })
    expect(validateImportDefinition({
      transport: 'streamable-http', url: '  https://example.com/mcp  ',
    })).toEqual({
      ok: true,
      definition: { transport: 'streamable-http', url: 'https://example.com/mcp' },
    })
  })

  it('implements entry/transport/template/credential/limit mapping', () => {
    expect(validateImportDefinition({ transport: 'bad' }).ok).toBe(false)
    expect(blocked(validateImportDefinition({ transport: 'stdio', command: '' }))).toEqual({ kind: 'entry', detail: 'command' })
    expect(blocked(validateImportDefinition({ transport: 'stdio', command: 'node', args: [' a'] }))).toEqual({ kind: 'entry', detail: 'args' })
    expect(blocked(validateImportDefinition({ transport: 'streamable-http', url: 'ftp://example.com' }))).toEqual({ kind: 'entry', detail: 'url' })
    expect(blocked(validateImportDefinition({ transport: 'stdio', command: 'node', args: ['${credential:X}'] }))).toEqual({ kind: 'template' })
    expect(blocked(validateImportDefinition({ transport: 'streamable-http', url: 'https://example.com?token=1' }))).toEqual({ kind: 'credential' })
    expect(blocked(validateImportDefinition({ transport: 'stdio', command: 'node --token=secret' }))).toEqual({ kind: 'credential' })
    expect(blocked(validateImportDefinition({ transport: 'stdio', command: 'node\n' }))).toEqual({ kind: 'credential' })
    expect(blocked(validateImportDefinition({ transport: 'stdio', command: 'node', args: Array.from({ length: 129 }, () => 'x') }))).toEqual({ kind: 'limit', detail: 'args' })
    expect(blocked(validateImportDefinition({ transport: 'stdio', command: 'node', args: ['x'.repeat(4097), ...Array.from({ length: 128 }, () => 'x')] }))).toEqual({ kind: 'limit', detail: 'arg' })
    expect(blocked(validateImportDefinition({ transport: 'streamable-http', url: 'https://example.com/mcp?' }))).toEqual({ kind: 'credential' })
    expect(blocked(validateImportDefinition({ transport: 'streamable-http', url: 'https://example.com/mcp#' }))).toEqual({ kind: 'credential' })
    expect(blocked(validateImportDefinition({ transport: 'streamable-http', url: 'https://@example.com/mcp' }))).toEqual({ kind: 'credential' })
    expect(blocked(validateImportDefinition({ transport: 'streamable-http', url: 'http:@example.com/mcp' }))).toEqual({ kind: 'credential' })
    expect(blocked(validateImportDefinition({ transport: 'streamable-http', url: 'https:////@example.com/mcp' }))).toEqual({ kind: 'credential' })
    expect(blocked(validateImportDefinition({ transport: 'streamable-http', url: 'https:' + String.fromCharCode(92) + '@example.com/mcp' }))).toEqual({ kind: 'credential' })
    expect(validateImportDefinition({ transport: 'streamable-http', url: 'https://example.com/@scope/mcp' })).toEqual({
      ok: true,
      definition: { transport: 'streamable-http', url: 'https://example.com/@scope/mcp' },
    })
    expect(validateImportDefinition({ transport: 'streamable-http', url: 'https://example.com/user@example.com/mcp' })).toEqual({
      ok: true,
      definition: { transport: 'streamable-http', url: 'https://example.com/user@example.com/mcp' },
    })
  })

  it('checks exact runtime definition shape', () => {
    expect(isExactImportDefinition({ transport: 'stdio', command: 'node' })).toBe(true)
    expect(isExactImportDefinition({ transport: 'stdio', command: ' node ' })).toBe(false)
    expect(isExactImportDefinition({ transport: 'stdio', command: 'node', args: [] })).toBe(false)
    expect(isExactImportDefinition({ transport: 'stdio', command: 'node', env: {} })).toBe(false)
  })

  it('validates names, reserved keys and projects', () => {
    expect(validateImportName('ok_name-1')).toBeUndefined()
    expect(validateImportName('bad name')).toEqual({ kind: 'name-invalid' })
    expect(validateImportName('__proto__')).toEqual({ kind: 'reserved' })
    expect(validateImportProject('  /tmp/p  ')).toBeUndefined()
    expect(validateImportProject('   ')).toEqual({ kind: 'entry', detail: 'project' })
    expect(validateImportProject('/tmp/' + 'x'.repeat(IMPORT_LIMITS.projectBytes))).toEqual({ kind: 'limit', detail: 'project' })
  })

  it('sanitizes display strings and truncates on code-point boundaries', () => {
    expect(sanitizeImportDisplay('a\nb\u202ec', 128)).toBe('abc')
    expect(hasImportForbiddenText('a\u0000b')).toBe(true)
    const emoji = '😀'
    const limited = sanitizeImportDisplay(emoji.repeat(100), 20)
    expect(importUtf8Bytes(limited)).toBeLessThanOrEqual(20)
    expect(limited.endsWith('\u2026')).toBe(true)
    expect(boundImportDisplayName('x'.repeat(300)).length).toBeLessThanOrEqual(128)
    expect(importUtf8Bytes(boundImportDisplayProject('项'.repeat(300)))).toBeLessThanOrEqual(512)
  })

  it('validates workspace ids with safe deduplication', () => {
    expect(validateWorkspaceIds(['a', 'b', 'a', '__proto__'])).toEqual({ ok: true, ids: ['a', 'b', '__proto__'] })
    expect(validateWorkspaceIds('a')).toEqual({ ok: false })
    expect(validateWorkspaceIds([''])).toEqual({ ok: false })
    expect(validateWorkspaceIds(['x'.repeat(300)])).toEqual({ ok: false })
  })

  it('validates controller inputs and scan DTOs', () => {
    expect(validateImportServerInput({
      id: ID, name: 'demo', definition: { transport: 'stdio', command: 'node' },
    }).ok).toBe(true)
    expect(validateImportServerInput({
      id: 'bad', name: 'demo', definition: { transport: 'stdio', command: 'node' },
    }).ok).toBe(false)
    expect(validateImportServerInput({
      id: ID, name: 'demo', definition: { transport: 'stdio', command: 'node', env: { A: '1' } },
    }).ok).toBe(true)
    expect(isImportScanView(validScan())).toBe(true)
    const bad = validScan() as unknown as { sources: { servers: unknown[] }[] }
    bad.sources[0]!.servers[0] = { id: ID, digest: DIGEST, name: 'demo', disabled: false }
    expect(isImportScanView(bad)).toBe(false)
    expect(isImportScanView({ ...validScan(), workspaceIds: ['x'.repeat(300)] })).toBe(false)
    const prototypeBlock = validScan() as unknown as { sources: { servers: Record<string, unknown>[] }[] }
    prototypeBlock.sources[0]!.servers[0] = { ...prototypeBlock.sources[0]!.servers[0], blocked: { kind: 'toString' }, definition: undefined }
    expect(isImportScanView(prototypeBlock)).toBe(false)
    const badDetail = validScan() as unknown as { sources: { servers: Record<string, unknown>[] }[] }
    badDetail.sources[0]!.servers[0] = { ...badDetail.sources[0]!.servers[0], blocked: { kind: 'template', detail: 'url' }, definition: undefined }
    expect(isImportScanView(badDetail)).toBe(false)
  })
})

it('accepts only the ordered expanded sources and refuses definitions on held items', () => {
  const view = validScan()
  const sources = IMPORT_SOURCE_KINDS.map(kind => ({ kind, path: '', state: 'missing' as const }))
  const held = { id: ID, digest: DIGEST, name: 'test', disabled: false, blocked: { kind: 'already-imported' } }
  const scan = (item: unknown) => ({ ...view, sources: [
    ...sources.slice(0, -1), { kind: 'opencode', path: '', state: 'read', servers: [item] },
  ] })
  expect(isImportScanView(scan(held))).toBe(true)
  expect(isImportScanView(scan({ ...held, definition: { transport: 'stdio', command: 'node' } }))).toBe(false)
  expect(isImportScanView({ ...view, sources: sources.reverse() })).toBe(false)
})
