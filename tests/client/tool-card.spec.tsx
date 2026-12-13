// @vitest-environment jsdom
// MCP tool-row evidence: identity derivation from the model-facing request
// header, per-state rendering (running vs settled vs failed vs interrupted),
// the expand/collapse interaction, the accessibility surface, and the
// registered-tools notice row/node registration. Every string asserted here
// comes from the en dictionary, so a hard-coded literal in the row fails the
// suite.
import { afterEach, describe, expect, it } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { en } from '../../src/client/locales.ts'
import { t as fixtureT } from '../support/section-fixtures.ts'
import type { SectionT } from '../../src/client/section.tsx'
import { styles } from '../../src/client/styles.ts'
import type { ServerDef } from '../../src/shared/model.ts'
import {
  argsRawOf,
  createMcpToolWindowReader,
  identifyMcpTool,
  isLoaderTool,
  mcpToolNamesOf,
  resultTextOf,
  rowStateOf,
  summarizeArgs,
  type McpToolBlockLike,
} from '../../src/client/tool-card/names.ts'
import { McpToolRow } from '../../src/client/tool-card/row.tsx'
import { mcpToolView } from '../../src/client/tool-card/view.tsx'
import {
  McpInjectionRow,
  createInjectionNodeDefinition,
  registerInjectionRow,
  type InjectionContextReaderLike,
  type InjectionMatchLike,
  type InjectionRowState,
} from '../../src/client/injection-row.tsx'
import { INJECTION_NAME_LIMIT, MCP_INJECTION_NODE_KIND } from '../../src/client/injection.ts'

const t = fixtureT as unknown as SectionT

const STDIO: ServerDef = { serverName: 'fixture', transport: 'stdio', command: 'node', args: ['srv.mjs'] }
const HTTP: ServerDef = { serverName: 'github', transport: 'streamable-http', url: 'https://mcp.example.com/x' }

const flush = () => new Promise((resolve) => setTimeout(resolve, 20))

interface Mounted {
  host: HTMLElement
  unmount(): void
}

const tracked: Mounted[] = []
afterEach(() => {
  for (const mounted of tracked.splice(0)) mounted.unmount()
})

function mountRow(identity: ReturnType<typeof identifyMcpTool>, block: McpToolBlockLike): Mounted {
  if (identity === undefined) throw new Error('test identity must resolve')
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root: Root = createRoot(host)
  root.render(<McpToolRow identity={identity} t={t} block={block} />)
  const mounted: Mounted = {
    host,
    unmount: () => {
      root.unmount()
      host.remove()
    },
  }
  tracked.push(mounted)
  return mounted
}

/** The leading slot's state mark, when the row renders one. */
function dotOf(host: HTMLElement): HTMLElement | null {
  return host.querySelector<HTMLElement>(`.${styles.toolDot}`)
}

/** The visually hidden run-state word, when the row renders one. */
function hiddenStatusOf(host: HTMLElement): HTMLElement | null {
  return host.querySelector<HTMLElement>(`.${styles.toolVisuallyHidden}`)
}

/** The plug glyph (the leading mark of a non-terminal row). */
function plugOf(host: HTMLElement): SVGPathElement | null {
  return host.querySelector<SVGPathElement>('svg path[d^="M18 8v5"]')
}

/** The row's head line (the clickable line of the transcript row). */
function headOf(host: HTMLElement): HTMLElement {
  const head = host.querySelector<HTMLElement>(`.${styles.toolHead}`)
  if (head === null) throw new Error('row head missing')
  return head
}

describe('MCP tool identity', () => {
  it('derives server, tool and transport from a configured public name', () => {
    const identity = identifyMcpTool('mcp__github__search_issues', [STDIO, HTTP])
    expect(identity).toMatchObject({
      publicName: 'mcp__github__search_issues',
      serverName: 'github',
      toolName: 'search_issues',
      transport: 'streamable-http',
      normalized: false,
    })
  })

  it('binds the LONGEST configured server name (serverName may itself contain _)', () => {
    const short: ServerDef = { serverName: 'a', transport: 'stdio', command: 'node' }
    const long: ServerDef = { serverName: 'a_b', transport: 'stdio', command: 'node' }
    expect(identifyMcpTool('mcp__a_b__tool', [short, long])?.serverName).toBe('a_b')
    expect(identifyMcpTool('mcp__a_b__tool', [long, short])?.serverName).toBe('a_b')
    // …and still resolves the short one when the long one is not a prefix.
    expect(identifyMcpTool('mcp__a__tool', [short, long])?.serverName).toBe('a')
  })

  it('marks a truncated/hashed public name as normalized', () => {
    const raw = 'x'.repeat(41)
    const publicName = `mcp__srv__${raw}_0123456789ab`
    expect(publicName.length).toBe(64)
    const identity = identifyMcpTool(publicName, [{ serverName: 'srv', transport: 'stdio', command: 'node' }])
    expect(identity?.normalized).toBe(true)
    expect(identifyMcpTool('mcp__srv__short', [{ serverName: 'srv', transport: 'stdio', command: 'node' }])?.normalized).toBe(false)
  })

  it('still renders a tool whose server left the document, without a transport badge', () => {
    const identity = identifyMcpTool('mcp__gone__tool', [HTTP])
    expect(identity).toMatchObject({ serverName: 'gone', toolName: 'tool', transport: undefined })
  })

  it('ignores names outside the MCP contract', () => {
    expect(identifyMcpTool('bash', [HTTP])).toBeUndefined()
    expect(identifyMcpTool('mcp__noseparator', [HTTP])).toBeUndefined()
    expect(identifyMcpTool('mcp__gone__', [HTTP])?.toolName).toBe('')
  })
})

