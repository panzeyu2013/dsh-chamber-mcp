/**
 * Host MCP view: the official manager plane as a READ-ONLY ledger.
 *
 * This is a different plane from the plugin document: rows are global (no
 * workspace scope), cannot be edited/removed/tested/authorized from here, and
 * never enter the applier. The view only maps fixed, token-free fields from
 * `HostFleetView`; the official manager owns the servers.
 */

import type { ReactNode } from 'react'
import type { HostFleetView, HostServerView } from '../runtime.js'
import type { McpScopeDoc } from '../../shared/model.js'
import type { SectionT } from '../section.js'
import { EmptyState, StatusBadge } from '../components/ui.js'
import { styles } from '../styles.js'
import {
  authorizationReasonKey,
  runtimeErrorKey,
  statusKeyOf,
  statusToneOf,
} from '../view-model.js'

export interface HostListViewProps {
  t: SectionT
  host: HostFleetView
  doc: McpScopeDoc
}

/** One read-only official-plane row: name, fixed status, fixed tags, counts. */
function hostRow(t: SectionT, row: HostServerView, nameConflict: boolean): ReactNode {
  const statusLabel = t(statusKeyOf(row.phase))
  const errorKey = row.error === undefined ? undefined : runtimeErrorKey(row.error.code)
  const reasonKey = row.authReason === undefined ? undefined : authorizationReasonKey(row.authReason)
  const meta: ReactNode[] = []
  if (errorKey !== undefined) meta.push(t(errorKey))
  if (reasonKey !== undefined) meta.push(t(reasonKey))
  if (row.attempts !== undefined) meta.push(t('host.attempts', { count: row.attempts }))
  return (
    <li key={row.name} className={styles.serverRow} data-host-server={row.name}>
      <div className={styles.hostRowBody}>
        <div className={styles.serverRowTop}>
        <span className={styles.serverRowName}>{row.name}</span>
        <span className={styles.serverRowTags}>
          <span className={styles.tag}>{t('host.globalTag')}</span>
          {row.configured === false && <span className={styles.tag}>{t('host.retainedTag')}</span>}
          {nameConflict && <span className={styles.conflictTag}>{t('host.nameConflict')}</span>}
        </span>
        {row.phase === 'connected' && row.toolCount !== undefined && (
          <span className={styles.serverRowStats}>
            {t('host.toolCount', { count: row.toolCount })}
          </span>
        )}
        </div>
        <div className={styles.serverRowMeta}>
          <StatusBadge tone={statusToneOf(row.phase)} label={statusLabel} />
          {meta.map((item, index) => (
            <span key={index}>{item}</span>
          ))}
        </div>
      </div>
    </li>
  )
}

/** Read-only official-plane tab. Never renders an action control. */
export function HostListView(props: HostListViewProps): JSX.Element {
  const { t, host, doc } = props
  const documentNames = new Set(doc.servers.map((server) => server.serverName))
  if (host.servers.length === 0) {
    return (
      <div data-mcp-host-view>
        <EmptyState title={t('host.emptyTitle')} body={t('host.emptyBody')} />
      </div>
    )
  }
  return (
    <div className={styles.section} data-mcp-host-view>
      <h2 className={styles.title}>{t('host.title')}</h2>
      <p className={styles.subtitle}>{t('host.subtitle')}</p>
      <p className={styles.subtitle}>{t('host.readonlyHint')}</p>
      {host.truncated && (
        <p className={styles.subtitle}>{t('host.truncated', { total: host.total, shown: host.servers.length })}</p>
      )}
      <ul className={styles.serverList} aria-label={t('host.title')}>
        {host.servers.map((row) => hostRow(t, row, documentNames.has(row.name)))}
      </ul>
    </div>
  )
}
