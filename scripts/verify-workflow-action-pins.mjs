#!/usr/bin/env node
/**
 * Workflow action-pin & structural verification (chamber norm, ported).
 *
 * - Every external action `uses:` must be EITHER a full 40-hex commit SHA
 *   (with a `# vX.Y.Z` comment) OR listed in the allowlist below. All actions
 *   are SHA-pinned as of 2026-09-12 (`actions/checkout@v5.1.0`,
 *   `actions/setup-node@v5.0.0`, `actions/upload-artifact@v6.0.0`,
 *   `softprops/action-gh-release@v3.0.3`), so the allowlist is empty and exists
 *   only as the mechanism for a temporary, explicitly justified exception.
 *   Pins are bumped by hand (Dependabot is disabled by maintainer choice):
 *   resolve the tag with `git ls-remote <repo> refs/tags/<tag>^{}` or the GitHub
 *   API, then update BOTH workflows in one commit and re-run this script. Upstream
 *   dsh pivots moving majors; chamber pins SHAs — this script enforces chamber's
 *   rule and keeps drift visible.
 * - Structural release invariants (chamber release.yml postmortems) live in
 *   scripts/workflow-release-check.mjs (pure + mutation-tested): comment lines
 *   are stripped before matching, the refuse/publish steps must be unique and
 *   correctly ordered, their `if:` must negate dry_run and be push-only, and
 *   no other step may mutate a GitHub Release.
 * - ci.yml runs the same chain on push main/master, tags v*, and PRs, and is
 *   also dispatchable (self-hosted smoke lane); the trigger checks run on the
 *   comment-stripped text so a commented-out `# tags: ['v*']` / `# workflow_dispatch:`
 *   cannot satisfy them.
 * - Installs use `npm ci` (frozen) — never `npm install`, including inside
 *   `run: |` / `run: >` block scalars.
 *
 * Run: node scripts/verify-workflow-action-pins.mjs  (npm run verify:workflows)
 */
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkReleaseWorkflow, stripWorkflowComments } from './workflow-release-check.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const workflowsDir = join(root, '.github', 'workflows')

/** Moving-major exceptions. EMPTY since 2026-09-12: every action is pinned to a
 * 40-hex commit SHA now that the repository (and GitHub API) is reachable. Keep
 * the mechanism for a temporary, explicitly justified exception. */
const ALLOWED_MAJORS = new Map()

const shaPattern = /^[0-9a-f]{40}$/

function fail(message) {
  console.error(`verify-workflow-action-pins: ${message}`)
  process.exitCode = 1
}

const workflowFiles = readdirSync(workflowsDir).filter((f) => f.endsWith('.yml'))
if (workflowFiles.length === 0) fail(`no workflows found in ${workflowsDir}`)

const seenActions = new Map()
let releaseYaml = ''
let ciYaml = ''
for (const file of workflowFiles) {
  const text = readFileSync(join(workflowsDir, file), 'utf8')
  if (file === 'release.yml') releaseYaml = text
  if (file === 'ci.yml') ciYaml = text
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line.startsWith('uses:') && !line.startsWith('- uses:')) continue
    const match = line.match(/uses:\s*(\S+)/)
    if (!match) continue
    const ref = match[1]
    const [action, version] = ref.split('@')
    if (!action || !version) {
      fail(`${file}: malformed uses ref "${ref}"`)
      continue
    }
    if (shaPattern.test(version)) {
      // A bare SHA hides which release it is: every pin carries its tag comment
      // so a bump can be reviewed (and re-resolved) without the GitHub API.
      if (!/#\s*v?\d+\.\d+\.\d+/.test(rawLine)) {
        fail(file + ': ' + action + ' is SHA-pinned without a "# vX.Y.Z" comment')
      }
      const prev = seenActions.get(action)
      if (prev !== undefined && prev !== version) {
        fail(`${file}: action ${action} pinned at multiple SHAs (${prev} vs ${version})`)
      }
      seenActions.set(action, version)
      continue
    }
    if (ALLOWED_MAJORS.has(ref)) continue
    fail(`${file}: action "${ref}" is neither a 40-hex SHA nor allowlisted (${[...ALLOWED_MAJORS.keys()].join(', ')})`)
  }
}

/**
 * Executable `run:` values of a comment-stripped workflow: inline scalars and
 * the full bodies of `run: |` / `run: >` block scalars (deeper-indented lines
 * belong to the block until a line returns to the key's indentation).
 */
function runScripts(text) {
  const scripts = []
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const match = /^([ \t]*)(?:-[ \t]+)?(?:"run"|'run'|run)[ \t]*:[ \t]*(.*)$/.exec(line)
    if (match === null) continue
    const indent = (match[1] ?? '').length
    const value = (match[2] ?? '').trim()
    if (/^[|>][+-]?\d*$/.test(value)) {
      const body = []
      let cursor = index + 1
      for (; cursor < lines.length; cursor += 1) {
        const child = lines[cursor] ?? ''
        if (child.trim() === '') {
          body.push('')
          continue
        }
        if ((/^[ \t]*/.exec(child)?.[0].length ?? 0) <= indent) break
        body.push(child)
      }
      scripts.push(body.join('\n'))
      index = cursor - 1
      continue
    }
    scripts.push(value)
  }
  return scripts
}

// Structural release invariants (pure, mutation-tested in
// tests/host/release-workflow.spec.ts): this script only reads, prints and exits.
for (const problem of checkReleaseWorkflow(releaseYaml)) fail(problem)

// ci.yml trigger parity — on the comment-stripped text, so comments can never
// masquerade as a real trigger.
const ciActive = stripWorkflowComments(ciYaml)
if (!/(?:tags:[ \t]*\[[ \t]*['"]v\*['"][ \t]*\])|(?:tags:[ \t]*\n[ \t]*-[ \t]+['"]v\*['"])/.test(ciActive)) {
  fail('ci.yml: push tags [v*] must run the same validation chain as main/PR (chamber norm)')
}
if (!/^[ \t]*['"]?workflow_dispatch['"]?[ \t]*:/m.test(ciActive)) {
  fail('ci.yml: workflow_dispatch missing (self-hosted smoke job is dead config without it)')
}

// Frozen installs only: inspect every inline run: and every |/> block body.
for (const [name, text] of [['ci.yml', ciYaml], ['release.yml', releaseYaml]]) {
  for (const script of runScripts(stripWorkflowComments(text))) {
    if (/\bnpm install\b/.test(script)) {
      fail(`${name}: npm install would silently rewrite the lockfile — use npm ci`)
      break
    }
  }
}

if (process.exitCode === undefined) console.log('verify-workflow-action-pins: PASS')