describe('session event window collection', () => {
  it('reads consecutive deltas without materializing history and recovers a skipped revision', () => {
    const read = createMcpToolWindowReader()
    const call = (name: string) => ({ type: 'event', event: { type: 'tool/call', data: { name } } })
    const opening = { revision: 1, entries: [call('mcp__fixture__old')] }
    expect(read(opening)).toEqual(['mcp__fixture__old'])
    expect(read(opening)).toEqual([])

    const live = {
      revision: 2,
      get entries(): readonly unknown[] { throw new Error('materialized prior history') },
      change: { kind: 'append', entries: [{ type: 'transient' }] },
    }
    expect(read(live)).toEqual([])
    expect(read(live)).toEqual([])
    expect(read({
      revision: 3,
      get entries(): readonly unknown[] { throw new Error('materialized prior history') },
      change: { kind: 'prepend', entries: [call('mcp__fixture__earlier')] },
    })).toEqual(['mcp__fixture__earlier'])
    expect(read({
      revision: 5, entries: [call('mcp__fixture__missed'), call('mcp__fixture__new')],
      change: { kind: 'append', entries: [call('mcp__fixture__new')] },
    })).toEqual(['mcp__fixture__missed', 'mcp__fixture__new'])
  })

  it('skips a repeated immutable entries array when the feed has no revision', () => {
    const read = createMcpToolWindowReader()
    const entries = [{ type: 'event', event: { type: 'tool/call', data: { name: 'mcp__fixture__echo' } } }]
    expect(read({ entries })).toEqual(['mcp__fixture__echo'])
    expect(read({ entries })).toEqual([])
  })

  it('collects distinct MCP names from the request headers', () => {
    const entries = [
      { type: 'event', event: { type: 'user/message', data: {} } },
      { type: 'transient', event: { type: 'assistant/live-chunk', data: {} } },
      {
        type: 'event',
        event: {
          type: 'request/header',
          data: { header: { tools: [{ name: 'mcp__github__search' }, { name: 'bash' }] } },
        },
      },
      {
        type: 'event',
        event: { type: 'request/header', data: { header: { tools: [{ name: 'mcp__github__search' }, { name: 'mcp__fixture__greet' }] } } },
      },
    ]
    expect(mcpToolNamesOf(entries)).toEqual(['mcp__github__search', 'mcp__fixture__greet'])
  })

  it('is empty (never throwing) for a window without a header', () => {
    expect(mcpToolNamesOf([])).toEqual([])
    expect(mcpToolNamesOf([{ type: 'event', event: { type: 'request/header', data: null } }])).toEqual([])
    expect(mcpToolNamesOf([{ type: 'event', event: { type: 'request/header', data: { header: {} } } }])).toEqual([])
  })

  it('collects the name of a call whose describing header left the paged window', () => {
    // The window is a bounded tail page (≈50 messages) while `request/header`
    // is appended at loop boundaries/on change, not per turn — so a rendered
    // call can outlive its header. The call event itself still names it.
    const entries = [
      { type: 'event', event: { type: 'assistant/message', data: {} } },
      { type: 'event', event: { type: 'tool/call', data: { turn: 3, step: 1, callId: 'c9', name: 'mcp__fixture__echo', arguments: '{}' } } },
      { type: 'event', event: { type: 'tool/result', data: { turn: 3, step: 1, message: { callId: 'c9', content: [], isError: false } } } },
    ]
    expect(mcpToolNamesOf(entries)).toEqual(['mcp__fixture__echo'])
  })

  it('collects MCP names dispatched from inside a programmatic call', () => {
    // Under a `ptc` agent preset the model-facing call is `run_code` and the
    // header lists only that tool: an MCP tool is visible ONLY in the dispatch
    // events, so without them the transcript renders every MCP call generic.
    const entries = [
      { type: 'event', event: { type: 'tool/call', data: { callId: 'c1', name: 'run_code', arguments: '{}' } } },
      {
        type: 'event',
        event: {
          type: 'tool/ptc-dispatch-start',
          data: { rootCallId: 'c1', parentCallId: 'c1', subCallId: 'c1:ptc:1', name: 'mcp__zotero__fetch', arguments: '{}' },
        },
      },
      {
        type: 'event',
        event: {
          type: 'tool/ptc-dispatch',
          data: { rootCallId: 'c1', parentCallId: 'c1', subCallId: 'c1:ptc:1', name: 'mcp__zotero__fetch', content: [], isError: false },
        },
      },
      {
        type: 'event',
        event: {
          type: 'tool/ptc-dispatch-start',
          data: { rootCallId: 'c1', parentCallId: 'c1', subCallId: 'c1:ptc:2', name: 'bash', arguments: '{}' },
        },
      },
    ]
    expect(mcpToolNamesOf(entries)).toEqual(['mcp__zotero__fetch'])
  })

  it('deduplicates a name offered by a header and called later', () => {
    const entries = [
      { type: 'event', event: { type: 'request/header', data: { header: { tools: [{ name: 'mcp__fixture__echo' }] } } } },
      { type: 'event', event: { type: 'tool/call', data: { callId: 'c1', name: 'mcp__fixture__echo' } } },
      { type: 'event', event: { type: 'tool/call', data: { callId: 'c2', name: 'bash' } } },
      { type: 'event', event: { type: 'tool/call', data: { callId: 'c3' } } },
    ]
    expect(mcpToolNamesOf(entries)).toEqual(['mcp__fixture__echo'])
  })
})

describe('call reading', () => {
  const running: McpToolBlockLike = { callId: 'c1', argsRaw: '{"repo":"dsh","state":"open"}' }
  const settled: McpToolBlockLike = {
    kind: 'tool-result',
    callId: 'c1',
    call: { argsRaw: '{"repo":"dsh"}' },
    content: [
      { type: 'text', text: 'first line\nsecond line' },
      { type: 'image', mimeType: 'image/png' },
    ],
    isError: false,
    time: 1_700_000_001_200,
    callTime: 1_700_000_000_000,
  }

  it('reads arguments from either form', () => {
    expect(argsRawOf(running)).toBe('{"repo":"dsh","state":"open"}')
    expect(argsRawOf(settled)).toBe('{"repo":"dsh"}')
    expect(argsRawOf({ kind: 'tool-result', call: null })).toBe('')
  })

  it('classifies the four states like the shipped rows', () => {
    expect(rowStateOf(running)).toBe('running')
    expect(rowStateOf(settled)).toBe('ok')
    expect(rowStateOf({ ...settled, isError: true })).toBe('error')
    expect(rowStateOf({ ...settled, error: { code: 'interrupted', name: 'x' } })).toBe('stopped')
  })

  it('summarizes the first string argument and flattens the result', () => {
    expect(summarizeArgs('{"repo":"dsh","other":1}')).toBe('dsh')
    expect(summarizeArgs('{"count":3}')).toBe('{"count":3}')
    expect(summarizeArgs('not json')).toBe('not json')
    expect(summarizeArgs('')).toBe('')
    expect(resultTextOf(settled)).toContain('first line')
    expect(resultTextOf(settled)).toContain('"type":"image"')
    expect(resultTextOf({ kind: 'tool-result' })).toBe('')
  })
})

