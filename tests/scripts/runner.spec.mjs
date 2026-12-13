import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statfsSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { assertDshGeneration } from '../../scripts/lib/dsh-generation.mjs'
import { inheritsTestRam, macRam, openTestRam, removeOwnedScratch, runInTestRam } from '../../scripts/lib/test-ram.mjs'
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

const supervisor = 'scripts/lib/test-ram.mjs'
const temporary = []
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ram-test-'))
  temporary.push(root)
  return root
}

afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('test filesystem and process lifetime', () => {
  it('validates an inherited marker and rejects an unrelated temp directory or stale token', () => {
    const root = fixture()
    const token = 'a'.repeat(32)
    vi.stubEnv('DSH_TEST_RAM_ROOT', root)
    vi.stubEnv('DSH_TEST_RAM_TOKEN', token)
    vi.stubEnv('TMPDIR', root)
    expect(inheritsTestRam()).toBe(false)
    writeFileSync(join(root, '.chamber-mcp-test'), token)
    expect(inheritsTestRam()).toBe(true)
    vi.stubEnv('TMPDIR', root + '-other')
    expect(inheritsTestRam()).toBe(false)
    vi.stubEnv('TMPDIR', root)
    vi.stubEnv('DSH_TEST_RAM_TOKEN', 'b'.repeat(32))
    expect(inheritsTestRam()).toBe(false)
  })

  it('refuses an unknown mode instead of silently writing to disk', () => {
    vi.stubEnv('DSH_TEST_RAM', 'maybe')
    expect(openTestRam).toThrow(/DSH_TEST_RAM/)
  })

  it.runIf(process.platform === 'linux')('requires a real tmpfs by default', () => {
    vi.stubEnv('DSH_TEST_RAM', undefined)
    vi.stubEnv('DSH_TEST_RAM_DIR', join(fixture(), 'missing'))
    expect(openTestRam).toThrow(/tmpfs/)
    if (statfsSync(tmpdir()).type !== 0x01021994) {
      vi.stubEnv('DSH_TEST_RAM_DIR', tmpdir())
      expect(openTestRam).toThrow(/tmpfs/)
      return
    }
    vi.stubEnv('DSH_TEST_RAM_DIR', tmpdir())
    const ram = openTestRam()
    expect(ram.backing).toBe('tmpfs')
    expect(statfsSync(ram.root).type).toBe(0x01021994)
    ram.close()
    expect(existsSync(ram.root)).toBe(false)
  })

  it('unlocks owned directories without following a link to the dependency tree', () => {
    const outer = fixture()
    const root = join(outer, 'scratch')
    const nested = join(root, 'consumer')
    const peer = join(outer, 'peer')
    mkdirSync(nested, { recursive: true })
    mkdirSync(peer)
    writeFileSync(join(peer, 'keep'), 'peer')
    const link = join(nested, 'node_modules')
    symlinkSync(peer, link, 'junction')
    expect(() => removeOwnedScratch(link)).toThrow(/unexpected/)
    chmodSync(nested, 0o500)
    removeOwnedScratch(root)
    expect(existsSync(root)).toBe(false)
    expect(readFileSync(join(peer, 'keep'), 'utf8')).toBe('peer')
  })

  it('shares one root across nested commands, redirects caches, propagates exit codes and cleans up', () => {
    const output = join(fixture(), 'env.json')
    const code = 'require("node:fs").writeFileSync(process.argv[1],JSON.stringify(['
      + 'process.env.DSH_TEST_RAM_ROOT,require("node:os").tmpdir(),process.env.TEMP,process.env.TMP,'
      + 'process.env.NODE_COMPILE_CACHE,process.env.npm_config_cache]));process.exitCode=17'
    const result = spawnSync(process.execPath, [
      supervisor, process.execPath, supervisor, process.execPath, '-e', code, output,
    ], { encoding: 'utf8', env: { ...process.env, DSH_TEST_RAM: '0', DSH_TEST_RAM_TOKEN: '' } })
    expect(result.status).toBe(17)
    const paths = JSON.parse(readFileSync(output, 'utf8'))
    const [root] = paths
    expect(root).not.toBe(tmpdir())
    expect(paths).toEqual([root, root, root, root, join(root, 'node-compile-cache'), join(root, 'npm-cache')])
    expect(result.stderr.match(/\[test-ram\] released/g)).toHaveLength(1)
    expect(existsSync(root)).toBe(false)
  })

  it('releases scratch even on an executable lookup failure', async () => {
    const root = fixture()
    const openRam = () => ({ root, backing: 'fixture', close: () => removeOwnedScratch(root) })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(runInTestRam(join(root, 'missing'), [], { openRam })).rejects.toMatchObject({ code: 'ENOENT' })
      expect(existsSync(root)).toBe(false)
      expect(log).toHaveBeenCalledWith('[test-ram] released ' + root)
    } finally {
      log.mockRestore()
    }
  })

  it.runIf(process.platform !== 'win32')('terminates the supervised group before releasing its files on SIGTERM', async () => {
    const child = spawn(process.execPath, [
      supervisor, process.execPath, '-e', 'console.log(process.env.DSH_TEST_RAM_ROOT);setTimeout(()=>{}, 5000)',
    ], { env: { ...process.env, DSH_TEST_RAM: '0', DSH_TEST_RAM_TOKEN: '' } })
    const exit = once(child, 'exit')
    try {
      const [line] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(4_000) })
      const root = line.toString().trim()
      expect(existsSync(root)).toBe(true)
      child.kill('SIGTERM')
      expect(await exit).toEqual([143, null])
      expect(existsSync(root)).toBe(false)
    } finally {
      if (child.exitCode === null) child.kill('SIGTERM')
      await exit
    }
  })
})

