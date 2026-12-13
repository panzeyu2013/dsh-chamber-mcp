/**
 * Pure structural checks for .github/workflows/release.yml.
 *
 * The release guard is only as good as the workflow that calls it, so this
 * module validates EVERY step, not just the guard/publish pair: comments are
 * stripped with a quote/expression-aware scanner, the YAML block structure is
 * parsed by indentation (every job, every step), and each step's `run:` is
 * tokenized by command position and checked against a release allowlist.
 *
 * Contract:
 * - concurrency group release-publish with cancel-in-progress:false;
 * - `on.push.tags` is exactly `['v*']`, and `workflow_dispatch` exposes the
 *   `version` (required string) and `dry_run` (boolean, required:false,
 *   default:false) inputs;
 * - the `release` job declares `permissions: contents: write` (creating the
 *   GitHub Release + attaching assets);
 * - every step has exactly one run:/uses: from the allowlist; any other
 *   command or action fails the gate;
 * - Full gate `run:` is exactly `npm run check`, has no if: and no uses:;
 * - refuse `if:` is exactly `${{ !inputs.dry_run && github.event_name == 'push' }}`
 *   (outer parentheses/whitespace/quote variants allowed) and its `run:` is
 *   exactly `node scripts/release-guard.mjs "$PKG_VERSION"`;
 * - publish `uses:` is a 40-hex softprops/action-gh-release pin, the same
 *   exact `if:`, and its `with:` is pinned field-for-field (tag_name, name,
 *   prerelease, body_path, files, fail_on_unmatched_files; unknown keys fail);
 * - npm publishing stays disabled: no enabled `npm publish` command/action may
 *   appear (the commented-out step is stripped before every check);
 * - only `continue-on-error: false` and `shell: bash` are tolerated; a
 *   block scalar in the protected steps is rejected;
 * - a step may not define both run: and uses:; reusable-workflow jobs and
 *   YAML merge keys are rejected because their commands cannot be audited.
 *
 * Command matching is positional (start of a shell segment / after && || ; |
 * and command substitutions), never a raw substring scan, so a harmless
 * `echo 'gh release create ...'` is not a false positive while an actual
 * `gh`/`npx`/`curl`/unaudited node script command fails.
 *
 * @module
 */

const REFUSE_NAME = 'Refuse re-publishing an existing release (fail closed)'
const PUBLISH_ACTION = 'softprops/action-gh-release'
const EXPECTED_CONDITION = "!inputs.dry_run && github.event_name == 'push'"
const EXPECTED_GATE_RUN = 'npm run check'
const EXPECTED_GUARD_RUN = 'node scripts/release-guard.mjs "$PKG_VERSION"'
const EXPECTED_TAG = 'github.ref_name'
const TAG_SANITY_STEP = 'Tag/version sanity'
const SIDECAR_STEP = 'Write tgz sha256 sidecar'
const BLOCK_SCALAR_VALUE = /^[|>][+-]?\d*$/

/** `on.push.tags` and the documented manual-dispatch inputs. */
const EXPECTED_PUSH_TAGS = ['v*']
const EXPECTED_DISPATCH_INPUTS = [
  ['version', { required: 'true', type: 'string' }],
  ['dry_run', { required: 'false', default: 'false', type: 'boolean' }],
]

/** The publish step's `with:` surface (field -> pinned scalar). */
const EXPECTED_PUBLISH_WITH = [
  ['name', '@dsh-chamber/mcp v${{ env.PKG_VERSION }}'],
  ['prerelease', "${{ contains(env.PKG_VERSION, '-') }}"],
  ['body_path', '.smoke/release-notes.md'],
  ['fail_on_unmatched_files', 'true'],
]
const EXPECTED_PUBLISH_FILES = ['.smoke/verify/dist/*.tgz', '.smoke/verify/dist/*.tgz.sha256']
const ALLOWED_PUBLISH_WITH = new Set([
  'tag_name',
  ...EXPECTED_PUBLISH_WITH.map(([key]) => key),
  'files',
])

/** The Tag/version sanity block must keep these exact content lines. */
const TAG_SANITY_LINES = {
  pkg: 'pkg_ver=$(node -p "require(\'./package.json\').version")',
  input: 'tag_ver="$REQUESTED_VERSION"',
  ref: 'tag_ver="${GITHUB_REF_NAME#v}"',
  test: 'test "$pkg_ver" = "$tag_ver"',
  testBlock: 'test "$pkg_ver" = "$tag_ver" || {',
  env: 'echo "PKG_VERSION=$pkg_ver" >> "$GITHUB_ENV"',
}

/** The sha256 sidecar block is pinned command-for-command. */
const SIDECAR_LINES = [
  'cd .smoke/verify/dist',
  'sha256sum dsh-chamber-mcp-*.tgz > dsh-chamber-mcp-${{ env.PKG_VERSION }}.tgz.sha256',
  'cat dsh-chamber-mcp-${{ env.PKG_VERSION }}.tgz.sha256',
]

