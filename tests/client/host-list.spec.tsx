import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { HostFleetView } from '../../src/client/runtime.js'
import { HostListView } from '../../src/client/views/host-list.js'
import type { McpScopeDoc } from '../../src/shared/model.js'
import type { SectionT } from '../../src/client/section.js'
import { t } from '../support/section-kit.js'

const tr = t as unknown as SectionT

const doc: McpScopeDoc = {
  servers: [{ serverName: 'official', transport: 'stdio', command: 'node' }],
  overrides: {},
  disabled: {},
}

const host = (patch: Partial<HostFleetView> = {}): HostFleetView => ({
  v: 1,
  at: 1,
  available: true,
  servers: [
    { name: 'official', configured: true, phase: 'connected', toolCount: 3 },
    { name: 'retained', configured: false, phase: 'failed', error: { code: 'cleanup' } },
  ],
  truncated: false,
  total: 2,
  ...patch,
})

describe('HostListView', () => {
  it('renders read-only rows with the global/retained/conflict tags and no action button', () => {
    const markup = renderToStaticMarkup(<HostListView t={tr} host={host()} doc={doc} />)
    expect(markup).toContain('official')
    expect(markup).toContain('retained')
    expect(markup).toContain(t('host.globalTag'))
    expect(markup).toContain(t('host.retainedTag'))
    expect(markup).toContain(t('host.nameConflict'))
    expect(markup).not.toContain('<button')
  })

  it('renders the empty state and the truncation line', () => {
    const empty = renderToStaticMarkup(<HostListView t={tr} host={host({ servers: [], total: 0 })} doc={doc} />)
    expect(empty).toContain(t('host.emptyTitle'))
    const truncated = renderToStaticMarkup(
      <HostListView t={tr} host={host({ truncated: true, total: 500 })} doc={doc} />,
    )
    expect(truncated).toContain('500')
  })
})
