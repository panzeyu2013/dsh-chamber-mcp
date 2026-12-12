import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  decideExistingRelease,
  isMain,
  parseHttpCode,
  parseProbeStatus,
  parseStatus,
} from '../../scripts/release-guard.mjs'

const guardScript = fileURLToPath(new URL('../../scripts/release-guard.mjs', import.meta.url))
const guardUrl = pathToFileURL(guardScript).href

describe('release-guard decision table', () => {
  it('proceeds only on 404', () => {
    expect(decideExistingRelease(404, undefined)).toBe('proceed')
  })
  it('deletes a stale draft and proceeds', () => {
    expect(decideExistingRelease(200, true)).toBe('delete-draft')
  })
  it('fails closed on a published release', () => {
    expect(decideExistingRelease(200, false)).toBe('fail-published')
  })
  it('fails closed on auth/network/other errors', () => {
    expect(decideExistingRelease(401, undefined)).toBe('fail-error')
    expect(decideExistingRelease(403, undefined)).toBe('fail-error')
    expect(decideExistingRelease(599, undefined)).toBe('fail-error')
  })
})

describe('gh api status parsing (stdout + stderr)', () => {
  it('parses the status line of gh api --include', () => {
    expect(parseStatus('HTTP/2.0 201 Created\n{}')).toBe(201)
    expect(parseStatus('HTTP/2.0 404 Not Found\n')).toBe(404)
    expect(parseStatus('not a status')).toBeUndefined()
  })
  it('parses the (HTTP NNN) prose gh prints on its failure path', () => {
    expect(parseHttpCode('gh: Not Found (HTTP 404)')).toBe(404)
    expect(parseHttpCode('gh: Bad credentials (HTTP 401)')).toBe(401)
    expect(parseHttpCode('HTTP/2.0 404 Not Found\n')).toBeUndefined()
  })
  it('prefers a status line in either stream over the prose fallback', () => {
    expect(parseProbeStatus('HTTP/2.0 404 Not Found\n', '')).toBe(404)
    expect(parseProbeStatus('', 'HTTP/1.1 404 Not Found\n')).toBe(404)
    expect(parseProbeStatus('', 'gh: Not Found (HTTP 404)')).toBe(404)
    expect(parseProbeStatus('HTTP/2.0 500 Internal Server Error\n', 'gh: Not Found (HTTP 404)')).toBe(500)
    expect(parseProbeStatus('', '')).toBeUndefined()
    expect(parseProbeStatus('garbage', 'garbage')).toBeUndefined()
  })
})

// Keep the executable in the checkout. Linux tmpfs may be mounted noexec.
// Never allow a missing fixture to fall through to a real gh on the user's PATH.
const bin = fileURLToPath(new URL('../fixture/bin', import.meta.url))
function runWithFakeGh(scenario: 'body' | 'draft' | 'missing', entry = guardScript) {
  return spawnSync(process.execPath, [entry, '9.9.9'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: bin, MCP_GH_FIXTURE: scenario, GH_TOKEN: 'test' },
  })
}

describe('release-guard probe fail-closed (process level)', () => {
  // Success path: a 200 body WITHOUT a status line must not be read as 404,
  // even when the body text quotes "(HTTP 404)".
  it.skipIf(process.platform === 'win32')('fails closed when a 2xx stdout body mentions (HTTP 404)', () => {
    const result = runWithFakeGh('body')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('could not prove')
  })

  it.skipIf(process.platform === 'win32')('still proceeds on a real 200+draft status line', () => {
    const result = runWithFakeGh('draft')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('deleting it')
  })
})

describe('release-guard entry-point detection (symlink-safe)', () => {
  it('recognises the real script path', () => {
    expect(isMain(guardScript, guardUrl)).toBe(true)
  })
  it('ignores a missing argv[1] and unrelated/nonexistent paths', () => {
    expect(isMain(undefined, guardUrl)).toBe(false)
    expect(isMain('', guardUrl)).toBe(false)
    expect(isMain(fileURLToPath(import.meta.url), guardUrl)).toBe(false)
    expect(isMain(join(tmpdir(), 'release-guard-does-not-exist.mjs'), guardUrl)).toBe(false)
  })
  it('recognises a symlinked invocation (the silent fail-open regression)', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'release-guard-main-'))
    try {
      const link = join(scratch, 'guard.mjs')
      symlinkSync(guardScript, link)
      expect(isMain(link, guardUrl)).toBe(true)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
  // End-to-end proof that the wiring (not just the helper) runs main() through
  // a symlink: a fake gh only writes the (HTTP 404) prose to STDERR, so a
  // silent no-op exits 0 without the 'proceeding' line.
  it.skipIf(process.platform === 'win32')('runs main through a symlink and reads a stderr-only 404', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'release-guard-e2e-'))
    try {
      const link = join(scratch, 'guard.mjs')
      symlinkSync(guardScript, link)
      const { status, stdout } = runWithFakeGh('missing', link)
      expect(status).toBe(0)
      expect(stdout).toContain('no release for v9.9.9; proceeding')
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})
