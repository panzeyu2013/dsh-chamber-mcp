// The same entry points serve local runs, CI and the release gate. Every
// subprocess runs in the supervisor's group and shares a single scratch root.
import { spawn } from 'node:child_process'
import { cpSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism, constants, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inheritsTestRam, runInTestRam } from './lib/test-ram.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const vitest = 'node_modules/vitest/vitest.mjs'
const tsc = 'node_modules/typescript/bin/tsc'
const modes = {
  static: ['workflows'],
  typecheck: ['source', 'specs'],
  test: ['test'],
  tests: ['coverage'],
  watch: ['watch'],
  package: ['package'],
  smoke: ['smoke'],
  full: ['workflows', 'package', 'coverage', 'source', 'specs'],
}

export function optionsFor(argv, env = process.env) {
  const [mode, ...flags] = argv
  if (!Object.hasOwn(modes, mode)) throw new Error('expected a mode: ' + Object.keys(modes).join(', '))
  let jobs = env.DSH_TEST_JOBS ?? Math.min(14, availableParallelism())
  const options = { mode, list: false, profile: false, keepGoing: false, filters: [] }
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i]
    if (flag === '--list') options.list = true
    else if (flag === '--profile') options.profile = true
    else if (flag === '--continue') options.keepGoing = true
    else if (flag === '--jobs') jobs = flags[++i]
    else if (flag.startsWith('--jobs=')) jobs = flag.slice(7)
    else if (['test', 'tests', 'watch'].includes(mode)) options.filters.push(flag)
    else throw new Error('unexpected argument for ' + mode + ': ' + flag)
  }
  if (!/^[1-9]\d*$/.test(jobs) || !Number.isSafeInteger(Number(jobs))) {
    throw new Error('--jobs / DSH_TEST_JOBS must be a positive integer')
  }
  return { ...options, jobs: Number(jobs) }
}

export function planFor({ mode, filters, jobs }) {
  // Coverage is the longest serial task. On a small runner leave one slot
  // for builds and type checks. A larger machine can run all three alongside it.
  const reserved = Math.min(3, Math.max(1, Math.floor(jobs / 4)))
  const workers = mode === 'full' ? Math.max(1, jobs - reserved) : jobs
  const steps = {
    workflows: ['scripts/verify-workflow-action-pins.mjs'],
    source: [tsc, '--noEmit', '-p', 'tsconfig.json'],
    specs: [tsc, '--noEmit', '-p', 'tsconfig.tests.json'],
    package: ['scripts/verify-package.mjs'],
    smoke: ['scripts/smoke/run.mjs'],
    coverage: [vitest, 'run', '--coverage', ...filters],
    test: [vitest, 'run', ...filters],
    watch: [vitest, 'watch', ...filters],
  }
  return modes[mode].map(name => ({
    name, args: steps[name], slots: steps[name][0] === vitest ? workers : 1,
  }))
}

// Independent of Vitest discovery so a narrowed include/exclude cannot silently
// drop a suite. Only unfiltered runs can require the complete file set.
function testFiles() {
  return globSync('{tests,src,scripts}/**/*.{spec,test}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}', { cwd: root }).sort()
}

export function assertExecuted(files, expected = testFiles()) {
  if (expected.length === 0) throw new Error('No test files found')
  const passed = new Set(files.filter(file => file.assertionResults.some(test => test.status === 'passed'))
    .map(file => relative(root, file.name)))
  const missing = expected.filter(file => !passed.has(file))
  if (missing.length) throw new Error('No passing tests executed in ' + missing.join(', '))
}