/** The only actions release.yml may use (each pinned to a 40-hex commit). */
const ALLOWED_USES = [
  /^actions\/checkout@[0-9a-f]{40}$/,
  /^actions\/setup-node@[0-9a-f]{40}$/,
  /^actions\/upload-artifact@[0-9a-f]{40}$/,
  /^softprops\/action-gh-release@[0-9a-f]{40}$/,
]

const ALLOWED_NODE_SCRIPTS = new Set([
  'scripts/verify-workflow-action-pins.mjs',
  'scripts/release-notes.mjs',
  'scripts/release-guard.mjs',
])
const NODE_PRINT_EXPRESSION = "require('./package.json').version"
const ALLOWED_COMMANDS = new Set(['sha256sum', 'cat', 'cd', 'test', '[', 'echo', 'exit'])
const SHELL_KEYWORDS = new Set(['if', 'then', 'else', 'fi', '{', '}'])
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

/** Quote/expression-aware inline-comment strip (a `#` in YAML scalar code). */
function stripInlineComments(text) {
  return String(text).split('\n').map(stripLineComment).join('\n')
}

/** Comment-stripped workflow text, shared with verify-workflow-action-pins.mjs. */
export function stripWorkflowComments(yamlText) {
  return stripInlineComments(typeof yamlText === 'string' ? yamlText : '')
}

function stripLineComment(line) {
  let quote = ''
  let expressions = 0
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quote === "'") {
      if (char === "'") {
        if (line[index + 1] === "'") {
          index += 1
          continue
        }
        quote = ''
      }
      continue
    }
    if (quote === '"') {
      if (char === '\\') {
        index += 1
        continue
      }
      if (char === '"') quote = ''
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (line.startsWith('${{', index)) {
      expressions += 1
      index += 2
      continue
    }
    if (expressions > 0 && line.startsWith('}}', index)) {
      expressions -= 1
      index += 1
      continue
    }
    if (char === '#' && expressions === 0 && (index === 0 || /[ \t]/.test(line[index - 1] ?? ''))) {
      return line.slice(0, index).replace(/[ \t]+$/, '')
    }
  }
  return line
}

function indentOf(line) {
  return /^[ \t]*/.exec(line)?.[0].length ?? 0
}

function yamlScalar(value) {
  const trimmed = String(value).trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) return trimmed.slice(1, -1)
  }
  return trimmed
}

/**
 * Parse indentation-delimited YAML mapping lines into a tree of
 * `{ value, lines, children }` nodes. `lines` keeps deeper non-key lines
 * (block-scalar content and sequence items) so trigger inputs, job permissions
 * and the publish `with:` mapping can be asserted without a YAML dependency.
 */
function parseMapping(lines) {
  const root = { value: '', lines: [], children: new Map() }
  const stack = [{ indent: -1, node: root }]
  for (const line of lines) {
    if (line.trim() === '') continue
    const indent = indentOf(line)
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop()
    const parent = stack[stack.length - 1]
    const current = parent.node
    const inBlockScalar = current.value !== '' && BLOCK_SCALAR_VALUE.test(current.value)
    if (!inBlockScalar && indent > parent.indent) {
      const match = /^[ \t]*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))[ \t]*:[ \t]*(.*)$/.exec(line)
      if (match !== null) {
        const node = { value: (match[4] ?? '').trim(), lines: [], children: new Map() }
        current.children.set(match[1] ?? match[2] ?? match[3] ?? '', node)
        stack.push({ indent, node })
        continue
      }
    }
    current.lines.push(line)
  }
  return root
}

/** Flow (`['v*']`) or block (`- 'v*'`) YAML string list; undefined when absent. */
function stringList(node) {
  if (node === undefined) return undefined
  if (node.value !== '') {
    const value = yamlScalar(node.value)
    if (value.startsWith('[') && value.endsWith(']')) {
      const inner = value.slice(1, -1).trim()
      if (inner === '') return []
      return inner.split(',').map((part) => yamlScalar(part.trim())).filter((part) => part !== '')
    }
    return [value]
  }
  return node.lines
    .map((line) => /^[ \t]*-[ \t]+(.*)$/.exec(line))
    .filter((match) => match !== null)
    .map((match) => yamlScalar((match[1] ?? '').trim()))
}