describe('MCP tool row rendering', () => {
  const identity = identifyMcpTool('mcp__fixture__greet', [STDIO])

  it('renders the settled row: title, transport tag, duration, no busy state', async () => {
    const mounted = mountRow(identity, {
      kind: 'tool-result',
      callId: 'c1',
      call: { argsRaw: '{"name":"world"}' },
      content: [{ type: 'text', text: 'hello world' }],
      isError: false,
      time: 1_700_000_001_200,
      callTime: 1_700_000_000_000,
    })
    await flush()
    const head = headOf(mounted.host)
    expect(mounted.host.textContent).toContain('fixture · greet')
    expect(mounted.host.textContent).toContain(en['transport.stdio'])
    expect(mounted.host.textContent).toContain('1.2s')
    expect(mounted.host.textContent).toContain('world')
    expect(head.getAttribute('data-state')).toBe('ok')
    expect(head.hasAttribute('aria-busy')).toBe(false)
    // The wire name rides the row root, as it does on the shipped rows.
    expect(mounted.host.querySelector(`.${styles.toolCard}`)?.getAttribute('data-tool')).toBe(
      'mcp__fixture__greet',
    )
    // Non-terminal rows keep the tool glyph and render no state mark.
    expect(plugOf(mounted.host)).not.toBeNull()
    expect(dotOf(mounted.host)).toBeNull()
    // Settled-ok rows carry no state word (the shipped `stateStatus` rule): the
    // row's own text is the accessible name.
    expect(hiddenStatusOf(mounted.host)).toBeNull()
  })

  it('renders the running row differently: busy, primary state, no duration', async () => {
    const mounted = mountRow(identity, { callId: 'c1', argsRaw: '{"name":"world"}' })
    await flush()
    const head = headOf(mounted.host)
    expect(head.getAttribute('data-state')).toBe('running')
    expect(head.getAttribute('aria-busy')).toBe('true')
    // The duration only exists once the call settled.
    expect(mounted.host.querySelector(`.${styles.toolDuration}`)).toBeNull()
    expect(dotOf(mounted.host)).toBeNull()
    expect(hiddenStatusOf(mounted.host)?.textContent).toBe(en['tool.running'])
  })

  it('offers the hover chevron only when the row can expand', async () => {
    const expandable = mountRow(identity, { callId: 'c1', argsRaw: '{"name":"world"}' })
    await flush()
    expect(expandable.host.querySelector(`.${styles.toolGlyphHover}`)).not.toBeNull()
    expect(expandable.host.querySelector(`.${styles.toolGlyphIdle}`)).not.toBeNull()

    const plain = mountRow(identity, { callId: 'c2', argsRaw: '' })
    await flush()
    expect(plain.host.querySelector(`.${styles.toolGlyphHover}`)).toBeNull()
    expect(plain.host.querySelector(`.${styles.toolGlyphIdle}`)).not.toBeNull()
  })

  it('marks a normalized (hashed) name in the expanded body', async () => {
    // 64 chars in total: `mcp__fixture__` (14) + 37 + `_` + 12 hex.
    const hashed = identifyMcpTool(`mcp__fixture__${'x'.repeat(37)}_0123456789ab`, [STDIO])
    expect(hashed?.normalized).toBe(true)
    const mounted = mountRow(hashed, { callId: 'c3', argsRaw: '{"name":"world"}' })
    await flush()
    headOf(mounted.host).click()
    await flush()
    expect(mounted.host.textContent).toContain(en['tool.normalized'])
  })

  it('expands to the raw arguments and the rendered result, and collapses again', async () => {
    const mounted = mountRow(identity, {
      kind: 'tool-result',
      callId: 'c1',
      call: { argsRaw: '{"name":"world"}' },
      content: [{ type: 'text', text: 'hello world' }],
      isError: false,
    })
    await flush()
    const head = headOf(mounted.host)
    expect(head.getAttribute('aria-expanded')).toBe('false')
    expect(mounted.host.querySelector('pre')).toBeNull()

    head.click()
    await flush()
    expect(head.getAttribute('aria-expanded')).toBe('true')
    // Open: the glyph yields to the chevron (the shipped disclosure behaviour).
    expect(head.hasAttribute('data-open')).toBe(true)
    expect(plugOf(mounted.host)).toBeNull()
    const codes = Array.from(mounted.host.querySelectorAll('pre')).map((node) => node.textContent)
    expect(codes).toEqual(['{"name":"world"}', 'hello world'])
    expect(mounted.host.textContent).toContain(en['tool.input'])
    expect(mounted.host.textContent).toContain(en['tool.output'])

    head.click()
    await flush()
    expect(mounted.host.querySelector('pre')).toBeNull()
  })

  it('expands from the keyboard and stays closed when there is nothing to show', async () => {
    const expandable = mountRow(identity, { callId: 'c1', argsRaw: '{"name":"world"}' })
    await flush()
    const head = headOf(expandable.host)
    head.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flush()
    expect(head.getAttribute('aria-expanded')).toBe('true')

    const empty = mountRow(identity, { callId: 'c2', argsRaw: '' })
    await flush()
    const emptyHead = headOf(empty.host)
    // Nothing to show: the line is not a control at all.
    expect(emptyHead.getAttribute('role')).toBeNull()
    expect(emptyHead.hasAttribute('tabindex')).toBe(false)
    expect(emptyHead.hasAttribute('aria-expanded')).toBe(false)
    emptyHead.click()
    await flush()
    expect(empty.host.querySelector('pre')).toBeNull()
  })

  it('surfaces a failure on the summary line and marks the output', async () => {
    const mounted = mountRow(identity, {
      kind: 'tool-result',
      callId: 'c1',
      call: { argsRaw: '{"name":"world"}' },
      content: [{ type: 'text', text: 'boom: server refused\nstack' }],
      isError: true,
    })
    await flush()
    const head = headOf(mounted.host)
    expect(head.getAttribute('data-state')).toBe('error')
    // Terminal state: the leading slot yields to the state mark (error dot),
    // exactly as the shipped tool rows do — the title itself is untinted.
    expect(dotOf(mounted.host)?.getAttribute('data-state')).toBe('error')
    expect(plugOf(mounted.host)).toBeNull()
    expect(mounted.host.textContent).toContain('boom: server refused')
    expect(hiddenStatusOf(mounted.host)?.textContent).toBe(en['tool.failed'])
    head.click()
    await flush()
    expect(mounted.host.querySelector('pre[data-error]')).not.toBeNull()
  })

  it('marks an interrupted call as stopped', async () => {
    const mounted = mountRow(identity, {
      kind: 'tool-result',
      callId: 'c1',
      call: { argsRaw: '{"name":"world"}' },
      content: [],
      isError: false,
      error: { code: 'interrupted', name: 'Interrupted' },
    })
    await flush()
    const head = headOf(mounted.host)
    expect(head.getAttribute('data-state')).toBe('stopped')
    expect(dotOf(mounted.host)?.getAttribute('data-state')).toBe('warning')
    expect(plugOf(mounted.host)).toBeNull()
    expect(hiddenStatusOf(mounted.host)?.textContent).toBe(en['tool.stopped'])
    head.click()
    await flush()
    expect(mounted.host.textContent).toContain(en['tool.noOutput'])
  })
})


