import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { checkReleaseWorkflow } from '../../scripts/workflow-release-check.mjs'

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
  '',
  'concurrency:',
  '  group: release-publish',
  '  cancel-in-progress: false',
  '',
  'jobs:',
  '  release:',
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
  '          echo "Releasing dsh-chamber-mcp@$pkg_ver"',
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
    expect(checkReleaseWorkflow(validWorkflow())).toEqual([])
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
})