/** Trigger assertions: push tags [v*] and the manual-dispatch input schema. */
function onProblems(text) {
  const problems = []
  const on = parseMapping(text.split('\n')).children.get('on')
  if (on === undefined) {
    problems.push('release.yml: missing the on: trigger block')
    return problems
  }
  const push = on.children.get('push')
  const tags = stringList(push?.children.get('tags'))
  if (tags === undefined || tags.length !== EXPECTED_PUSH_TAGS.length || tags.some((tag, index) => tag !== EXPECTED_PUSH_TAGS[index])) {
    problems.push("release.yml: on.push.tags must be exactly ['v*'] (tag pushes drive releases)")
  }
  if (push?.children.has('branches')) {
    problems.push('release.yml: on.push must be tag-only (remove branches)')
  }
  const dispatch = on.children.get('workflow_dispatch')
  if (dispatch === undefined) {
    problems.push('release.yml: missing the workflow_dispatch trigger (manual release + dry-run)')
    return problems
  }
  const inputs = dispatch.children.get('inputs')
  if (inputs === undefined) {
    problems.push('release.yml: workflow_dispatch.inputs is missing')
    return problems
  }
  for (const [name, fields] of EXPECTED_DISPATCH_INPUTS) {
    const input = inputs.children.get(name)
    if (input === undefined) {
      problems.push('release.yml: workflow_dispatch.inputs.' + name + ' is missing')
      continue
    }
    for (const [field, expected] of Object.entries(fields)) {
      const attr = input.children.get(field)
      const actual = attr === undefined ? undefined : yamlScalar(attr.value)
      if (actual !== expected) {
        problems.push(
          'release.yml: workflow_dispatch.inputs.' + name + '.' + field + ' must be ' + expected
          + ' (found ' + (actual === undefined ? 'missing' : actual) + ')',
        )
      }
    }
  }
  return problems
}

/** The release job must carry the narrow write permission the release needs. */
function releaseJobProblems(jobs) {
  const problems = []
  const releaseJobs = jobs.filter((job) => job.name === 'release')
  if (releaseJobs.length !== 1) {
    problems.push('release.yml: expected exactly one "release" job (found ' + String(releaseJobs.length) + ')')
    return problems
  }
  const permissions = parseMapping(releaseJobs[0].lines).children.get('permissions')
  if (permissions === undefined) {
    problems.push('release.yml: the release job must declare permissions: contents: write')
    return problems
  }
  if (permissions.value !== '') {
    problems.push('release.yml: the release job permissions must be a mapping with contents: write')
    return problems
  }
  const contents = permissions.children.get('contents')
  if (contents === undefined || yamlScalar(contents.value) !== 'write') {
    problems.push('release.yml: the release job permissions.contents must be write (create the GitHub Release + attach assets)')
  }
  for (const key of permissions.children.keys()) {
    if (key !== 'contents') {
      problems.push('release.yml: the release job permissions.' + key + ' is not allowed (only contents: write)')
    }
  }
  return problems
}

/** Parse the workflow's `jobs:` mapping into `{ name, indent, lines }` blocks. */
function parseJobs(text) {
  const lines = text.split('\n')
  const jobsAt = lines.findIndex((line) => /^[ \t]*jobs[ \t]*:[ \t]*$/.test(line))
  if (jobsAt === -1) return []
  const jobsIndent = indentOf(lines[jobsAt] ?? '')
  const jobs = []
  let index = jobsAt + 1
  while (index < lines.length) {
    const line = lines[index] ?? ''
    if (line.trim() === '') {
      index += 1
      continue
    }
    if (indentOf(line) <= jobsIndent) break
    const key = /^([ \t]*)([A-Za-z0-9_.-]+)[ \t]*:[ \t]*$/.exec(line)
    if (key === null) {
      index += 1
      continue
    }
    const job = { name: yamlScalar(key[2] ?? ''), indent: (key[1] ?? '').length, lines: [] }
    index += 1
    while (index < lines.length) {
      const child = lines[index] ?? ''
      if (child.trim() === '') {
        job.lines.push(child)
        index += 1
        continue
      }
      if (indentOf(child) <= job.indent) break
      job.lines.push(child)
      index += 1
    }
    jobs.push(job)
  }
  return jobs
}

/** One `- key: value` step block (quoted keys and merge keys supported). */
function parseStep(block) {
  const first = /^([ \t]*)- (.*)$/.exec(block[0] ?? '')
  if (first === null) return undefined
  const leading = /^[ \t]*/.exec(first[2] ?? '')?.[0].length ?? 0
  const keyIndent = (first[1] ?? '').length + 2 + leading
  const attrs = []
  let current
  const add = (text) => {
    const match = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+)|(<<))[ \t]*:[ \t]*(.*)$/.exec(text)
    if (match === null) {
      current = undefined
      return
    }
    current = { key: match[1] ?? match[2] ?? match[3] ?? '<<', value: (match[5] ?? '').trim(), lines: [] }
    attrs.push(current)
  }
  add((first[2] ?? '').replace(/^[ \t]*/, ''))
  for (let index = 1; index < block.length; index += 1) {
    const line = block[index] ?? ''
    if (line.trim() === '') {
      if (current) current.lines.push('')
      continue
    }
    const indent = indentOf(line)
    if (indent === keyIndent) add(line.slice(keyIndent))
    else if (indent > keyIndent) {
      if (current) current.lines.push(line)
    } else current = undefined
  }
  return { attrs }
}

