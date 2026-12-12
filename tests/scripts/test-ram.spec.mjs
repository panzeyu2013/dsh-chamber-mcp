import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statfsSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { inheritsTestRam, macRam, openTestRam, removeOwnedScratch, runInTestRam } from '../../scripts/lib/test-ram.mjs'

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