describe('call state matrix (ABORTED divergence)', () => {
  const settledBase: McpToolBlockLike = {
    kind: 'tool-result',
    callId: 'c1',
    call: { argsRaw: '{}' },
    content: [],
    isError: false,
  }

  it('classifies interrupted, ABORTED and ABORTED_BEFORE_DISPATCH as stopped', () => {
    // F12 upstream: the shipped row treats only 'interrupted' as stopped and
    // paints durable aborts error-red. This row deliberately diverges: a
    // user-cancelled MCP call is not a server failure. Pinned here, commented
    // in rowStateOf and documented in docs/design.md.
    for (const code of ['interrupted', 'ABORTED', 'ABORTED_BEFORE_DISPATCH']) {
      expect(rowStateOf({ ...settledBase, error: { code, name: code } }), code).toBe('stopped')
    }
    // Every other failure keeps the shipped error classification.
    expect(rowStateOf({ ...settledBase, isError: true })).toBe('error')
    expect(rowStateOf({ ...settledBase, isError: true, error: { code: 'boom' } })).toBe('error')
    expect(rowStateOf(settledBase)).toBe('ok')
    expect(rowStateOf({ callId: 'c2', argsRaw: '{}' })).toBe('running')
  })
})

describe('on-demand loader tool', () => {
  const onDemand: ServerDef = { serverName: 'github', transport: 'stdio', command: 'run', toolLoading: 'on-demand' }

  it('derives the loader identity only for a configured on-demand owner', () => {
    const loader = identifyMcpTool('mcp__github__load_tools', [onDemand])
    expect(loader).toMatchObject({ serverName: 'github', toolName: 'load_tools', loader: true })
    expect(isLoaderTool(loader!)).toBe(true)
    // An eager server may legally expose a tool with the same raw name.
    const eager = identifyMcpTool('mcp__github__load_tools', [STDIO])
    expect(eager?.loader).toBeUndefined()
    expect(isLoaderTool(eager!)).toBe(false)
  })

  it('titles the loader row by tool.loaderName under its server', async () => {
    const identity = identifyMcpTool('mcp__github__load_tools', [onDemand])
    const mounted = mountRow(identity, { callId: 'c9', argsRaw: '{"name":"search"}' })
    await flush()
    expect(mounted.host.textContent).toContain('github · ' + en['tool.loaderName'])
    expect(mounted.host.textContent).not.toContain('load_tools')
    // The ordinary row keeps its raw tool name.
    const ordinary = mountRow(identifyMcpTool('mcp__github__search', [onDemand]), { callId: 'c10', argsRaw: '{}' })
    await flush()
    expect(ordinary.host.textContent).toContain('github · search')
  })
})

describe('registrable view factory', () => {
  it('binds the captured identity to the seat-supplied call node', async () => {
    const bound = identifyMcpTool('mcp__github__search', [HTTP])
    const View = mcpToolView(bound!)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    root.render(<View t={t} block={{ callId: 'c1', argsRaw: '{"q":"x"}' }} />)
    await flush()
    expect(host.textContent).toContain('github · search')
    root.unmount()
    host.remove()
  })
})

const SERVER_NAMES = ['a', 'a__b', 'email', 'fixture', 'my-server', 'my_server', 'sharelatex', 'zotero']

const definition = createInjectionNodeDefinition({
  servers: () => SERVER_NAMES.map((serverName) => ({ serverName, transport: 'stdio', command: 'run' })),
})

/** One `request/header` event carrying the given model-facing tool names. */
const header = (seq: number, reason: string, names: string[]): { type: string; seq: number; time: number; data: unknown } => ({
  type: 'request/header',
  seq,
  time: 1,
  data: { header: { config: {}, tools: names.map((name) => ({ name })) }, reason },
})

/** Two zotero tools, in the order the projection reports them (sorted). */
const zotero = ['mcp__zotero__item', 'mcp__zotero__search']

/**
 * Reader whose nearest predecessor state is the given one, and whose
 * `system-message` Context carries the given effective prompt text (the
 * official shape the Chat lane's own `request-prompt` definition reads).
 */
const readerWith = (
  state: InjectionRowState | undefined,
  prompt?: string,
  promptAnchor?: { turn?: number; step?: number },
): InjectionContextReaderLike => ({
  previous: <State,>(kind: string) => {
    if (kind === MCP_INJECTION_NODE_KIND && state !== undefined) return { state: state as unknown as Readonly<State> }
    if (kind === 'system-message' && prompt !== undefined) {
      return { state: { effective: { text: prompt } } as unknown as Readonly<State> }
    }
    if (kind === 'request-prompt' && promptAnchor !== undefined) {
      return { state: promptAnchor as unknown as Readonly<State> }
    }
    return undefined
  },
})