/** All step blocks of one job (steps at the job's child-key indentation). */
function parseJobSteps(job) {
  const lines = job.lines
  const significant = lines.filter((line) => line.trim() !== '')
  if (significant.length === 0) return { steps: [], reusableUses: false }
  const baseIndent = Math.min(...significant.map(indentOf))
  const reusableUses = significant.some((line) => indentOf(line) === baseIndent && /^[ \t]*uses[ \t]*:/.test(line))
  const stepsAt = lines.findIndex((line) => line.trim() !== '' && indentOf(line) === baseIndent && /^[ \t]*steps[ \t]*:[ \t]*$/.test(line))
  if (stepsAt === -1) return { steps: [], reusableUses }
  let itemIndent = Number.POSITIVE_INFINITY
  for (let index = stepsAt + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (line.trim() === '') continue
    const item = /^([ \t]*)- /.exec(line)
    if (item && (item[1] ?? '').length > baseIndent) {
      itemIndent = (item[1] ?? '').length
      break
    }
    if (indentOf(line) <= baseIndent) break
  }
  if (!Number.isFinite(itemIndent)) return { steps: [], reusableUses }
  const blocks = []
  let current
  for (let index = stepsAt + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (line.trim() === '') {
      if (current) current.push(line)
      continue
    }
    if (indentOf(line) < itemIndent) break
    const item = /^([ \t]*)- /.exec(line)
    if (item && (item[1] ?? '').length === itemIndent) {
      if (current) blocks.push(current)
      current = [line]
    } else if (current) current.push(line)
  }
  if (current) blocks.push(current)
  return { steps: blocks.map(parseStep).filter(Boolean), reusableUses }
}

function attribute(step, key) {
  return step.attrs.filter((attr) => attr.key === key)
}

function blockScalar(attr) {
  return BLOCK_SCALAR_VALUE.test(attr.value)
}

/** The executable text of a run attribute (a flow/block scalar alike). */
function runText(attr) {
  if (blockScalar(attr)) return attr.lines.join('\n')
  return yamlScalar(attr.value)
}

function stepName(step) {
  const names = attribute(step, 'name')
  return names.length === 1 ? yamlScalar(names[0].value) : undefined
}

function stepActions(step) {
  return attribute(step, 'uses')
    .map((attr) => yamlScalar(attr.value).split('@')[0] ?? '')
    .filter((action) => action !== '')
}

/** Remove balanced OUTER parentheses from an expression body. */
function stripOuterParens(text) {
  let value = text.trim()
  for (;;) {
    if (!(value.startsWith('(') && value.endsWith(')'))) return value
    let depth = 0
    let quote = ''
    let closesEarly = false
    for (let index = 0; index < value.length; index += 1) {
      const char = value[index]
      if (quote !== '') {
        if (char === quote) quote = ''
        continue
      }
      if (char === "'" || char === '"') {
        quote = char
        continue
      }
      if (char === '(') depth += 1
      else if (char === ')') {
        depth -= 1
        if (depth === 0 && index !== value.length - 1) {
          closesEarly = true
          break
        }
      }
    }
    if (closesEarly || depth !== 0) return value
    value = value.slice(1, -1).trim()
  }
}

