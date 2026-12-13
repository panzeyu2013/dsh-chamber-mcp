import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { checkReleaseWorkflow } from '../../scripts/workflow-release-check.mjs'
import {
  decideExistingRelease,
  isMain,
  parseHttpCode,
  parseProbeStatus,
  parseStatus,
} from '../../scripts/release-guard.mjs'

const PUBLISH_SHA = 'efb35369e0ad2afab669f228072c1b0d510eae64'
const REFUSE = 'Refuse re-publishing an existing release (fail closed)'
const PUBLISH = 'Create GitHub Release with tgz asset'
const FULL_GATE = 'Full gate (typecheck + tests + build + package verify)'
const CONDITION = "if: ${{ !inputs.dry_run && github.event_name == 'push' }}"
const GUARD_RUN = '        run: node scripts/release-guard.mjs "$PKG_VERSION"'

/** Minimal but genuinely valid release.yml (the current real file's shape). */
const validWorkflow = () => [
  'name: Release',
  'on:',
  '  push:',
  "    tags: ['v*']",
  '  workflow_dispatch:',
  '    inputs:',
  '      version:',
  "        description: 'Version to release'",
  '        required: true',
  '        type: string',
  '      dry_run:',
  "        description: 'Dry run'",
  '        required: false',
  '        default: false',
  '        type: boolean',
  '',
  'concurrency:',
  '  group: release-publish',
  '  cancel-in-progress: false',
  '',
  'jobs:',
  '  release:',
  '    permissions:',
  '      contents: write',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5.1.0',
  '      - name: Verify workflow action pins & release structure',
  '        run: node scripts/verify-workflow-action-pins.mjs',
  '      - name: Setup Node 24',
  '        uses: actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444 # v5.0.0',
  '      - name: Install dependencies',
  '        run: npm ci --no-audit --no-fund',
  '      - name: Assert lockfile not rewritten',
  '        run: git diff --exit-code -- package-lock.json',
  `      - name: ${FULL_GATE}`,
  '        run: npm run check',
  '      - name: Tag/version sanity',
  '        env:',
  '          REQUESTED_VERSION: ${{ inputs.version }}',
  '        run: |',
  '          pkg_ver=$(node -p "require(\'./package.json\').version")',
  '          if [ "$GITHUB_EVENT_NAME" = "workflow_dispatch" ]; then',
  '            tag_ver="$REQUESTED_VERSION"',
  '          else',
  '            tag_ver="${GITHUB_REF_NAME#v}"',
  '          fi',
  '          test "$pkg_ver" = "$tag_ver" || {',
  '            echo "::error::package.json version $pkg_ver does not match requested v$tag_ver"',
  '            exit 1',
  '          }',
  '          echo "Releasing @dsh-chamber/mcp@$pkg_ver"',
  '          echo "PKG_VERSION=$pkg_ver" >> "$GITHUB_ENV"',
  '      - name: Write tgz sha256 sidecar',
  '        run: |',
  '          cd .smoke/verify/dist',
  '          sha256sum dsh-chamber-mcp-*.tgz > dsh-chamber-mcp-${{ env.PKG_VERSION }}.tgz.sha256',
  '          cat dsh-chamber-mcp-${{ env.PKG_VERSION }}.tgz.sha256',
  `      - name: ${REFUSE}`,
  '        env:',
  '          GH_TOKEN: ${{ github.token }}',
  `        ${CONDITION}`,
  GUARD_RUN,
  `      - name: ${PUBLISH}`,
  `        ${CONDITION}`,
  `        uses: softprops/action-gh-release@${PUBLISH_SHA} # v3.0.3`,
  '        with:',
  '          tag_name: ${{ github.ref_name }}',
  "          name: '@dsh-chamber/mcp v${{ env.PKG_VERSION }}'",
  "          prerelease: ${{ contains(env.PKG_VERSION, '-') }}",
  '          body_path: .smoke/release-notes.md',
  '          files: |',
  '            .smoke/verify/dist/*.tgz',
  '            .smoke/verify/dist/*.tgz.sha256',
  '          fail_on_unmatched_files: true',
  '      - name: Attach packed tarball artifact',
  `        uses: actions/upload-artifact@${PUBLISH_SHA} # v6.0.0`,
  '',
].join('\n')

