#!/usr/bin/env node
/**
 * Fail-closed GitHub Release rerun guard (extracted from release.yml so it is
 * unit-testable).
 *
 * Decision table (exit code 0 = proceed, 1 = hard stop):
 *   404 (no release for the tag)          -> proceed
 *   200 + draft:true (aborted run)        -> delete the stale draft, proceed
 *   200 + draft:false (published)         -> hard stop (never overwrite)
 *   any other HTTP status / network error -> hard stop (fail closed)
 *
 * Usage: node scripts/release-guard.mjs <version>
 * Requires GH_TOKEN + gh (the caller runs inside the release workflow).
 */
import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** Pure decision on one probed release (exported for the unit test). */
export function decideExistingRelease(status, draft) {
  if (status === 404) return 'proceed'
  if (status >= 200 && status < 300) return draft === true ? 'delete-draft' : 'fail-published'
  return 'fail-error'
}

/** Parse the first HTTP status line of `gh api --include` output. */
export function parseStatus(output) {
  if (typeof output !== 'string') return undefined
  const match = /^HTTP\/\S+\s+(\d{3})/m.exec(output)
  return match === null ? undefined : Number(match[1])
}

/** Parse the status gh repeats in its prose ("gh: Not Found (HTTP 404)"). */
export function parseHttpCode(output) {
  if (typeof output !== 'string') return undefined
  const match = /\(HTTP (\d{3})\)/.exec(output)
  return match === null ? undefined : Number(match[1])
}

/**
 * Status of a FAILED probe (gh exited non-zero). `gh api --include` prints the
 * status line on stdout, but its failure path reprints the code as prose —
 * usually on stderr. A status line in either stream wins; gh's "(HTTP NNN)"
 * text is the fallback. The SUCCESS path must NOT use this combiner: a release
 * body that merely mentions "(HTTP 404)" would otherwise turn a 200 into a
 * 404/proceed (see probe()). Anything unresolved stays `undefined` and the
 * caller fails closed.
 */
export function parseProbeStatus(stdout, stderr) {
  return parseStatus(stdout) ?? parseStatus(stderr) ?? parseHttpCode(stderr) ?? parseHttpCode(stdout)
}

function probe(tag) {
  try {
    const stdout = execFileSync('gh', ['api', '--include', 'repos/{owner}/{repo}/releases/tags/' + tag], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    // Success path: ONLY the status line counts. gh's prose/body is JSON and a
    // release body may well quote "(HTTP 404)" — treating that as the status
    // would turn a published 200 into a 404/proceed (fail open).
    return { status: parseStatus(stdout) ?? 599, body: stdout }
  } catch (error) {
    const stdout = typeof error?.stdout === 'string' ? error.stdout : ''
    const stderr = typeof error?.stderr === 'string' ? error.stderr : ''
    const status = parseProbeStatus(stdout, stderr) ?? 599
    return { status, body: stdout }
  }
}

function draftOf(body) {
  try {
    const json = JSON.parse(body.slice(body.indexOf('{')))
    return json.draft === true
  } catch {
    return undefined
  }
}

function main() {
  const version = process.argv[2]
  if (!version) {
    console.error('release-guard: usage: node scripts/release-guard.mjs <version>')
    process.exit(1)
  }
  const tag = 'v' + version
  const probed = probe(tag)
  const decision = decideExistingRelease(probed.status, draftOf(probed.body))
  if (decision === 'proceed') {
    console.log('release-guard: no release for ' + tag + '; proceeding')
    return
  }
  if (decision === 'delete-draft') {
    console.log('release-guard: stale draft ' + tag + ' exists; deleting it before re-release')
    execFileSync('gh', ['release', 'delete', tag, '--yes', '--cleanup-tag=false'], { stdio: 'inherit' })
    return
  }
  if (decision === 'fail-published') {
    console.error('::error::release ' + tag + ' is already published; refusing to overwrite')
    process.exit(1)
  }
  console.error('::error::release-guard could not prove ' + tag + ' is unpublished (HTTP ' + String(probed.status) + '); failing closed')
  process.exit(1)
}

/**
 * True when this module is the process entry point. Both sides are resolved
 * through realpath: Node loads the ESM main module via its real path while
 * `process.argv[1]` keeps the invoked (possibly symlinked) path, so the old
 * `import.meta.url === new URL(argv[1]).href` compare silently skipped main()
 * — a fail-OPEN no-op under a symlinked/wrapper invocation. A missing argv[1]
 * (import-only) is never the entry point.
 */
export function isMain(scriptPath, moduleUrl) {
  if (typeof scriptPath !== 'string' || scriptPath === '') return false
  try {
    return realpathSync(scriptPath) === realpathSync(fileURLToPath(moduleUrl))
  } catch {
    return false
  }
}

if (isMain(process.argv[1], import.meta.url)) main()