/** Engine-resolved location of a first-step request (turn start 6, step start 8). */
const stepLocation = { kind: 'step', turn: { turn: 1, start: { seq: 6 } }, step: { step: 1, start: { seq: 8 } } }

const stateOf = (
  event: ReturnType<typeof header>,
  previous?: InjectionRowState,
  location?: InjectionMatchLike['location'],
  prompt?: string,
  promptAnchor?: { turn?: number; step?: number },
): InjectionRowState => {
  const match: InjectionMatchLike = location === undefined ? { event } : { event, location }
  return definition.start(undefined, match, readerWith(previous, prompt, promptAnchor))
}

const nodeOf = (state: InjectionRowState): Record<string, unknown> | null =>
  definition.buildViewNode({ key: 'k', id: 'i', state })

let root: Root | undefined
let host: HTMLElement | undefined

/** React commits concurrently: wait one tick before asserting on the DOM. */
const flushRow = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

async function render(data: unknown): Promise<HTMLElement> {
  root?.unmount()
  host?.remove()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  root.render(<McpInjectionRow node={{ data }} t={t} />)
  await flushRow()
  return host
}

/** The disclosure head of the rendered notice (the row IS the control). */
function injectionHeadOf(node: HTMLElement): HTMLElement {
  const head = node.querySelector<HTMLElement>('[data-mcp-injection] [role="button"]')
  if (head === null) throw new Error('the notice row is not a control')
  return head
}

afterEach(() => {
  root?.unmount()
  root = undefined
  host?.remove()
  host = undefined
})

describe('MCP injection row view', () => {
  it('collapsed, it renders ONLY the registered line — no source, no count', async () => {
    const node = await render({
      servers: [
        { name: 'zotero', toolCount: 43, tools: ['mcp__zotero__search'] },
        { name: 'email', toolCount: 18, tools: ['mcp__email__send'] },
      ],
    })
    const row = node.querySelector('[data-mcp-injection]')
    expect(row).not.toBeNull()
    // The shipped icon, not a literal.
    expect(row?.querySelector('svg')).not.toBeNull()
    const head = injectionHeadOf(node)
    expect(head.textContent).toBe(en['injection.title'])
    expect(node.textContent).not.toContain('zotero')
    expect(node.textContent).not.toContain('email')
    expect(node.textContent).not.toContain('61')
    // Collapsed like the shipped rows: a control with no body yet.
    expect(head.getAttribute('aria-expanded')).toBe('false')
    expect(head.getAttribute('tabindex')).toBe('0')
    expect(node.querySelector('[data-injection-body]')).toBeNull()
  })

  it('opens on one summary line, then a disclosure per source, then that source list', async () => {
    const node = await render({
      servers: [
        { name: 'zotero', toolCount: 43, tools: ['mcp__zotero__search', 'mcp__zotero__fetch'] },
        { name: 'email', toolCount: 18, tools: ['mcp__email__send'] },
      ],
    })
    const head = injectionHeadOf(node)
    head.click()
    await flushRow()
    expect(head.getAttribute('aria-expanded')).toBe('true')
    expect(node.querySelector('[data-mcp-injection]')?.hasAttribute('data-open')).toBe(true)
    // FIRST line: every source with its count.
    expect(node.querySelector('[data-injection-summary]')?.textContent).toBe('zotero (43) · email (18)')
    // THEN one disclosure per source, all closed: no tool name yet.
    const serverHeads = Array.from(node.querySelectorAll('[data-injection-server-head]'))
    expect(serverHeads.map((entry) => entry.getAttribute('data-injection-server-head'))).toEqual(['zotero', 'email'])
    expect(serverHeads.map((entry) => entry.getAttribute('aria-expanded'))).toEqual(['false', 'false'])
    expect(serverHeads[0]?.textContent).toBe('zotero (43)')
    expect(node.querySelector('[data-injection-tool]')).toBeNull()
    // Expanding ONE source names only that source's tools.
    ;(serverHeads[0] as HTMLElement).click()
    await flushRow()
    expect(serverHeads[0]?.getAttribute('aria-expanded')).toBe('true')
    expect(Array.from(node.querySelectorAll('[data-injection-tool]')).map((el) => el.textContent)).toEqual([
      'mcp__zotero__search',
      'mcp__zotero__fetch',
    ])
    // A list that fits omits nothing: the count IS the number of names.
    expect(node.querySelector('[data-injection-server-tools]')?.textContent).not.toContain('not listed')
    // The root collapses the whole body again.
    head.click()
    await flushRow()
    expect(head.getAttribute('aria-expanded')).toBe('false')
    expect(node.querySelector('[data-injection-body]')).toBeNull()
  })

  it('expands from the keyboard like the shipped rows (root and source)', async () => {
    const node = await render({ servers: [{ name: 'a', toolCount: 1, tools: ['mcp__a__x'] }] })
    const head = injectionHeadOf(node)
    head.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushRow()
    expect(head.getAttribute('aria-expanded')).toBe('true')
    const source = node.querySelector('[data-injection-server-head]') as HTMLElement
    source.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushRow()
    expect(source.getAttribute('aria-expanded')).toBe('true')
    expect(node.querySelector('[data-injection-tool]')?.textContent).toBe('mcp__a__x')
    source.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }))
    await flushRow()
    expect(source.getAttribute('aria-expanded')).toBe('false')
    expect(node.querySelector('[data-injection-tool]')).toBeNull()
    head.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }))
    await flushRow()
    expect(head.getAttribute('aria-expanded')).toBe('false')
    // Any other key leaves the row alone…
    head.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))
    await flushRow()
    expect(head.getAttribute('aria-expanded')).toBe('false')
    // …and Enter/Space swallow the default (a Space would otherwise scroll).
    const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
    expect(head.dispatchEvent(space)).toBe(false)
    await flushRow()
    expect(head.getAttribute('aria-expanded')).toBe('true')
  })

  it('lists a source with no carried names without an omission line', async () => {
    // The packed-bundle artifact check renders exactly this shape.
    const node = await render({ servers: [{ name: 'fixture', toolCount: 2 }] })
    injectionHeadOf(node).click()
    await flushRow()
    const source = node.querySelector('[data-injection-server-head]') as HTMLElement
    expect(source.textContent).toBe('fixture (2)')
    source.click()
    await flushRow()
    expect(node.querySelector('[data-injection-server-tools]')?.textContent).not.toContain('not listed')
  })

  it('reports the names the cap left out instead of dropping them', async () => {
    const carried = Array.from({ length: INJECTION_NAME_LIMIT }, (_, index) => `mcp__big__t${String(index)}`)
    const node = await render({ servers: [{ name: 'big', toolCount: INJECTION_NAME_LIMIT + 41, tools: carried }] })
    injectionHeadOf(node).click()
    await flushRow()
    ;(node.querySelector('[data-injection-server-head]') as HTMLElement).click()
    await flushRow()
    const tools = node.querySelector('[data-injection-server-tools]')
    expect(tools?.querySelectorAll('[data-injection-tool]')).toHaveLength(INJECTION_NAME_LIMIT)
    expect(tools?.textContent).toContain(t('injection.omitted', { count: 41 }))
  })

  it('renders nothing when the payload is unusable', async () => {
    for (const data of [undefined, null, {}, { servers: [] }, { servers: [{ name: '' }] }]) {
      const node = await render(data)
      expect(node.querySelector('[data-mcp-injection]')).toBeNull()
    }
  })
})