/** Append lines (a step or a whole second job) to the fixture. */
const withStep = (lines: string[]): string => validWorkflow() + lines.join('\n') + '\n'

/** Move one named step into a second job that has no needs: chain. */
const moveStepToSecondJob = (name: string): string => {
  const original = validWorkflow()
  const range = stepRange(original, name)
  const block = original.slice(range.start, range.end)
  const rest = original.slice(0, range.start) + original.slice(range.end)
  return rest + '  mirror:\n    runs-on: ubuntu-latest\n    steps:\n' + block
}

/** Replace the first `needle` at/after `anchor` (fails loudly when the fixture drifts). */
const replaceAfter = (text: string, anchor: string, needle: string, replacement: string): string => {
  const at = text.indexOf(anchor)
  expect(at).toBeGreaterThanOrEqual(0)
  const index = text.indexOf(needle, at)
  expect(index).toBeGreaterThanOrEqual(0)
  return text.slice(0, index) + replacement + text.slice(index + needle.length)
}

/** Slice one `- name:` step block out of the fixture (leading newline included). */
const stepRange = (text: string, name: string): { start: number; end: number } => {
  const start = text.indexOf(`      - name: ${name}`)
  expect(start).toBeGreaterThanOrEqual(0)
  const next = text.indexOf('\n      - ', start + 10)
  return { start, end: next === -1 ? text.length : next + 1 }
}

const problemsOf = (text: string): string => checkReleaseWorkflow(text).join('\n')

const guardScript = fileURLToPath(new URL('../../scripts/release-guard.mjs', import.meta.url))
const guardUrl = pathToFileURL(guardScript).href

// Keep the executable in the checkout. Linux tmpfs may be mounted noexec.
// Never allow a missing fixture to fall through to a real gh on the user's PATH.
const bin = fileURLToPath(new URL('../fixture/bin', import.meta.url))
function runWithFakeGh(scenario: 'body' | 'draft' | 'missing', entry = guardScript) {
  return spawnSync(process.execPath, [entry, '9.9.9'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: bin, MCP_GH_FIXTURE: scenario, GH_TOKEN: 'test' },
  })
}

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