// Simulate the macOS commands on every platform. Never attach a real image here.
describe('macOS RAM volume', () => {
  it('rejects invalid sizes before attach', () => {
    vi.stubEnv('DSH_TEST_RAM_MIB', '0')
    const run = vi.fn()
    expect(() => macRam(run, fixture())).toThrow(/DSH_TEST_RAM_MIB/)
    expect(run).not.toHaveBeenCalled()
  })

  it.each([true, false])('verifies the image before APFS creation and detaches it (valid=%s)', valid => {
    const base = fixture()
    vi.stubEnv('DSH_TEST_RAM_MIB', '256')
    const device = '/dev/disk91'
    const calls = []
    let name
    let created = false
    function run(command, args, input) {
      if (command.endsWith('/plutil')) return input
      calls.push(args)
      if (args[0] === 'attach') return '<key>dev-entry</key><string>' + device + '</string>'
      if (args[0] === 'info' && args[2] === device) return JSON.stringify(created
        ? { APFSContainerReference: 'disk92' }
        : { DeviceNode: device, WholeDisk: true, VirtualOrPhysical: valid ? 'Virtual' : 'Physical',
            BusProtocol: 'Disk Image', TotalSize: 256 * 1024 ** 2 })
      if (args[1] === 'createContainer') created = true
      if (args[1] === 'addVolume') name = args[4]
      if (args[1] === 'list') return JSON.stringify({ Containers: [{ Volumes: [{ Name: name, DeviceIdentifier: 'disk92s1' }] }] })
      if (args[0] === 'mount') mkdirSync(join(base, name))
      if (args[0] === 'info') return JSON.stringify({ MountPoint: join(base, name), FilesystemType: 'apfs' })
      return ''
    }
    if (valid) {
      const ram = macRam(run, base)
      expect(calls).toContainEqual(['apfs', 'addVolume', 'disk92', 'APFS', name, '-nomount'])
      expect(calls).toContainEqual(['mount', 'nobrowse', 'disk92s1'])
      expect(existsSync(ram.root)).toBe(true)
      ram.close()
    } else {
      expect(() => macRam(run, base)).toThrow(/verification/)
      expect(created).toBe(false)
    }
    expect(calls.at(-1)).toEqual(['detach', device])
  })
})