describe('MCP injection node definition', () => {
  it('matches ONLY request/header, and every header opens its own Context', () => {
    // The engine allows one start per Context id and throws on a second one, so
    // the id is the event's own seq — never a session-wide row id that a bounded
    // window could open without its matching event.
    expect(definition.match(header(12, 'initial', zotero))).toEqual({ id: '12', role: 'start' })
    expect(definition.match(header(40, 'series', zotero))).toEqual({ id: '40', role: 'start' })
    expect(definition.match({ type: 'user/message', seq: 1 })).toBeNull()
    expect(definition.match({})).toBeNull()
  })

  it('anchors immediately BEFORE the system-prompt card of a first step', () => {
    // Real assembly order of one turn: turn/start (6), step/start (8), the
    // system/message prompt card (anchored on the turn start by the Chat
    // lane's own request-prompt definition), the user message (10), the
    // auto-injected context rows (11, 12) and the header (13) last. The notice
    // belongs above the card: it is a hint about the request, not a row of it.
    const state = stateOf(header(13, 'initial', zotero), undefined, stepLocation)
    expect(state.anchorSeq).toBe(5.9)
    expect(nodeOf(state)).toMatchObject({ anchorSeq: 5.9, visibility: 'visible' })
  })

  it('declares a session-level location so the chat lane cannot re-anchor the row', () => {
    // The Chat lane re-anchors any turn/step-located node that sits before the
    // turn's opening human input onto that input (rank 2, i.e. after the user
    // message and the collapsed process control) and folds process-window
    // members away in the compact view. A session location opts out of both, so
    // the row keeps the anchor computed above.
    const node = nodeOf(stateOf(header(13, 'initial', zotero), undefined, stepLocation))
    expect(node?.location).toEqual({ kind: 'session' })
  })

  it('anchors before the step card of a later step in the same turn', () => {
    // Steps after the first are opened by a card anchored on their OWN step
    // start, so the row mirrors that anchor instead of the turn start.
    const later = { kind: 'step', turn: { turn: 1, start: { seq: 6 } }, step: { step: 2, start: { seq: 20 } } }
    const state = stateOf(header(25, 'series', zotero), undefined, later, undefined, { turn: 1, step: 1 })
    expect(state.anchorSeq).toBe(19.9)
  })

  it('mirrors the official anchor for a header that repeats its predecessor step', () => {
    // The official requestPromptAnchor keeps the card on the header event when
    // the preceding request was the same turn/step, so a second changed set in
    // one step must not jump to the turn start.
    const state = stateOf(header(40, 'series', zotero), undefined, stepLocation, undefined, { turn: 1, step: 1 })
    expect(state.anchorSeq).toBe(39.9)
  })

  it('mirrors the official anchor for a series that started before the window', () => {
    // A resumed window has no predecessor Context and a non-initial reason: the
    // official rule anchors the card on the header itself, and the row follows.
    const later = { kind: 'step', turn: { turn: 1, start: { seq: 20 } }, step: { step: 2, start: { seq: 24 } } }
    expect(stateOf(header(200, 'resume', zotero), undefined, later).anchorSeq).toBe(199.9)
    expect(stateOf(header(200, 'change', zotero), undefined, later).anchorSeq).toBe(199.9)
    // …while an `initial` header of the same window still follows the card
    // (step 2 anchors on its own step start, 24).
    expect(stateOf(header(200, 'initial', zotero), undefined, later).anchorSeq).toBe(23.9)
  })

  it('keeps the anchor a materialized row already rendered with', () => {
    // The engine replays a prepended history page through start() again; without
    // stabilization a row first anchored at header - 0.1 could jump to
    // card - 0.1 once its predecessor page arrives.
    const state = stateOf(header(13, 'initial', zotero), undefined, stepLocation)
    expect(nodeOf(state)).toMatchObject({ anchorSeq: 5.9 })
    const materialized = new Map<string, unknown>([['chat', { key: 'k', anchorSeq: 3.9 }]])
    expect(definition.buildViewNode({ key: 'k', id: 'i', state, current: materialized })).toMatchObject({ anchorSeq: 3.9 })
  })

  it('anchors at the step start when the window reports no step number', () => {
    // An older window shape cannot tell a first step from a later one: the row
    // then uses the step start (the one degraded case, just after the card).
    const noStepNumber = { kind: 'step', turn: { turn: 1, start: { seq: 6 } }, step: { start: { seq: 8 } } }
    expect(stateOf(header(13, 'initial', zotero), undefined, noStepNumber).anchorSeq).toBe(7.9)
  })

  it('reads a PTC request: run_code in the header, the tools in the system prompt', () => {
    // Under a ptc agent preset the header carries only run_code and the
    // generated SDK section declares every registered tool in the prompt; the
    // row must still report the registered set.
    const prompt = 'interface ToolArgsMap {\n  mcp__zotero__fetch: unknown;\n  mcp__zotero__search: unknown;\n}'
    const state = stateOf(header(13, 'initial', ['run_code']), undefined, stepLocation, prompt)
    expect(state.servers).toEqual([
      { name: 'zotero', toolCount: 2, tools: ['mcp__zotero__fetch', 'mcp__zotero__search'] },
    ])
    expect(nodeOf(state)).toMatchObject({ visibility: 'visible' })
  })

  it('unions both sources without double counting', () => {
    // A declaration adds a third name that the header never carried; without
    // reading the prompt the notice would still report only the header's two.
    const prompt = '  mcp__zotero__extra: unknown;'
    const state = stateOf(header(13, 'initial', zotero), undefined, stepLocation, prompt)
    expect(state.servers).toEqual([
      { name: 'zotero', toolCount: 3, tools: [...zotero, 'mcp__zotero__extra'].sort() },
    ])
  })

  it('falls back to just before the header when the window resolves no step', () => {
    const state = stateOf(header(12, 'initial', zotero), undefined, { kind: 'unresolved' })
    expect(state.servers).toEqual([{ name: 'zotero', toolCount: 2, tools: zotero }])
    expect(state.unchanged).toBe(false)
    const node = nodeOf(state)
    expect(node).toMatchObject({
      key: 'k',
      id: 'i',
      kind: 'mcp-scope-injected',
      target: 'chat',
      visibility: 'visible',
      anchorSeq: 11.9,
      data: { servers: [{ name: 'zotero', toolCount: 2, tools: zotero }] },
    })
  })

  it('adds NO row when the nearest earlier header offered the same set', () => {
    const previous = stateOf(header(12, 'initial', zotero))
    const state = stateOf(header(40, 'series', zotero), previous)
    expect(state.unchanged).toBe(true)
    expect(nodeOf(state)).toBeNull()
  })

  it('adds one row where a real change took effect', () => {
    const previous = stateOf(header(12, 'initial', zotero))
    const state = stateOf(header(40, 'change', [...zotero, 'mcp__email__send']), previous)
    expect(state.unchanged).toBe(false)
    expect(nodeOf(state)).toMatchObject({
      anchorSeq: 39.9,
      data: {
        servers: [
          { name: 'email', toolCount: 1, tools: ['mcp__email__send'] },
          { name: 'zotero', toolCount: 2, tools: zotero },
        ],
      },
    })
  })

  it('shows nothing for a request that carried no MCP tools', () => {
    const state = stateOf(header(7, 'initial', ['run_code', 'read_file']))
    expect(state.servers).toEqual([])
    expect(nodeOf(state)).toBeNull()
  })

  it('re-emits a MATERIALIZED row hidden instead of withdrawing it', () => {
    // The engine throws when a Definition drops a target node it already
    // materialized ("withdrew materialized target ...; return the same key with
    // hidden visibility instead"). A later evaluation can flip this Context to
    // unchanged or empty — a prepended history page supplies the predecessor the
    // first pass could not see — so an existing row must stay, hidden.
    const previous = stateOf(header(12, 'initial', zotero))
    const unchanged = stateOf(header(40, 'series', zotero), previous)
    const empty = stateOf(header(60, 'series', ['run_code']))
    const materialized = new Map<string, unknown>([['chat', { key: 'k' }]])

    expect(definition.buildViewNode({ key: 'k', id: 'i', state: unchanged, current: materialized })).toMatchObject({
      key: 'k',
      kind: 'mcp-scope-injected',
      visibility: 'hidden',
    })
    expect(definition.buildViewNode({ key: 'k', id: 'i', state: empty, current: materialized })).toMatchObject({
      visibility: 'hidden',
    })
    // Nothing materialized yet: the same states render no node at all.
    expect(definition.buildViewNode({ key: 'k', id: 'i', state: unchanged })).toBeNull()
    expect(definition.buildViewNode({ key: 'k', id: 'i', state: empty })).toBeNull()
  })

  it('keeps its state on update and skips a context that has no start yet', () => {
    const state = stateOf(header(12, 'initial', zotero))
    expect(definition.update({ state })).toBe(state)
    expect(definition.buildViewNode({ key: 'k', id: 'i' })).toBeNull()
  })

  it('uses the configured server list for longest-prefix ownership', () => {
    const servers = (): ServerDef[] => [{ serverName: 'my_server', transport: 'stdio', command: 'run' }]
    const scoped = createInjectionNodeDefinition({ servers })
    const state = scoped.start(undefined, { event: header(3, 'initial', ['mcp__my_server__tool']) })
    expect(state.servers).toEqual([{ name: 'my_server', toolCount: 1, tools: ['mcp__my_server__tool'] }])
  })
})