describe('release workflow structure gate', () => {
  it('accepts the minimal valid fixture', () => {
    expect(checkReleaseWorkflow(validWorkflow())).toEqual([])
  })

  it('accepts the repository release.yml (the gate proves the shipped YAML)', () => {
    const yaml = readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8')
    expect(checkReleaseWorkflow(yaml)).toEqual([])
  })

  it('accepts inline comments on names/conditions (prose is stripped, not matched)', () => {
    const commentedName = validWorkflow().replace(`- name: ${REFUSE}`, `- name: ${REFUSE} # guard`)
    expect(checkReleaseWorkflow(commentedName)).toEqual([])
    const commentedCondition = validWorkflow().replace(CONDITION, CONDITION + ' # must stay')
    expect(checkReleaseWorkflow(commentedCondition)).toEqual([])
  })

  it('accepts harmless variants: quoted keys, outer parens, single-quoted tag_name', () => {
    const quotedKeys = validWorkflow()
      .replaceAll(CONDITION, '"if": ${{ !inputs.dry_run && github.event_name == \'push\' }}')
      .replace(GUARD_RUN, '        "run": node scripts/release-guard.mjs "$PKG_VERSION"')
    expect(checkReleaseWorkflow(quotedKeys)).toEqual([])
    const parenthesized = validWorkflow().replaceAll(CONDITION, 'if: ${{ (!inputs.dry_run && github.event_name == push) }}'.replace('push', "'push'"))
    expect(checkReleaseWorkflow(parenthesized)).toEqual([])
    const quotedTag = validWorkflow().replace('tag_name: ${{ github.ref_name }}', "tag_name: '${{ github.ref_name }}'")
    expect(checkReleaseWorkflow(quotedTag)).toEqual([])
  })

  it('accepts explicit continue-on-error:false and the default shell:bash', () => {
    const mutated = validWorkflow().replace(
      `      - name: ${FULL_GATE}\n        run: npm run check`,
      `      - name: ${FULL_GATE}\n        continue-on-error: false\n        shell: bash\n        run: npm run check`,
    )
    expect(checkReleaseWorkflow(mutated)).toEqual([])
  })

  it('does not treat echo text mentioning release commands as a mutation', () => {
    const echoed = withStep([
      '      - name: Print examples',
      '        run: |',
      "          echo 'uses: softprops/action-gh-release@deadbeef'",
      "          echo 'gh release create v1 (example)'",
    ])
    expect(checkReleaseWorkflow(echoed)).toEqual([])
  })

  it('validates non-guard steps against the command allowlist', () => {
    const mutated = validWorkflow().replace('        run: npm ci --no-audit --no-fund', '        run: npm install')
    expect(problemsOf(mutated)).toContain('outside the release allowlist')
    const action = withStep([
      '      - name: Sneaky',
      `        uses: actions/github-script@${PUBLISH_SHA}`,
    ])
    expect(problemsOf(action)).toContain('outside the release allowlist')
  })

  const continueCases: Array<[string, (text: string) => string]> = [
    ['Full gate', (text) => replaceAfter(text, `- name: ${FULL_GATE}`, '        run: npm run check', '        continue-on-error: true\n        run: npm run check')],
    ['refuse (quoted key)', (text) => replaceAfter(text, `- name: ${REFUSE}`, CONDITION, CONDITION + '\n        "continue-on-error": true')],
    ['publish', (text) => text.replace(`      - name: ${PUBLISH}`, `      - name: ${PUBLISH}\n        continue-on-error: true`)],
  ]
  it.each(continueCases)('rejects continue-on-error: true on the %s step', (_label, mutate) => {
    expect(problemsOf(mutate(validWorkflow()))).toContain('may only set continue-on-error: false')
  })

  it('rejects if:false (or any unexpected if:) on the Full gate', () => {
    const mutated = replaceAfter(validWorkflow(), `- name: ${FULL_GATE}`, '        run: npm run check', '        if: false\n        run: npm run check')
    expect(problemsOf(mutated)).toContain('must not set an if: condition')
    const disabled = replaceAfter(validWorkflow(), `- name: ${FULL_GATE}`, '        run: npm run check', '        if: ${{ false }}\n        run: npm run check')
    expect(problemsOf(disabled)).toContain('must not set an if: condition')
  })

  it('rejects a negated or compounded condition', () => {
    const orTrue = replaceAfter(validWorkflow(), `- name: ${PUBLISH}`, "!inputs.dry_run && github.event_name == 'push'", "!inputs.dry_run && github.event_name == 'push' || true")
    expect(problemsOf(orTrue)).toContain('if: must be exactly')
    const eqFalse = replaceAfter(validWorkflow(), `- name: ${REFUSE}`, '!inputs.dry_run &&', '!inputs.dry_run == false &&')
    expect(problemsOf(eqFalse)).toContain('if: must be exactly')
    const commentTrick = replaceAfter(validWorkflow(), `- name: ${PUBLISH}`, CONDITION, "if: ${{ true }} # ${{ !inputs.dry_run && github.event_name == 'push' }}")
    expect(problemsOf(commentTrick)).toContain('if: must be exactly')
    const reordered = replaceAfter(validWorkflow(), `- name: ${PUBLISH}`, "!inputs.dry_run && github.event_name == 'push'", "(github.event_name == 'push') && !inputs.dry_run")
    expect(problemsOf(reordered)).toContain('if: must be exactly')
  })

  it('rejects a run: suffix that hides the guard/full-gate exit status', () => {
    const guard = replaceAfter(validWorkflow(), `- name: ${REFUSE}`, GUARD_RUN, GUARD_RUN + ' || true')
    expect(problemsOf(guard)).toContain('run: must be exactly')
    const gate = replaceAfter(validWorkflow(), `- name: ${FULL_GATE}`, '        run: npm run check', '        run: npm run check || true')
    expect(problemsOf(gate)).toContain('run: must be exactly')
    const blockGate = replaceAfter(validWorkflow(), `- name: ${FULL_GATE}`, '        run: npm run check', '        run: |\n          npm run check')
    expect(problemsOf(blockGate)).toContain('must not use a block scalar')
  })

  it('rejects a non-bash shell on protected steps', () => {
    const mutated = replaceAfter(validWorkflow(), `- name: ${REFUSE}`, CONDITION, CONDITION + '\n        shell: sh')
    expect(problemsOf(mutated)).toContain('may only set shell: bash')
  })

  it('rejects the guard command only living in env:', () => {
    let mutated = replaceAfter(validWorkflow(), `- name: ${REFUSE}`, GUARD_RUN, '        run: echo "guard skipped"')
    mutated = mutated.replace(
      '          GH_TOKEN: ${{ github.token }}',
      '          GH_TOKEN: ${{ github.token }}\n          GUARD: node scripts/release-guard.mjs "$PKG_VERSION"',
    )
    expect(problemsOf(mutated)).toContain('run: must be exactly')
  })

  it('rejects writes outside the release allowlist (redirection code injection)', () => {
    const runs = [
      'echo process.exit(0) > scripts/release-guard.mjs',
      'echo x > package.json',
      'echo x > package-lock.json',
      'echo x > src/index.ts',
      'echo x > .github/workflows/release.yml',
      'echo x > /tmp/ok',
      'echo x > .smoke/note.txt',
    ]
    for (const run of runs) {
      const mutated = withStep(['      - name: Sneaky', '        run: ' + run])
      expect(problemsOf(mutated)).toContain('outside the release allowlist')
    }
    const tee = withStep(['      - name: Sneaky', '        run: echo x | tee scripts/release-guard.mjs'])
    expect(problemsOf(tee)).toContain('outside the release allowlist')
  })

  it('allows /dev/null writes outside the known write steps', () => {
    expect(checkReleaseWorkflow(withStep(['      - name: Note', '        run: echo x > /dev/null']))).toEqual([])
  })

  it('rejects sidecar/tag-sanity writes outside their exact targets', () => {
    const sidecar = validWorkflow().replace('sha256sum dsh-chamber-mcp-*.tgz > dsh-chamber-mcp-${{ env.PKG_VERSION }}.tgz.sha256', 'sha256sum dsh-chamber-mcp-*.tgz > /tmp/ok')
    expect(problemsOf(sidecar)).toContain('outside the release allowlist')
    const escape = validWorkflow().replace('sha256sum dsh-chamber-mcp-*.tgz > dsh-chamber-mcp-${{ env.PKG_VERSION }}.tgz.sha256', 'sha256sum dsh-chamber-mcp-*.tgz > ../package.json')
    expect(problemsOf(escape)).toContain('outside the release allowlist')
    const tagEnv = validWorkflow().replace('echo "PKG_VERSION=$pkg_ver" >> "$GITHUB_ENV"', 'echo x > .smoke/note.txt')
    expect(problemsOf(tagEnv)).toContain('outside the release allowlist')
  })

  it('only appends PKG_VERSION= to $GITHUB_ENV from the Tag/version sanity step', () => {
    const otherStep = withStep(['      - name: Sneaky', '        run: echo PKG_VERSION=decoy >> $GITHUB_ENV'])
    expect(problemsOf(otherStep)).toContain('may only append PKG_VERSION=')
    const badKey = validWorkflow().replace('echo "PKG_VERSION=$pkg_ver" >> "$GITHUB_ENV"', 'echo "SECRET=x" >> "$GITHUB_ENV"')
    expect(problemsOf(badKey)).toContain('may only append PKG_VERSION=')
    const overwrite = validWorkflow().replace('echo "PKG_VERSION=$pkg_ver" >> "$GITHUB_ENV"', 'echo "PKG_VERSION=$pkg_ver" > "$GITHUB_ENV"')
    expect(problemsOf(overwrite)).toContain('may only append PKG_VERSION=')
  })
  it('keeps the manual version input out of shell source and binds the step environment', () => {
    const text = validWorkflow()
    expect(problemsOf(text.replace('tag_ver="$REQUESTED_VERSION"', 'tag_ver="${{ inputs.version }}"'))).toContain('REQUESTED_VERSION')
    expect(problemsOf(text.replace('REQUESTED_VERSION: ${{ inputs.version }}', 'REQUESTED_VERSION: 0.0.0'))).toContain('REQUESTED_VERSION')
    expect(problemsOf(text.replace('$GITHUB_EVENT_NAME', 'push'))).toContain('workflow_dispatch check')
  })

  it('rejects a decoy PKG_VERSION value in Tag/version sanity', () => {
    const mutated = validWorkflow().replace('echo "PKG_VERSION=$pkg_ver" >> "$GITHUB_ENV"', 'echo "PKG_VERSION=decoy" >> "$GITHUB_ENV"')
    expect(problemsOf(mutated)).toContain('Tag/version sanity')
  })

  it('rejects an empty PKG_VERSION value in Tag/version sanity', () => {
    const mutated = validWorkflow().replace('echo "PKG_VERSION=$pkg_ver" >> "$GITHUB_ENV"', 'echo "PKG_VERSION=" >> "$GITHUB_ENV"')
    expect(problemsOf(mutated)).toContain('Tag/version sanity')
  })

  it('rejects a missing test "$pkg_ver" = "$tag_ver" line', () => {
    const mutated = validWorkflow().replace('          test "$pkg_ver" = "$tag_ver" || {\n', '')
    expect(problemsOf(mutated)).toContain('exactly one test "$pkg_ver" = "$tag_ver"')
  })

  it('rejects a second PKG_VERSION append', () => {
    const mutated = validWorkflow().replace(
      '          echo "PKG_VERSION=$pkg_ver" >> "$GITHUB_ENV"',
      '          echo "PKG_VERSION=$pkg_ver" >> "$GITHUB_ENV"\n          echo "PKG_VERSION=decoy" >> "$GITHUB_ENV"',
    )
    expect(problemsOf(mutated)).toContain('$GITHUB_ENV')
  })

  it('rejects a drifted sha256 sidecar input', () => {
    const mutated = validWorkflow().replace('sha256sum dsh-chamber-mcp-*.tgz', 'sha256sum other.tgz')
    expect(problemsOf(mutated)).toContain('sha256 sidecar')
  })

  it('rejects a drifted sha256 sidecar output', () => {
    const mutated = validWorkflow().replace('> dsh-chamber-mcp-${{ env.PKG_VERSION }}.tgz.sha256', '> other.sha256')
    expect(problemsOf(mutated)).toContain('sha256 sidecar')
  })

  it('requires Full gate, refuse and publish in the SAME job', () => {
    expect(problemsOf(moveStepToSecondJob(PUBLISH))).toContain('SAME job')
    expect(problemsOf(moveStepToSecondJob(REFUSE))).toContain('SAME job')
  })

  const secondJobCases: Array<[string, string, string]> = [
    ['curls an uploads endpoint', "      - run: curl -X POST https://uploads.github.com/repos/o/r/releases/1/assets -d '{}'", 'outside the release allowlist'],
    ['runs semantic-release', '      - run: npx semantic-release', 'outside the release allowlist'],
    ['runs npm run release', '      - run: npm run release', 'npm subcommand is not allowlisted'],
    ['runs an unaudited node upload script', '      - run: node scripts/upload-assets.mjs', 'node script is not allowlisted'],
    ['runs gh release create', '      - run: gh release create v1 --generate-notes', 'outside the release allowlist'],
    ['uses an unknown release action', `      - uses: marcreichel/action-gh-release@${PUBLISH_SHA} # v1.0.0`, 'outside the release allowlist'],
  ]
  it.each(secondJobCases)('rejects a second job that %s', (_label, line, expected) => {
    const mutated = withStep(['  mirror:', '    runs-on: ubuntu-latest', '    steps:', line])
    expect(problemsOf(mutated)).toContain(expected)
  })

  it('rejects a second job that calls a reusable workflow (un-auditable)', () => {
    const mutated = withStep([
      '  mirror:',
      '    uses: ./.github/workflows/release.yml',
    ])
    expect(problemsOf(mutated)).toContain('reusable workflow')
  })

  it('rejects a second softprops publish step', () => {
    const mutated = withStep([
      '      - name: Retry publish',
      '        ' + CONDITION,
      `        uses: softprops/action-gh-release@${PUBLISH_SHA}`,
      '        with:',
      '          tag_name: ${{ github.ref_name }}',
    ])
    expect(problemsOf(mutated)).toContain('expected exactly one softprops/action-gh-release publish step')
  })

  it('rejects a renamed or deleted refuse step (rename detection)', () => {
    expect(problemsOf(validWorkflow().replace(REFUSE, 'Check the release'))).toContain('Refuse re-publishing')
    const original = validWorkflow()
    const refuse = stepRange(original, REFUSE)
    const deleted = original.slice(0, refuse.start) + original.slice(refuse.end)
    expect(problemsOf(deleted)).toContain('Refuse re-publishing')
  })

  it('rejects the refuse step running after publish', () => {
    const original = validWorkflow()
    const refuse = stepRange(original, REFUSE)
    const block = original.slice(refuse.start, refuse.end)
    const rest = original.slice(0, refuse.start) + original.slice(refuse.end)
    const publish = stepRange(rest, PUBLISH)
    const reordered = rest.slice(0, publish.end) + block + rest.slice(publish.end)
    expect(problemsOf(reordered)).toContain('BEFORE the publish step')
  })

  it('rejects a publish step that cannot name the tag explicitly', () => {
    const mutated = validWorkflow().replace('tag_name: ${{ github.ref_name }}', 'tag_name: ${{ github.head_ref }}')
    expect(problemsOf(mutated)).toContain('tag_name')
  })

  it('rejects a missing Full gate (order cannot be proven)', () => {
    const original = validWorkflow()
    const gate = stepRange(original, FULL_GATE)
    const deleted = original.slice(0, gate.start) + original.slice(gate.end)
    expect(problemsOf(deleted)).toContain('expected exactly one "Full gate" step')
  })

  it('rejects missing serialization', () => {
    const mutated = validWorkflow().replace('concurrency:\n  group: release-publish\n  cancel-in-progress: false\n', '')
    const text = problemsOf(mutated)
    expect(text).toContain('concurrency.group: release-publish')
    expect(text).toContain('cancel-in-progress must be false')
  })

  it('rejects a push tag trigger other than [v*]', () => {
    expect(problemsOf(validWorkflow().replace("    tags: ['v*']", "    tags: ['v1*']"))).toContain('on.push.tags')
    expect(problemsOf(validWorkflow().replace("    tags: ['v*']\n", ''))).toContain('on.push.tags')
    expect(problemsOf(validWorkflow().replace("    tags: ['v*']", "    tags: ['v*']\n    branches: [main]"))).toContain('on.push must be tag-only')
  })

  it('rejects missing or altered workflow_dispatch inputs', () => {
    expect(problemsOf(validWorkflow().replace('  workflow_dispatch:', '  # workflow_dispatch:'))).toContain('workflow_dispatch trigger')
    expect(problemsOf(validWorkflow().replace('    inputs:', '    # inputs:'))).toContain('workflow_dispatch.inputs')
    expect(problemsOf(validWorkflow().replace('        required: true', '        required: false'))).toContain('inputs.version.required')
    expect(problemsOf(validWorkflow().replace('        type: string', '        type: number'))).toContain('inputs.version.type')
    expect(problemsOf(validWorkflow().replace('        required: false', '        required: true'))).toContain('inputs.dry_run.required')
    expect(problemsOf(validWorkflow().replace('        default: false', '        default: true'))).toContain('inputs.dry_run.default')
    expect(problemsOf(validWorkflow().replace('        type: boolean', '        type: string'))).toContain('inputs.dry_run.type')
  })

  it('requires contents: write permission on the release job', () => {
    expect(problemsOf(validWorkflow().replace('      contents: write', '      contents: read'))).toContain('permissions.contents')
    expect(problemsOf(validWorkflow().replace('    permissions:\n      contents: write\n', ''))).toContain('release job must declare permissions')
    expect(problemsOf(validWorkflow().replace('  release:\n', '  publish:\n'))).toContain('"release" job')
    expect(problemsOf(validWorkflow().replace('      contents: write', '      contents: write\n      packages: write'))).toContain('permissions.packages')
  })

  it('pins every publish with: field', () => {
    const name = validWorkflow().replace("          name: '@dsh-chamber/mcp v${{ env.PKG_VERSION }}'", "          name: 'other'")
    expect(problemsOf(name)).toContain('with.name')
    const prerelease = validWorkflow().replace("          prerelease: ${{ contains(env.PKG_VERSION, '-') }}", '          prerelease: false')
    expect(problemsOf(prerelease)).toContain('with.prerelease')
    const body = validWorkflow().replace('          body_path: .smoke/release-notes.md', '          body_path: notes.md')
    expect(problemsOf(body)).toContain('with.body_path')
    const files = validWorkflow().replace('            .smoke/verify/dist/*.tgz.sha256\n', '')
    expect(problemsOf(files)).toContain('with.files')
    const failUnmatched = validWorkflow().replace('          fail_on_unmatched_files: true', '          fail_on_unmatched_files: false')
    expect(problemsOf(failUnmatched)).toContain('with.fail_on_unmatched_files')
    const unknown = validWorkflow().replace('          fail_on_unmatched_files: true', '          fail_on_unmatched_files: true\n          draft: true')
    expect(problemsOf(unknown)).toContain('unexpected with key: draft')
  })

  it('rejects an enabled npm publish step', () => {
    const inline = withStep([
      '      - name: Publish to npm',
      '        run: npm publish --provenance',
    ])
    expect(problemsOf(inline)).toContain('npm publish')
    const block = withStep([
      '      - name: Publish to npm (block)',
      '        run: |',
      '          npm publish --provenance',
    ])
    expect(problemsOf(block)).toContain('npm publish')
    const action = withStep([
      '      - name: Publish to npm (action)',
      '        uses: JS-DevTools/npm-publish@' + PUBLISH_SHA,
    ])
    expect(problemsOf(action)).toContain('outside the release allowlist')
  })

  it('accepts a commented-out publish-to-npm block', () => {
    const commented = validWorkflow().replace(
      '      - name: Attach packed tarball artifact',
      [
        '      # - name: Publish to npm',
        '      #   run: npm publish --provenance',
        '      - name: Attach packed tarball artifact',
      ].join('\n'),
    )
    expect(checkReleaseWorkflow(commented)).toEqual([])
  })
})

