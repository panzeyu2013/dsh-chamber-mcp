import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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

/** Run the real guard with a fake `gh` at the front of PATH. */
const runWithFakeGh = (script: string): { ok: boolean; stdout: string; stderr: string; status: number | null } => {
  const scratch = mkdtempSync(join(tmpdir(), 'release-guard-fake-'))
  try {
    const bin = join(scratch, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'gh'), script, { mode: 0o755 })
    try {
      const stdout = execFileSync(process.execPath, [guardScript, '9.9.9'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PATH: bin + ':' + (process.env.PATH ?? ''), GH_TOKEN: 'test' },
      })
      return { ok: true, stdout, stderr: '', status: 0 }
    } catch (error) {
      const failure = error as { status?: number; stdout?: string; stderr?: string }
      return {
        ok: false,
        stdout: String(failure.stdout ?? ''),
        stderr: String(failure.stderr ?? ''),
        status: failure.status ?? null,
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

describe('release-guard probe fail-closed (process level)', () => {
  // Success path: a 200 body WITHOUT a status line must not be read as 404,
  // even when the body text quotes "(HTTP 404)".
  it.skipIf(process.platform === 'win32')('fails closed when a 2xx stdout body mentions (HTTP 404)', () => {
    const result = runWithFakeGh('#!/bin/sh\nprintf \'%s\\n\' \'{"draft":false,"body":"upstream said (HTTP 404)"}\'\nexit 0\n')
    expect(result.ok).toBe(false)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('could not prove')
  })

  it.skipIf(process.platform === 'win32')('still proceeds on a real 200+draft status line', () => {
    const result = runWithFakeGh('#!/bin/sh\nprintf \'HTTP/2.0 200 OK\\n{"draft":true}\\n\'\nexit 0\n')
    expect(result.ok).toBe(true)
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
      const bin = join(scratch, 'bin')
      mkdirSync(bin)
      const gh = join(bin, 'gh')
      writeFileSync(gh, '#!/bin/sh\necho "gh: Not Found (HTTP 404)" >&2\nexit 1\n', { mode: 0o755 })
      const stdout = execFileSync(process.execPath, [link, '9.9.9'], {
        encoding: 'utf8',
        env: { ...process.env, PATH: bin + ':' + (process.env.PATH ?? ''), GH_TOKEN: 'test' },
      })
      expect(stdout).toContain('no release for v9.9.9; proceeding')
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})
