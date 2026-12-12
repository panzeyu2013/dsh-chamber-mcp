import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { assertDshGeneration } from '../../scripts/lib/dsh-generation.mjs'
import { assertExecuted, optionsFor, planFor, runPlan } from '../../scripts/run-checks.mjs'

describe('shared test entry', () => {
  it('requires the MCP client and catches nested dsh drift in either lock', () => {
    const packages = {
      'node_modules/@deepseek-ai/dsh-mcp-client': { version: '1.0.0' },
      'node_modules/@deepseek-ai/cordis': { version: '4.0.0' },
    }
    expect(() => assertDshGeneration({}, '1.0.0')).toThrow(/MCP client/)
    expect(() => assertDshGeneration(packages, '1.0.0')).not.toThrow()
    packages['node_modules/other/node_modules/@deepseek-ai/dsh-tools'] = { version: '1.0.1' }
    expect(() => assertDshGeneration(packages, '1.0.0')).toThrow(/dsh-tools resolves to 1.0.1/)
  })

  it('keeps local, CI and release checks on the same complete plan', () => {
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'))
    expect(scripts.check).toBe('node scripts/run-checks.mjs full')
    expect(scripts['check:full']).toBe(scripts.check)
    for (const workflow of ['ci', 'release']) {
      expect(readFileSync('.github/workflows/' + workflow + '.yml', 'utf8'))
        .toMatch(/^ +run: npm run check(?: -- --profile)?$/m)
    }
    const steps = planFor(optionsFor(['full'], {}))
    expect(steps.map(step => step.name).sort()).toEqual(['coverage', 'package', 'source', 'specs', 'workflows'])
    expect(steps.find(step => step.name === 'coverage').args).toContain('--coverage')
    expect(steps.flatMap(step => step.args)).toContain('tsconfig.tests.json')
    expect(steps.flatMap(step => step.args)).toContain('tsconfig.json')
  })

  it('forwards Vitest filters and shards, with CLI jobs taking precedence over the environment', () => {
    const filters = ['tests/host', '--shard=1/3', '-t', 'teardown']
    const env = { DSH_TEST_JOBS: '3' }
    const options = optionsFor(['test', '--jobs', '2', '--profile', ...filters], env)
    expect(planFor(options)[0]).toEqual({ name: 'test', slots: 2, args: ['node_modules/vitest/vitest.mjs', 'run', ...filters] })
    expect(options.profile).toBe(true)
    expect(optionsFor(['test'], env).jobs).toBe(3)
    expect(optionsFor(['test'], {}).jobs).toBeLessThanOrEqual(14)
    expect(optionsFor(['test', '--jobs=1'], env).jobs).toBe(1)
  })

  it.each([['__proto__'], ['full', '--shard=1/2'], ['test', '--jobs'], ['tests', '--jobs=0'], ['typecheck', '--jobs=1.5']])(
    'rejects invalid mode or options %s %s', (...args) => {
      expect(() => optionsFor(args, {})).toThrow()
    },
  )

  it.each([1, 2, 4, 14])('shares a budget of %i across the build, type checks and Vitest forks', async jobs => {
    const options = optionsFor(['full', '--jobs=' + jobs], {})
    const plan = planFor(options)
    let used = 0
    let peak = 0
    const report = await runPlan(plan, options, async ({ name, slots }) => {
      used += slots
      peak = Math.max(peak, used)
      await nextTurn()
      used -= slots
      return { name, code: 0 }
    })
    expect(peak).toBe(jobs)
    expect(used).toBe(0)
    expect(report.results).toHaveLength(plan.length)
  })

  it('rejects an empty plan and a step that could never acquire its budget', async () => {
    const options = optionsFor(['test', '--jobs=1'], {})
    await expect(runPlan([], options)).rejects.toThrow(/plan/)
    await expect(runPlan([{ name: 'oversize', slots: 2 }], options)).rejects.toThrow(/plan/)
  })

  it.each([false, true])('retains failure and stops scheduling unless --continue is set (%s)', async keepGoing => {
    const options = optionsFor(['typecheck', '--jobs=1', ...(keepGoing ? ['--continue'] : [])], {})
    const report = await runPlan(planFor(options), options, async ({ name }) => ({ name, code: name === 'source' ? 7 : 0 }))
    expect(report.results.map(step => step.code)).toEqual(keepGoing ? [7, 0] : [7])
  })

  it('fails on a missing, empty or entirely skipped spec, even with a successful Vitest exit', () => {
    const name = 'a.spec.ts'
    const result = (...states) => ({ name: resolve(name), assertionResults: states.map(status => ({ status })) })
    expect(() => assertExecuted([], [])).toThrow(/No test files/)
    expect(() => assertExecuted([], [name])).toThrow(name)
    expect(() => assertExecuted([result()], [name])).toThrow(name)
    expect(() => assertExecuted([result('pending')], [name])).toThrow(name)
    expect(() => assertExecuted([result('passed', 'pending')], [name])).not.toThrow()
  })
})