async function execute(step, profile, complete) {
  const started = performance.now()
  const { name, args, slots } = step
  const env = { ...process.env }
  const runsVitest = args[0] === vitest
  const reports = runsVitest && args.includes('--coverage') && !args.some(arg => arg.startsWith('--coverage.reportsDirectory'))
  const output = join(root, '.coverage')
  let scratch
  if (runsVitest) {
    delete env.DSH_VITEST_REPORTS
    scratch = mkdtempSync(join(tmpdir(), 'vitest-'))
    env.DSH_TEST_JOBS = String(slots)
    env.DSH_VITEST_CACHE = join(scratch, 'cache')
    if (reports) {
      env.DSH_VITEST_REPORTS = join(scratch, 'coverage')
      rmSync(join(output, 'coverage-summary.json'), { force: true })
    }
  }
  const timings = runsVitest && (complete || profile) && name !== 'watch' ? join(scratch, 'timings.json') : undefined
  const command = timings ? [...args, '--reporter=default', '--reporter=json', '--outputFile.json=' + timings] : args
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, command, { cwd: root, env, stdio: 'inherit' })
    child.once('error', reject)
    child.once('exit', (status, signal) => resolve(status ?? 128 + (constants.signals[signal] ?? 0)))
  })
  if (reports && existsSync(env.DSH_VITEST_REPORTS)) {
    // V8 writes many intermediate files in .tmp. Only final reports survive.
    cpSync(env.DSH_VITEST_REPORTS, output, { recursive: true, filter: path => !path.split(/[\\/]/).at(-1).startsWith('.tmp') })
  }
  if (complete && reports && code === 0 && !existsSync(join(output, 'coverage-summary.json'))) {
    throw new Error('Vitest did not produce the coverage summary')
  }
  const durationMs = Math.round(performance.now() - started)
  const result = { name, code, durationMs, slots }
  if (timings && (code === 0 || existsSync(timings))) {
    const report = JSON.parse(readFileSync(timings, 'utf8'))
    if (complete && code === 0) assertExecuted(report.testResults)
    if (profile) result.files = report.testResults.map(file => ({
      file: relative(root, file.name), durationMs: Math.round(file.endTime - file.startTime),
      cases: file.assertionResults.length,
    })).sort((a, b) => b.durationMs - a.durationMs)
  }
  console.error(`[check] ${name} ${code === 0 ? 'PASS' : 'FAIL'} (${durationMs} ms)`)
  return result
}

export async function runPlan(plan, options, run = execute) {
  if (!plan.length || plan.some(step => !Number.isInteger(step.slots) || step.slots < 1 || step.slots > options.jobs)) {
    throw new Error('Invalid or empty check plan for the job limit')
  }
  const started = performance.now()
  const results = []
  const active = new Set()
  let free = options.jobs
  let failed = false
  for (const step of plan) {
    while (free < step.slots) await Promise.race(active)
    if (failed && !options.keepGoing) break
    free -= step.slots
    const task = Promise.resolve().then(() => run(step, options.profile, options.filters.length === 0)).catch(error => {
      console.error('[check] ' + step.name, error)
      return { name: step.name, code: 1 }
    }).then(result => {
      failed ||= result.code !== 0
      results.push(result)
      active.delete(task)
      free += step.slots
    })
    active.add(task)
  }
  await Promise.all(active)
  return { mode: options.mode, jobs: options.jobs, durationMs: Math.round(performance.now() - started), results }
}

async function main() {
  const options = optionsFor(process.argv.slice(2))
  const plan = planFor(options)
  if (options.list) {
    for (const step of plan) console.log(`${step.name} [${step.slots}] node ${step.args.join(' ')}`)
    if (!options.filters.length && plan.some(step => step.args[0] === vitest)) {
      const files = testFiles()
      console.log(`[check] ${files.length} expected test files`)
      for (const file of files) console.log('  ' + file)
    }
    return 0
  }
  if (!inheritsTestRam()) return runInTestRam(process.execPath, process.argv.slice(1))
  const report = await runPlan(plan, options)
  if (options.profile) {
    const directory = join(root, '.scratch', 'check-profiles')
    mkdirSync(directory, { recursive: true })
    const path = join(directory, `${options.mode}-${Date.now()}-${process.pid}.json`)
    writeFileSync(path, JSON.stringify(report, null, 2) + '\n')
    console.log('[check] profile ' + relative(root, path))
    for (const file of report.results.flatMap(result => result.files ?? []).slice(0, 5)) {
      console.log(`[check] ${file.durationMs} ms  ${file.file}`)
    }
  }
  console.error(`[check] ${report.mode} finished in ${report.durationMs} ms (jobs=${options.jobs})`)
  return report.results.find(result => result.code !== 0)?.code ?? 0
}

if (import.meta.main) {
  try {
    process.exitCode = await main()
  } catch (error) {
    console.error('[check] ' + error.message)
    process.exitCode = 1
  }
}
