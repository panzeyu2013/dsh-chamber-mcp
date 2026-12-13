/**
 * In-memory ConfigFormPort double shared by the controller and acceptance
 * suites: the controller FakeScope behaviour (mutate gates, refusals, status,
 * revision fencing) with the acceptance scope's prototype-safe document ops.
 */
import type { SettingsPathOpView } from '@deepseek-ai/dsh-settings/types'
import type { ConfigFormPort } from '../../src/client/controller.ts'
import type { McpScopeDoc, ServerDef } from '../../src/shared/model.ts'

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void }

export class FakeScope implements ConfigFormPort {
  mirror: McpScopeDoc
  revision = 1
  writable = true
  /** Document status the section sees; every write guard keys off it. */
  status: 'ready' | 'loading' | 'unavailable' = 'ready'
  /** When true, the next mutate RESOLVES without applying (host refusal). */
  refuseNext = false
  /** Every mutate call with a cloned op list (the caller's ops stay untouched). */
  readonly mutateCalls: { ops: SettingsPathOpView[]; expectedRevision: number | undefined }[] = []
  /** Gate the next mutate AFTER its revision check (cross-mount race probe). */
  readonly mutateGates: Deferred<void>[] = []
  private readonly listeners = new Set<() => void>()
  private readonly log: string[] | undefined

  constructor(initial: McpScopeDoc = { servers: [], overrides: {} }, log?: string[]) {
    this.mirror = structuredClone(initial)
    this.log = log
  }

  getSnapshot(): { status: 'ready' | 'loading' | 'unavailable'; value: McpScopeDoc; revision: number; writable: boolean } {
    return { status: this.status, value: structuredClone(this.mirror), revision: this.revision, writable: this.writable }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async mutate(ops: readonly SettingsPathOpView[], expectedRevision?: number): Promise<void> {
    this.mutateCalls.push({ ops: ops.map((op) => ({ ...op, path: [...op.path] })), expectedRevision })
    this.log?.push(`mutate:${expectedRevision ?? '?'}`)
    const gate = this.mutateGates.shift()
    if (gate !== undefined) await gate.promise
    // Host revision fence: a stale writer is refused (the real scope client
    // then recovers with a mirror reload and RESOLVES — modelled below).
    if (expectedRevision !== undefined && expectedRevision !== this.revision) return
    if (this.refuseNext) {
      this.refuseNext = false
      return // refusal also resolves without writing and without notifying
    }
    for (const op of ops) this.applyOp(op)
    this.revision += 1
    this.notify()
  }

  private applyOp(op: SettingsPathOpView): void {
    const [section, second, third] = op.path as [string, string?, string?]
    if (section === 'servers') {
      if (op.op === 'set') {
        this.mirror = { ...this.mirror, servers: structuredClone(op.value) as unknown as ServerDef[] }
      }
      return
    }
    if (section === 'disabled' && second !== undefined) {
      const entries = new Map(Object.entries(this.mirror.disabled ?? {}))
      if (op.op === 'set') entries.set(second, true)
      else entries.delete(second)
      this.mirror = { ...this.mirror, disabled: Object.fromEntries(entries) }
      return
    }
    if (section !== 'overrides' || second === undefined) return
    const rows = new Map<string, Record<string, true>>(
      Object.entries(this.mirror.overrides).map(([workspaceId, row]) => [workspaceId, { ...row }]),
    )
    if (third === undefined) {
      if (op.op !== 'unset') return
      rows.delete(second)
    } else {
      const row = new Map<string, true>(Object.entries(rows.get(second) ?? {}))
      if (op.op === 'set') row.set(third, true)
      else row.delete(third)
      if (row.size === 0) rows.delete(second)
      else rows.set(second, Object.fromEntries(row))
    }
    this.mirror = { ...this.mirror, overrides: Object.fromEntries(rows) }
  }

  /** Host-side change from elsewhere (bumps the revision like a real commit). */
  applyExternal(next: McpScopeDoc): void {
    this.mirror = structuredClone(next)
    this.revision += 1
    this.notify()
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener()
  }
}