const realCi = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')
const realRelease = readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8')
const pinsScript = fileURLToPath(new URL('../../scripts/verify-workflow-action-pins.mjs', import.meta.url))
const workflowCheckScript = fileURLToPath(new URL('../../scripts/workflow-release-check.mjs', import.meta.url))
const releaseNotesScript = fileURLToPath(new URL('../../scripts/release-notes.mjs', import.meta.url))

/** Run the real verifier entry point against a copy of the workflows. */
function runWorkflowPins(ci: string, release: string) {
  const scratch = mkdtempSync(join(tmpdir(), 'action-pins-'))
  try {
    mkdirSync(join(scratch, 'scripts'), { recursive: true })
    mkdirSync(join(scratch, '.github', 'workflows'), { recursive: true })
    copyFileSync(pinsScript, join(scratch, 'scripts', 'verify-workflow-action-pins.mjs'))
    copyFileSync(workflowCheckScript, join(scratch, 'scripts', 'workflow-release-check.mjs'))
    writeFileSync(join(scratch, '.github', 'workflows', 'ci.yml'), ci)
    writeFileSync(join(scratch, '.github', 'workflows', 'release.yml'), release)
    return spawnSync(process.execPath, [join(scratch, 'scripts', 'verify-workflow-action-pins.mjs')], {
      encoding: 'utf8',
    })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

describe('workflow action pins (process level)', () => {
  it('accepts the repository workflows', () => {
    const result = runWorkflowPins(realCi, realRelease)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('verify-workflow-action-pins: PASS')
  })

  it('does not accept a commented-out ci push tag trigger', () => {
    const mutated = realCi.replace("    tags: ['v*']", "    # tags: ['v*']")
    const result = runWorkflowPins(mutated, realRelease)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('push tags [v*]')
  })

  it('does not accept a commented-out ci workflow_dispatch trigger', () => {
    const mutated = realCi.replace('  workflow_dispatch:', '  # workflow_dispatch:')
    const result = runWorkflowPins(mutated, realRelease)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('workflow_dispatch missing')
  })

  it.each([
    ['run: |', realCi.replace('          set -euo pipefail\n', '          set -euo pipefail\n          npm install\n')],
    ['run: >', realCi.replace('        run: npm ci --no-audit --no-fund', '        run: >\n          npm install\n')],
    ['run: | with flags', realCi.replace('          set -euo pipefail\n', '          set -euo pipefail\n          npm install --no-audit --no-fund\n')],
  ])('rejects bare npm install inside a %s block', (_label, ci) => {
    const result = runWorkflowPins(ci, realRelease)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('npm install would silently rewrite')
  })
})

/** Run the real release-notes entry point against a temporary CHANGELOG.md. */
function runReleaseNotes(changelog: string, version = '0.3.1') {
  const scratch = mkdtempSync(join(tmpdir(), 'release-notes-'))
  try {
    mkdirSync(join(scratch, 'scripts'), { recursive: true })
    copyFileSync(releaseNotesScript, join(scratch, 'scripts', 'release-notes.mjs'))
    writeFileSync(join(scratch, 'CHANGELOG.md'), changelog)
    return spawnSync(process.execPath, [join(scratch, 'scripts', 'release-notes.mjs'), version], {
      encoding: 'utf8',
    })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

describe('release-notes date validation', () => {
  const changelog = (date: string): string => [
    '# Changelog',
    '',
    '## [Unreleased]',
    '> Move entries into the dated section before tagging.',
    '',
    '## [0.3.1] - ' + date,
    '',
    '- Shipped the hardened gates.',
    '',
  ].join('\n')

  it('composes notes for a real calendar date', () => {
    const result = runReleaseNotes(changelog('2026-12-15'))
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('## 0.3.1 - 2026-12-15')
    expect(result.stdout).toContain('- Shipped the hardened gates.')
    expect(result.stderr).not.toContain('WARNING')
  })

  it.each(['2026-02-30', '2025-02-29', '2026-13-01', '2026-00-10', '2026-1-5', 'soon', '2026-12-15T00:00'])(
    'rejects invalid date %s',
    (date) => {
      const result = runReleaseNotes(changelog(date))
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('invalid date')
      expect(result.stdout).toBe('')
    },
  )
})