const NL = String.fromCharCode(10)
/** The exact upstream on-demand catalog section (dsh-mcp-client tool-loading). */
const catalogPrompt = (name: string, entries: readonly string[]): string =>
  [
    '### On-demand tools from MCP server ' + name,
    'These tools are not in your tool list. Before calling one, load it with mcp__' + name + '__load_tools.',
    ...entries.map((entry) => '- ' + entry),
  ].join(NL)

const onDemand = (serverName: string): ServerDef => ({
  serverName,
  transport: 'stdio',
  command: 'run',
  toolLoading: 'on-demand',
})

describe('MCP injection row view (on-demand catalog)', () => {
  it('marks an on-demand server by its catalog, not by a tool count', async () => {
    const node = await render({
      servers: [
        {
          name: 'github',
          toolCount: 0,
          tools: [],
          catalog: 2,
          catalogNames: ['search_repos', 'create_issue'],
          onDemand: true,
        },
      ],
    })
    const summary = t('injection.catalog', { name: 'github', count: 2 })
    expect(summary).toContain('github')
    injectionHeadOf(node).click()
    await flushRow()
    expect(node.querySelector('[data-injection-summary]')?.textContent).toBe(summary)
    const source = node.querySelector('[data-injection-server-head]') as HTMLElement
    expect(source.textContent).toBe(summary)
    source.click()
    await flushRow()
    // The catalog names are RAW names under their own title…
    expect(node.querySelector('[data-injection-catalog]')?.textContent).toBe(t('injection.catalogTitle'))
    expect(Array.from(node.querySelectorAll('[data-injection-catalog-tool]')).map((el) => el.textContent)).toEqual([
      'search_repos',
      'create_issue',
    ])
    // …never public mcp__ names and never an eager "name (0)" claim.
    expect(node.textContent).not.toContain('mcp__')
    expect(node.textContent).not.toContain(t('injection.entry', { name: 'github', count: 0 }))
  })

  it('reports catalog names the cap left out instead of dropping them', async () => {
    const carried = Array.from({ length: INJECTION_NAME_LIMIT }, (_, index) => 't' + String(index))
    const node = await render({
      servers: [{ name: 'big', toolCount: 0, tools: [], catalog: INJECTION_NAME_LIMIT + 5, catalogNames: carried, onDemand: true }],
    })
    injectionHeadOf(node).click()
    await flushRow()
    ;(node.querySelector('[data-injection-server-head]') as HTMLElement).click()
    await flushRow()
    expect(node.querySelectorAll('[data-injection-catalog-tool]')).toHaveLength(INJECTION_NAME_LIMIT)
    expect(node.textContent).toContain(t('injection.catalogOmitted', { count: 5 }))
  })
})