/** Normalized body of a `${{ ... }}` expression; undefined when unwrapped. */
function expressionBody(value) {
  const match = /^\$\{\{([\s\S]*)\}\}$/.exec(String(value).trim())
  if (match === null) return undefined
  return stripOuterParens((match[1] ?? '')
    .replace(/"/g, "'")
    .replace(/\s+/g, ' ')
    .trim())
    .replace(/[ \t]*&&[ \t]*/g, ' && ')
    .replace(/[ \t]*==[ \t]*/g, ' == ')
    .replace(/[ \t]*![ \t]*/g, '!')
    .trim()
}

function conditionProblems(step, label, required) {
  const conditions = attribute(step, 'if')
  if (!required) {
    return conditions.length === 0 ? [] : ['release.yml: the ' + label + ' step must not set an if: condition']
  }
  if (conditions.length !== 1) {
    return ['release.yml: the ' + label + ' step must have exactly one if: condition']
  }
  if (expressionBody(yamlScalar(conditions[0].value)) !== EXPECTED_CONDITION) {
    return ['release.yml: the ' + label + ' step if: must be exactly $' + '{{ ' + EXPECTED_CONDITION + ' }}']
  }
  return []
}

function canonicalCommand(attr) {
  return yamlScalar(attr.value).replace(/'/g, '"').replace(/[ \t]+/g, ' ').trim()
}

/** Publish `with:` fields are pinned; an unknown key can silently change release semantics. */
function publishWithProblems(step) {
  const withs = attribute(step, 'with')
  if (withs.length !== 1 || withs[0].value !== '') {
    return ['release.yml: the publish step must define a single block with: mapping']
  }
  const entries = parseMapping(withs[0].lines).children
  const problems = []
  for (const [key, expected] of EXPECTED_PUBLISH_WITH) {
    const attr = entries.get(key)
    const actual = attr === undefined ? undefined : yamlScalar(attr.value)
    if (actual !== expected) {
      problems.push(
        'release.yml: the publish step with.' + key + ' must be ' + expected
        + ' (found ' + (actual === undefined ? 'missing' : actual) + ')',
      )
    }
  }
  const tag = entries.get('tag_name')
  if (tag === undefined || expressionBody(yamlScalar(tag.value)) !== EXPECTED_TAG) {
    problems.push('release.yml: the publish step must set with.tag_name: $' + '{{ ' + EXPECTED_TAG + ' }}')
  }
  const files = entries.get('files')
  const fileLines = files !== undefined && BLOCK_SCALAR_VALUE.test(files.value)
    ? files.lines.map((line) => line.trim()).filter((line) => line !== '')
    : undefined
  if (fileLines === undefined || fileLines.length !== EXPECTED_PUBLISH_FILES.length
      || fileLines.some((line, index) => line !== EXPECTED_PUBLISH_FILES[index])) {
    problems.push('release.yml: the publish step with.files must be exactly the packed tgz + .tgz.sha256 list')
  }
  for (const key of entries.keys()) {
    if (!ALLOWED_PUBLISH_WITH.has(key)) {
      problems.push('release.yml: the publish step has an unexpected with key: ' + key)
    }
  }
  return problems
}

/** Split a shell script on unquoted separators, keeping quoted text intact. */
function splitShell(script) {
  const parts = []
  let current = ''
  let quote = ''
  for (let index = 0; index < script.length; index += 1) {
    const char = script[index]
    if (quote !== '') {
      if (char === quote) quote = ''
      current += char
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      current += char
      continue
    }
    if (char === '\\') {
      current += char + (script[index + 1] ?? '')
      index += 1
      continue
    }
    if (script.startsWith('&&', index) || script.startsWith('||', index)) {
      parts.push(current)
      current = ''
      index += 1
      continue
    }
    if (char === ';' || char === '|' || char === '&' || char === '\n') {
      parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  parts.push(current)
  return parts
}

function shellWords(segment) {
  const words = []
  let current = ''
  let quote = ''
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index]
    if (quote !== '') {
      if (char === quote) quote = ''
      else current += char
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (char === '\\') {
      current += segment[index + 1] ?? ''
      index += 1
      continue
    }
    if (char === ' ' || char === '\t') {
      if (current !== '') {
        words.push(current)
        current = ''
      }
      continue
    }
    current += char
  }
  if (current !== '') words.push(current)
  return words
}

/** Pull `$(...)` substitutions out (they still execute). */
function extractSubstitutions(script) {
  const subs = []
  let stripped = ''
  let quote = ''
  for (let index = 0; index < script.length; index += 1) {
    const char = script[index]
    if (quote === "'") {
      if (char === "'") quote = ''
      stripped += char
      continue
    }
    if (quote === '"') {
      if (char === '"') {
        quote = ''
        stripped += char
        continue
      }
    } else if (char === "'" || char === '"') {
      quote = char
      stripped += char
      continue
    }
    if (char === '$' && script[index + 1] === '(') {
      const start = index + 2
      let depth = 1
      let innerQuote = ''
      let cursor = start
      for (; cursor < script.length; cursor += 1) {
        const inner = script[cursor]
        if (innerQuote !== '') {
          if (inner === innerQuote) innerQuote = ''
          continue
        }
        if (inner === "'" || inner === '"') {
          innerQuote = inner
          continue
        }
        if (inner === '(') depth += 1
        else if (inner === ')') {
          depth -= 1
          if (depth === 0) break
        }
      }
      if (depth !== 0) {
        stripped += script.slice(index)
        break
      }
      subs.push(script.slice(start, cursor))
      index = cursor
      continue
    }
    stripped += char
  }
  return { stripped, subs }
}

/** `$GITHUB_ENV` is only allowed as the one PKG_VERSION append (handled separately). */
function isGithubEnvTarget(target) {
  return target === '$GITHUB_ENV'
}

/** Collapse `./`/`//` and reject `..`; undefined when the path escapes. */
function normalizeRelativePath(path) {
  const parts = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') return undefined
    parts.push(part)
  }
  return parts.join('/')
}

/** Only the sha256 sidecar step may write `.smoke/verify/dist/**`. */
function resolveSidecarTarget(target, cwd) {
  if (target === '' || target.startsWith('/') || target.startsWith('~')) return undefined
  const base = cwd === '' ? '' : cwd.replace(/\/+$/, '')
  const normalized = normalizeRelativePath(base === '' ? target : base + '/' + target)
  return normalized !== undefined && normalized.startsWith('.smoke/verify/dist/') ? normalized : undefined
}

/** Redirections in one shell segment (quote-aware, `2>&1` fd-dups ignored). */
function redirectionsIn(segment) {
  const found = []
  let quote = ''
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index]
    if (quote !== '') {
      if (char === quote) quote = ''
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (char !== '>') continue
    const start = index
    let operator = '>'
    let cursor = index + 1
    if (segment[cursor] === '>') {
      operator = '>>'
      cursor += 1
    }
    if (segment[cursor] === '|') cursor += 1
    while (cursor < segment.length && (segment[cursor] === ' ' || segment[cursor] === '\t')) cursor += 1
    let target = ''
    let targetQuote = ''
    let expression = 0
    let end = cursor
    for (; end < segment.length; end += 1) {
      const current = segment[end]
      if (targetQuote !== '') {
        if (current === targetQuote) targetQuote = ''
        else target += current
        continue
      }
      if (current === "'" || current === '"') {
        targetQuote = current
        continue
      }
      if (current === '$' && segment[end + 1] === '{' && segment[end + 2] === '{') {
        expression += 1
        target += '${{'
        end += 2
        continue
      }
      if (expression > 0 && current === '}' && segment[end + 1] === '}') {
        expression -= 1
        target += '}}'
        end += 1
        continue
      }
      if (expression === 0 && /[ \t;&|<>]/.test(current)) break
      target += current
    }
    found.push({ operator, target, start, end })
    index = Math.max(index, end - 1)
  }
  return found
}

function redirectionProblems(redirection, context) {
  const target = redirection.target
  if (isGithubEnvTarget(target)) {
    const allowed = redirection.operator === '>>'
      && context.label === TAG_SANITY_STEP
      && context.command === 'echo'
      && (context.args[0] ?? '') === 'PKG_VERSION=$pkg_ver'
    return allowed ? [] : ['release.yml: step "' + context.label + '" may only append PKG_VERSION= to $GITHUB_ENV from the Tag/version sanity step']
  }
  if (target === '/dev/null') return []
  if (context.label === SIDECAR_STEP && resolveSidecarTarget(target, context.cwd) !== undefined) return []
  return ['release.yml: step "' + context.label + '" writes to a path outside the release allowlist: ' + (target === '' ? '<empty>' : target)]
}

function commandIssue(command, args) {
  if (command === 'node') {
    if (args[0] === '-p') {
      return args.slice(1).join(' ') === NODE_PRINT_EXPRESSION ? undefined : 'node -p expression is not allowlisted'
    }
    return ALLOWED_NODE_SCRIPTS.has(args[0] ?? '') ? undefined : 'node script is not allowlisted'
  }
  if (command === 'npm') {
    if (args[0] === 'ci') return undefined
    if (args[0] === 'run' && args[1] === 'check' && args.length === 2) return undefined
    if (args[0] === 'publish') return 'npm publish is disabled in release.yml (releases ship the packed tgz asset)'
    return 'npm subcommand is not allowlisted'
  }
  if (command === 'git') {
    return args.join(' ') === 'diff --exit-code -- package-lock.json' ? undefined : 'git command is not allowlisted'
  }
  return ALLOWED_COMMANDS.has(command) ? undefined : 'command is not allowlisted'
}

/** Command-position and redirection validation of one run: scalar. */
function runProblems(script, label, startCwd = '') {
  const problems = []
  if (script.includes('`')) {
    problems.push('release.yml: step "' + label + '" uses backtick command substitution, which is not audited')
  }
  const { stripped, subs } = extractSubstitutions(script)
  for (const sub of subs) problems.push(...runProblems(sub, label, startCwd))
  let cwd = startCwd
  for (const segment of splitShell(stripped)) {
    const redirections = redirectionsIn(segment)
    let cleaned = segment
    for (const redirection of [...redirections].reverse()) {
      cleaned = cleaned.slice(0, redirection.start) + ' ' + cleaned.slice(redirection.end)
    }
    const words = shellWords(cleaned)
    let index = 0
    while (index < words.length) {
      const word = words[index] ?? ''
      if (word === '' || SHELL_KEYWORDS.has(word) || ASSIGNMENT.test(word)) {
        index += 1
        continue
      }
      break
    }
    if (index >= words.length) {
      for (const redirection of redirections) {
        problems.push(...redirectionProblems(redirection, { label, cwd, command: '', args: [] }))
      }
      continue
    }
    const command = words[index] ?? ''
    const args = words.slice(index + 1)
    const issue = commandIssue(command, args)
    if (issue !== undefined) {
      problems.push('release.yml: step "' + label + '" runs a command outside the release allowlist: ' + [command, ...args].join(' ') + ' (' + issue + ')')
    }
    for (const redirection of redirections) {
      problems.push(...redirectionProblems(redirection, { label, cwd, command, args }))
    }
    if (command === 'cd') {
      const target = args[0] ?? ''
      const normalized = normalizeRelativePath(target)
      if (label === SIDECAR_STEP && normalized === '.smoke/verify/dist') cwd = normalized
      else problems.push('release.yml: step "' + label + '" cd target is outside .smoke/verify/dist: ' + target)
    }
  }
  return problems
}

function usesProblems(step, label) {
  const problems = []
  for (const attr of attribute(step, 'uses')) {
    const value = yamlScalar(attr.value)
    if (!ALLOWED_USES.some((pattern) => pattern.test(value))) {
      problems.push('release.yml: step "' + label + '" uses an action outside the release allowlist: ' + value)
    }
  }
  return problems
}

/** Trim/collapse one block-scalar line for exact comparison. */
function normalizeRunLine(line) {
  return line.trim().replace(/[ \t]+/g, ' ')
}

/** Exactly the non-empty lines of the step's single block-scalar run. */
function exactRunLines(step) {
  const runs = attribute(step, 'run')
  if (runs.length !== 1 || !blockScalar(runs[0])) return undefined
  return runs[0].lines.map(normalizeRunLine).filter((line) => line !== '')
}

function countLine(lines, expected) {
  return lines.filter((line) => line === expected).length
}

/** The tag step must bind pkg_ver/tag_ver to the version check exactly once. */
function tagSanityProblems(step) {
  const lines = exactRunLines(step)
  if (lines === undefined) return ['release.yml: the Tag/version sanity step must be one block-scalar run: with the exact version check']
  const problems = []
  const requireOnce = (expected, label) => {
    const count = countLine(lines, expected)
    if (count !== 1) problems.push('release.yml: the Tag/version sanity step must contain exactly one ' + label + ' line (found ' + String(count) + ')')
  }
  requireOnce(TAG_SANITY_LINES.pkg, 'pkg_ver=$(node -p ...)')
  const env = attribute(step, 'env')
  if (env.length !== 1 || env[0].value !== '' ||
      env[0].lines.join('\n').trim() !== 'REQUESTED_VERSION: ${{ inputs.version }}' ||
      lines.some(line => line.includes('${{'))) {
    problems.push('release.yml: Tag/version sanity must pass inputs.version through REQUESTED_VERSION in env')
  }
  requireOnce(TAG_SANITY_LINES.input, TAG_SANITY_LINES.input)
  requireOnce('if [ "$GITHUB_EVENT_NAME" = "workflow_dispatch" ]; then', 'workflow_dispatch check')
  requireOnce(TAG_SANITY_LINES.ref, 'tag_ver="${GITHUB_REF_NAME#v}"')
  const tests = countLine(lines, TAG_SANITY_LINES.test) + countLine(lines, TAG_SANITY_LINES.testBlock)
  if (tests !== 1) problems.push('release.yml: the Tag/version sanity step must contain exactly one test "$pkg_ver" = "$tag_ver" line (found ' + String(tests) + ')')
  requireOnce(TAG_SANITY_LINES.env, 'echo "PKG_VERSION=$pkg_ver" >> "$GITHUB_ENV"')
  const envAppends = lines.filter((line) => line.includes('$GITHUB_ENV') && line.includes('>')).length
  if (envAppends !== 1) problems.push('release.yml: the Tag/version sanity step must write $GITHUB_ENV exactly once (found ' + String(envAppends) + ')')
  return problems
}

/** The sidecar block is pinned to its exact cd/sha256sum/cat lines. */
function sidecarProblems(step) {
  const lines = exactRunLines(step)
  if (lines === undefined) return ['release.yml: the sha256 sidecar step must be one block-scalar run: with the pinned commands']
  if (lines.length !== SIDECAR_LINES.length || SIDECAR_LINES.some((line, index) => lines[index] !== line)) {
    return ['release.yml: the sha256 sidecar step must be exactly the pinned cd/sha256sum/cat lines']
  }
  return []
}

function stepPolicyProblems(step, name) {
  const problems = []
  const runs = attribute(step, 'run')
  const uses = attribute(step, 'uses')
  const continueErrors = attribute(step, 'continue-on-error')
  const shells = attribute(step, 'shell')
  const isGate = /^Full gate\b/.test(name)
  const isRefuse = name === REFUSE_NAME
  const isPublish = stepActions(step).includes(PUBLISH_ACTION)

  if (runs.length + uses.length === 0) problems.push('release.yml: step "' + name + '" has neither run: nor uses:')
  if (runs.length > 0 && uses.length > 0) problems.push('release.yml: step "' + name + '" must not define both run: and uses:')
  for (const broken of continueErrors) {
    if (yamlScalar(broken.value) !== 'false') problems.push('release.yml: step "' + name + '" may only set continue-on-error: false')
  }
  for (const shell of shells) {
    if (yamlScalar(shell.value) !== 'bash') problems.push('release.yml: step "' + name + '" may only set shell: bash')
  }
  if (name === TAG_SANITY_STEP) problems.push(...tagSanityProblems(step))
  else if (name === SIDECAR_STEP) problems.push(...sidecarProblems(step))

  if (isRefuse || isPublish) problems.push(...conditionProblems(step, name, true))
  else problems.push(...conditionProblems(step, name, false))

  if (isGate) {
    if (uses.length > 0) problems.push('release.yml: the Full gate step must not use an action')
    if (runs.length !== 1) problems.push('release.yml: the Full gate step must have exactly one run: command')
    else if (blockScalar(runs[0])) problems.push('release.yml: the Full gate step must not use a block scalar for run:')
    else if (canonicalCommand(runs[0]) !== EXPECTED_GATE_RUN) problems.push('release.yml: the Full gate step run: must be exactly ' + EXPECTED_GATE_RUN)
  } else if (isRefuse) {
    if (uses.length > 0) problems.push('release.yml: the refuse step must run the guard command, not a uses: action')
    if (runs.length !== 1) problems.push('release.yml: the refuse step must have exactly one run: command')
    else if (blockScalar(runs[0])) problems.push('release.yml: the refuse step must not use a block scalar for run:')
    else if (canonicalCommand(runs[0]) !== EXPECTED_GUARD_RUN) problems.push('release.yml: the refuse step run: must be exactly ' + EXPECTED_GUARD_RUN)
  } else if (isPublish) {
    if (runs.length > 0) problems.push('release.yml: the publish step must not also define a run: command')
    if (uses.length !== 1 || !/^softprops\/action-gh-release@[0-9a-f]{40}$/.test(yamlScalar(uses[0]?.value ?? ''))) {
      problems.push('release.yml: the publish step uses: must be exactly softprops/action-gh-release@<40-hex sha>')
    }
    problems.push(...publishWithProblems(step))
  }

  problems.push(...usesProblems(step, name))
  for (const run of runs) problems.push(...runProblems(runText(run), name))
  return problems
}

/**
 * All structural release-workflow problems; an empty array means the gate may
 * pass. The caller prints the strings and exits non-zero.
 *
 * @param {string} yamlText raw release.yml bytes
 * @returns {string[]}
 */
export function checkReleaseWorkflow(yamlText) {
  const problems = []
  const text = stripWorkflowComments(yamlText)

  if (!/concurrency:[ \t]*\n[ \t]*group:[ \t]*release-publish\b/.test(text)) {
    problems.push('release.yml: missing concurrency.group: release-publish')
  }
  if (!/cancel-in-progress:[ \t]*false\b/.test(text)) {
    problems.push('release.yml: concurrency.cancel-in-progress must be false')
  }
  problems.push(...onProblems(text))

  const steps = []
  const jobs = parseJobs(text)
  problems.push(...releaseJobProblems(jobs))
  for (const job of jobs) {
    const parsed = parseJobSteps(job)
    if (parsed.reusableUses) {
      problems.push('release.yml: job "' + job.name + '" is a reusable workflow (uses:); its release mutations cannot be audited')
    }
    for (const step of parsed.steps) {
      step.job = job.name
      step.index = steps.length
      steps.push(step)
    }
  }
  if (steps.length === 0) {
    problems.push('release.yml: no job steps found (expected block-style steps under jobs:)')
    return problems
  }

  for (const step of steps) {
    const keys = new Set()
    for (const attr of step.attrs) {
      if (attr.key === '<<') {
        problems.push('release.yml: step "' + (stepName(step) ?? '<unnamed>') + '" uses a YAML merge key (<<); it cannot be audited')
        continue
      }
      if (keys.has(attr.key)) {
        problems.push('release.yml: step "' + (stepName(step) ?? '<unnamed>') + '" repeats the "' + attr.key + ':" key')
      }
      keys.add(attr.key)
    }
  }

  const gateSteps = steps.filter((step) => /^Full gate\b/.test(stepName(step) ?? ''))
  let envAppends = 0
  let envAppendsInTagSanity = 0
  for (const step of steps) {
    const name = stepName(step) ?? ''
    for (const run of attribute(step, 'run')) {
      for (const line of runText(run).split('\n')) {
        for (const redirection of redirectionsIn(line)) {
          if (!isGithubEnvTarget(redirection.target)) continue
          envAppends += 1
          if (name === TAG_SANITY_STEP) envAppendsInTagSanity += 1
        }
      }
    }
  }
  if (envAppends !== 1 || envAppendsInTagSanity !== 1) {
    problems.push('release.yml: exactly one $GITHUB_ENV append is allowed (the PKG_VERSION= line in Tag/version sanity)')
  }

  if (gateSteps.length !== 1) {
    problems.push('release.yml: expected exactly one "Full gate" step (rename detected)')
  }
  const refuseSteps = steps.filter((step) => stepName(step) === REFUSE_NAME)
  if (refuseSteps.length !== 1) {
    problems.push('release.yml: missing/duplicated the "Refuse re-publishing an existing release (fail closed)" step (softprops silently updates existing releases)')
  }
  const publishSteps = steps.filter((step) => stepActions(step).includes(PUBLISH_ACTION))
  if (publishSteps.length !== 1) {
    problems.push('release.yml: expected exactly one softprops/action-gh-release publish step (found ' + String(publishSteps.length) + ')')
  }

  for (const step of steps) {
    problems.push(...stepPolicyProblems(step, stepName(step) ?? '<unnamed>'))
  }

  const refuseStep = refuseSteps.length === 1 ? refuseSteps[0] : undefined
  const publishStep = publishSteps.length === 1 ? publishSteps[0] : undefined
  if (gateSteps.length === 1 && refuseStep && publishStep) {
    const sameJob = gateSteps[0].job
    if (refuseStep.job !== sameJob || publishStep.job !== sameJob) {
      problems.push('release.yml: the Full gate, refuse and publish steps must be in the SAME job (a split job needs an explicit needs: chain and is not audited)')
    }
    if (!(gateSteps[0].index < refuseStep.index)) {
      problems.push('release.yml: the refuse step must come AFTER the full gate')
    }
    if (!(refuseStep.index < publishStep.index)) {
      problems.push('release.yml: the refuse step must come BEFORE the publish step')
    }
  }

  return problems
}