describe('MCP injection node definition (on-demand)', () => {
  const definitionWith = (servers: ServerDef[]) => createInjectionNodeDefinition({ servers: () => servers })

  it('reports the catalog of an on-demand server whose header exposed no tools', () => {
    // Under on-demand the header carries only the loader; the catalog is the
    // registration, so a loader-only request still derives one notice entry.
    const scoped = definitionWith([onDemand('github')])
    const data = { header: { config: {}, tools: [{ name: 'mcp__github__load_tools' }] }, reason: 'initial' }
    const state = scoped.start(undefined, { event: { type: 'request/header', seq: 9, data } }, readerWith(undefined, catalogPrompt('github', ['search'])))
    expect(state.servers).toEqual([
      { name: 'github', toolCount: 0, tools: [], catalog: 1, catalogNames: ['search'], onDemand: true },
    ])
    expect(nodeOf(state)).toMatchObject({ visibility: 'visible' })
  })

  it('adds NO row for a waiting-authorization server that exposed nothing', () => {
    // A server waiting for authorization registers no tool and renders no
    // catalog, so the notice must stay silent instead of claiming a
    // registration with zero tools.
    const waiting = definitionWith([{ serverName: 'github', transport: 'streamable-http', url: 'https://mcp.example.com' }])
    const state = waiting.start(undefined, {
      event: { type: 'request/header', seq: 4, data: { header: { config: {}, tools: [{ name: 'run_code' }] }, reason: 'initial' } },
    })
    expect(state.servers).toEqual([])
    expect(nodeOf(state)).toBeNull()
  })

  it('counts a real load_tools tool of an eager server as a registered tool', () => {
    const eager = definitionWith([{ serverName: 'eager', transport: 'stdio', command: 'run' }])
    const state = eager.start(undefined, {
      event: {
        type: 'request/header',
        seq: 5,
        data: { header: { config: {}, tools: [{ name: 'mcp__eager__load_tools' }] }, reason: 'initial' },
      },
    })
    expect(state.servers).toEqual([{ name: 'eager', toolCount: 1, tools: ['mcp__eager__load_tools'] }])
  })
})

describe('MCP injection row registration', () => {
  /** Minimal cordis-like host: the effect runs immediately, disposer retained. */
  const mountHost = (options: { inject?: boolean; injectThrows?: boolean; registerThrows?: boolean } = {}) => {
    const definitions: unknown[] = []
    const views: { options: Record<string, unknown>; view: unknown }[] = []
    const disposers: (() => void)[] = []
    const injectedNames: string[][] = []
    const scope = {
      effect(callback: () => void | (() => void)) {
        const dispose = callback()
        if (typeof dispose === 'function') disposers.push(dispose)
      },
      slots: {
        inject(_seat: string, callback: () => void | (() => void)) { callback() },
        register(viewOptions: Record<string, unknown>, view: unknown) {
          views.push({ options: viewOptions, view })
          return () => {}
        },
      },
      uiConversation: {
        events: {
          register(definition: unknown) {
            if (options.registerThrows === true) throw new Error('Definition "mcp-scope-injected" is already registered')
            definitions.push(definition)
            return () => {}
          },
        },
      },
    }
    const errors: unknown[] = []
    const host = options.inject === false
      ? {}
      : {
          inject(names: readonly string[], apply: (value: unknown) => void) {
            injectedNames.push([...names])
            if (options.injectThrows === true) throw new Error('service uiConversation is unavailable')
            apply(scope)
          },
        }
    registerInjectionRow(host as never, { onError: (error) => errors.push(error) })
    return { definitions, views, errors, disposers, injectedNames }
  }

  it('registers the header-driven definition and the keyed chat-node view', () => {
    const mounted = mountHost()
    expect(mounted.injectedNames).toEqual([['uiConversation']])
    expect(mounted.definitions).toHaveLength(1)
    expect((mounted.definitions[0] as { kind: string }).kind).toBe(MCP_INJECTION_NODE_KIND)
    expect(mounted.views).toHaveLength(1)
    expect(mounted.views[0]?.options).toMatchObject({ name: 'conversation.chat.node', key: MCP_INJECTION_NODE_KIND })
    expect(mounted.views[0]?.view).toBe(McpInjectionRow)
    expect(mounted.errors).toEqual([])
    // Disposal (HMR/unload) reaches the definition registration.
    for (const dispose of mounted.disposers) dispose()
  })

  it('degrades silently when the optional conversation service is absent', () => {
    const mounted = mountHost({ inject: false })
    expect(mounted.definitions).toEqual([])
    expect(mounted.views).toEqual([])
    expect(mounted.errors).toEqual([])
  })

  it('contains a registration failure instead of failing the plugin apply', () => {
    // A second apply without disposal (HMR) makes events.register throw; the row
    // must stay off while the rest of the plugin keeps working.
    const unavailable = mountHost({ injectThrows: true })
    expect(unavailable.errors).toHaveLength(1)
    const duplicate = mountHost({ registerThrows: true })
    expect(duplicate.errors).toHaveLength(1)
    expect(duplicate.definitions).toEqual([])
  })
})
