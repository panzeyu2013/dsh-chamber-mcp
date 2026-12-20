import { useEffect, useId, useRef, type ReactNode } from 'react'
import type { SectionT } from '../section.js'
import { CheckboxControl, InlineNotice, Modal, StatusBadge } from '../components/ui.js'
import { cx, styles } from '../styles.js'
import {
  blockedMessage,
  importGroupsOf,
  importItemsOf,
  isImportable,
  isStdioImport,
  pickedImportItems,
  sameNameItemIds,
  skipKey,
  sourceLabelKey,
  sourceStateMessage,
  summarizeImportResults,
  workspaceCountOf,
} from '../import-flow.js'
import type { ImportDialogState } from '../import-flow.js'
import type { ImportDefinitionView, ImportSourceView } from '../../shared/wire.js'

export interface ImportDialogProps {
  t: SectionT
  state: ImportDialogState
  writable: boolean
  onClose(): void
  onScanAgain(): void
  onTogglePick(id: string): void
  onEnterRisk(): void
  onRiskCancel(): void
  onRiskAck(next: boolean): void
  onConfirmImport(): void
  onDone(): void
}

type Command = Extract<ImportDefinitionView, { transport: 'stdio' }>

function commandDetails(t: SectionT, command: Command): ReactNode {
  return (
    <>
      <div>
        <code className={styles.configValue}>{command.command}</code>
        {command.args?.map((arg, index) => (
          <span key={index}>
            {' '}
            <code className={styles.configValue}>{arg}</code>
          </span>
        ))}
      </div>
      {command.cwd !== undefined && (
        <div>
          <span className={styles.hint}>{t('importScan.riskCwdLabel')}: </span>
          <code className={styles.configValue}>{command.cwd}</code>
        </div>
      )}
    </>
  )
}

function sourceView(
  t: SectionT,
  idPrefix: string,
  source: ImportSourceView,
  state: Extract<ImportDialogState, { phase: 'preview' }>,
  sameName: ReadonlySet<string>,
  disabled: boolean,
  onTogglePick: (id: string) => void,
): ReactNode {
  const titleId = idPrefix + '-title-' + source.kind
  const status = sourceStateMessage(source)
  const groups = importGroupsOf(source)
  return (
    <section
      key={source.kind}
      className={styles.importSource}
      aria-labelledby={titleId}
      data-import-source={source.kind}
      data-import-state={source.state}
    >
      <h3 id={titleId} className={styles.importSourceTitle}>
        {t(sourceLabelKey(source.kind))}
      </h3>
      <p className={styles.importSourcePath}>{source.path}</p>
      {status !== undefined ? (
        <div
          className={source.state === 'unreadable' ? styles.fieldProblem : styles.hint}
          role={source.state === 'unreadable' ? 'alert' : undefined}
        >
          {t(status.key, status.params)}
        </div>
      ) : (
        groups.map((group, groupIndex) => {
          const groupTitleId =
            group.project === undefined
              ? undefined
              : idPrefix + '-project-' + source.kind + '-' + groupIndex
          return (
            <div
              key={group.project === undefined ? 'user' : 'project:' + group.project}
              className={styles.importGroup}
              role={group.project === undefined ? undefined : 'group'}
              aria-labelledby={groupTitleId}
            >
              {group.project !== undefined && (
                <h4 id={groupTitleId} className={styles.importGroupTitle} title={group.project}>
                  {t('importScan.project', { project: group.label })}
                </h4>
              )}
              <ul className={styles.importList}>
                {group.items.map((item, index) => {
                  const itemId = idPrefix + '-item-' + source.kind + '-' + groupIndex + '-' + index
                  const blocked = item.blocked
                  const importable = isImportable(item)
                  const definition = importable ? item.definition : undefined
                  const checked = state.picks.has(item.id)
                  const tags: ReactNode[] = []
                  const described: string[] = []
                  const reasonId = itemId + '-reason'
                  const disabledId = itemId + '-disabled'
                  const sameId = itemId + '-same'
                  const targetId = itemId + '-target'
                  if (definition !== undefined) described.push(targetId)
                  const duplicateName = blocked === undefined && sameName.has(item.id)
                  if (blocked !== undefined) {
                    tags.push(<span key="blocked" className={styles.tag}>{t('importScan.tag.blocked')}</span>)
                    described.push(reasonId)
                  } else {
                    if (item.disabled) {
                      tags.push(<span key="disabled" className={styles.tag}>{t('importScan.tag.disabled')}</span>)
                      described.push(disabledId)
                    }
                    if (duplicateName) {
                      tags.push(<span key="same" className={styles.tag}>{t('importScan.tag.sameName')}</span>)
                      described.push(sameId)
                    }
                  }
                  return (
                    <li
                      key={source.kind + ':' + item.id + ':' + index}
                      className={styles.importRow}
                      data-import-item={item.id}
                      data-import-status={
                        blocked !== undefined ? 'blocked' : item.disabled ? 'disabled' : 'importable'
                      }
                      data-import-project={item.project}
                    >
                      <input
                        id={itemId}
                        type="checkbox"
                        className={styles.checkboxInput}
                        checked={importable && checked}
                        disabled={!importable || disabled}
                        aria-describedby={described.length > 0 ? described.join(' ') : undefined}
                        onChange={() => onTogglePick(item.id)}
                      />
                      <div className={styles.importRowMain}>
                        <div className={styles.importRowHead}>
                          <label htmlFor={itemId} className={styles.importRowName}>
                            {item.name}
                          </label>
                          {definition && (
                            <span className={styles.tag}>
                              {t(definition.transport === 'stdio' ? 'transport.stdio' : 'transport.http')}
                            </span>
                          )}
                          {tags.length > 0 && <span className={styles.importTags}>{tags}</span>}
                        </div>
                        {definition && (
                          <div id={targetId} className={styles.importCommand}>
                            {definition.transport === 'stdio'
                              ? commandDetails(t, definition)
                              : <code className={styles.configValue}>{definition.url}</code>}
                          </div>
                        )}
                        {blocked !== undefined && (
                          <div id={reasonId} className={styles.fieldProblem} tabIndex={0}>
                            {(() => {
                              const message = blockedMessage(blocked)
                              return t(message.key, message.params)
                            })()}
                          </div>
                        )}
                        {blocked === undefined && item.disabled && (
                          <div id={disabledId} className={styles.hint}>
                            {t('importScan.disabledHint')}
                          </div>
                        )}
                        {duplicateName && (
                          <div id={sameId} className={styles.hint}>
                            {t('importScan.sameNameHint')}
                          </div>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            </div>
          )
        })
      )}
    </section>
  )
}

/** Host-file import dialog: scanning → preview (risk step inline) → results. */
export function ImportDialog(props: ImportDialogProps): ReactNode {
  const { t, state } = props
  const idPrefix = useId()
  const previousRisk = useRef<'idle' | 'confirming' | 'none'>('none')
  const previousPhase = useRef<ImportDialogState['phase'] | null>(null)
  const previousScan = useRef(0)
  const statusRef = useRef<HTMLParagraphElement | null>(null)
  const retryRef = useRef<HTMLButtonElement | null>(null)
  const doneRef = useRef<HTMLButtonElement | null>(null)
  const primaryRef = useRef<HTMLButtonElement | null>(null)
  const riskAckRef = useRef<HTMLInputElement | null>(null)
  const resultsId = idPrefix + '-results'
  const riskPhase = state.phase === 'preview' ? state.risk.phase : 'none'
  const scanNumber = state.phase === 'preview' ? state.scan : 0

  useEffect(() => {
    if (typeof document === 'undefined') return
    const prevPhase = previousPhase.current
    const prevScan = previousScan.current
    previousPhase.current = state.phase
    if (state.phase === 'preview') previousScan.current = state.scan
    if (state.phase === 'scanning') {
      statusRef.current?.focus()
      return
    }
    if (state.phase === 'done') {
      doneRef.current?.focus()
      return
    }
    if (state.phase === 'failed') {
      retryRef.current?.focus()
      return
    }
    if (state.phase !== 'preview') return
    if (state.risk.phase === 'confirming') {
      if (document.activeElement !== riskAckRef.current) riskAckRef.current?.focus()
      previousRisk.current = 'confirming'
      return
    }
    if (previousRisk.current === 'confirming') {
      previousRisk.current = 'idle'
      primaryRef.current?.focus()
      return
    }
    previousRisk.current = 'idle'
    if (prevPhase === 'scanning' || prevScan !== state.scan) {
      const surface = primaryRef.current?.closest<HTMLElement>('[role="dialog"]') ?? null
      const first = surface?.querySelector<HTMLInputElement>('input[type="checkbox"]:not([disabled])')
      if (first !== null && first !== undefined) {
        first.focus()
        return
      }
      if (primaryRef.current !== null && !primaryRef.current.disabled) {
        primaryRef.current.focus()
        return
      }
      surface?.querySelector<HTMLElement>('button:not([disabled])')?.focus()
    }
  }, [state.phase, riskPhase, scanNumber])

  if (state.phase === 'closed') return null

  const importing = state.phase === 'preview' && state.importing
  const riskConfirming = state.phase === 'preview' && state.risk.phase === 'confirming'
  const modalClose =
    state.phase === 'done' ? props.onDone : riskConfirming ? props.onRiskCancel : props.onClose

  let body: ReactNode
  let actions: ReactNode
  let describedBy: string | undefined

  if (state.phase === 'scanning') {
    body = (
      <p ref={statusRef} tabIndex={-1} className={styles.hint} role="status">
        {t('importScan.scanning')}
      </p>
    )
    actions = (
      <button type="button" className={cx(styles.button, styles.buttonOutline)} onClick={props.onClose}>
        {t('importScan.close')}
      </button>
    )
  } else if (state.phase === 'failed') {
    body = (
      <div className={styles.importBody}>
        <InlineNotice tone="error">{t(state.messageKey)}</InlineNotice>
        <p className={styles.hint}>{t('importScan.localHint')}</p>
        {state.stale && <InlineNotice tone="warn">{t('importScan.stale')}</InlineNotice>}
      </div>
    )
    actions = (
      <>
        <button type="button" className={cx(styles.button, styles.buttonOutline)} onClick={props.onClose}>
          {t('importScan.close')}
        </button>
        <button
          ref={retryRef}
          type="button"
          className={cx(styles.button, styles.buttonPrimary)}
          disabled={!props.writable}
          onClick={props.onScanAgain}
        >
          {t('action.retry')}
        </button>
      </>
    )
  } else if (state.phase === 'done') {
    const summary = summarizeImportResults(state.results)
    const summaryId = idPrefix + '-summary'
    body = (
      <div className={styles.importBody}>
        <div id={summaryId} role="status" className={styles.field}>
          <h3 className={styles.fieldLabel}>{t('importScan.result.title')}</h3>
          <p className={styles.importSummary}>
            {t('importScan.result.summary', { imported: summary.imported, skipped: summary.skipped })}
          </p>
          <p className={styles.importSummary}>
            {t('importScan.result.enabledAll', { count: state.enabledWorkspaces })}
          </p>
          {state.enabledWorkspaces === 0 && (
            <p className={styles.hint}>{t('importScan.result.enabledNone')}</p>
          )}
          <p className={styles.hint}>{t('importScan.result.futureHint')}</p>
          <p className={styles.hint}>{t('importScan.result.outsideHint')}</p>
        </div>
        <ul id={resultsId} className={styles.importResultList} aria-label={t('importScan.result.title')}>
          {state.results.map((result, index) => (
            <li
              key={result.id + ':' + result.status + ':' + index}
              className={styles.importResultItem}
              data-import-result-id={result.id}
              data-import-status={result.status}
            >
              <div className={styles.importRowHead}>
                <StatusBadge
                  tone={result.status === 'imported' ? 'ok' : 'idle'}
                  label={t(result.status === 'imported' ? 'importScan.result.imported' : 'importScan.result.skipped')}
                />
                <span className={styles.importRowName}>{result.name}</span>
              </div>
              {result.status === 'skipped' && (
                <div className={styles.hint}>{t(skipKey(result.code))}</div>
              )}
            </li>
          ))}
        </ul>
      </div>
    )
    describedBy = [summaryId, resultsId].join(' ')
    actions = (
      <>
        {summary.skipped > 0 && (
          <button
            type="button"
            className={cx(styles.button, styles.buttonOutline)}
            onClick={props.onScanAgain}
          >
            {t('importScan.rescan')}
          </button>
        )}
        <button
          ref={doneRef}
          type="button"
          className={cx(styles.button, styles.buttonPrimary)}
          aria-describedby={describedBy}
          onClick={props.onDone}
        >
          {t('importScan.result.done')}
        </button>
      </>
    )
  } else {
    const commands = pickedImportItems(state.sources, state.picks).filter(isStdioImport)
    if (state.risk.phase === 'confirming') {
      const riskTitleId = idPrefix + '-risk-title'
      const riskBodyId = idPrefix + '-risk-body'
      const riskCommandsId = idPrefix + '-risk-commands'
      body = (
        <div className={styles.field}>
          <h3 id={riskTitleId} className={styles.fieldLabel}>{t('importScan.riskTitle')}</h3>
          <p id={riskBodyId} className={styles.hint}>{t('importScan.riskBody')}</p>
          <p className={styles.fieldLabel}>{t('importScan.riskCommands')}</p>
          <ul id={riskCommandsId} className={styles.importCommands}>
            {commands.map((command) => (
              <li key={command.id} className={styles.importCommand}>
                <span className={styles.hint}>{command.name}</span>
                {commandDetails(t, command.definition)}
              </li>
            ))}
          </ul>
          <CheckboxControl
            inputRef={riskAckRef}
            checked={state.risk.acknowledged}
            disabled={state.importing || !props.writable}
            describedBy={[riskTitleId, riskBodyId, riskCommandsId].join(' ')}
            label={t('importScan.riskAck')}
            onChange={props.onRiskAck}
          />
        </div>
      )
      actions = (
        <>
          <button
            type="button"
            className={cx(styles.button, styles.buttonOutline)}
            disabled={state.importing}
            onClick={props.onRiskCancel}
          >
            {t('action.cancel')}
          </button>
          <button
            type="button"
            className={cx(styles.button, styles.buttonPrimary)}
            disabled={!state.risk.acknowledged || state.importing || !props.writable}
            onClick={props.onConfirmImport}
          >
            {t('importScan.import', { count: state.picks.size })}
          </button>
        </>
      )
    } else {
      const workspaceCount = workspaceCountOf(state.workspaceIds)
      const sameName = sameNameItemIds(state.sources)
      const items = importItemsOf(state.sources)
      const noneImportable = items.every((item) => !isImportable(item))
      body = (
        <div className={styles.importBody}>
          <p className={styles.hint}>{t('importScan.intro')}</p>
          <p className={styles.hint}>
            {workspaceCount > 0
              ? t('importScan.enableAllHint', { count: workspaceCount })
              : t('importScan.enableNoneHint')}
          </p>
          {state.stale && <InlineNotice tone="warn">{t('importScan.stale')}</InlineNotice>}
          {state.failureKey !== undefined && <InlineNotice tone="error">{t(state.failureKey)}</InlineNotice>}
          {!props.writable && <InlineNotice tone="warn">{t('state.readonly')}</InlineNotice>}
          {state.importing && (
            <p className={styles.hint} role="status">
              {t('importScan.importing')}
            </p>
          )}
          {noneImportable && (
            <div className={styles.hint}>
              {t('importScan.noImportable')} {t('importScan.localHint')}
            </div>
          )}
          {state.sources.map((source) =>
            sourceView(
              t,
              idPrefix,
              source,
              state,
              sameName,
              state.importing || !props.writable,
              props.onTogglePick,
            ),
          )}
        </div>
      )
      const primaryLabel = state.importing
        ? t('importScan.importing')
        : t('importScan.import', { count: state.picks.size })
      actions = (
        <>
          <button
            type="button"
            className={cx(styles.button, styles.buttonOutline)}
            disabled={state.importing}
            onClick={props.onClose}
          >
            {t('action.cancel')}
          </button>
          <button
            type="button"
            className={cx(styles.button, styles.buttonOutline)}
            disabled={state.importing}
            onClick={props.onScanAgain}
          >
            {t('importScan.rescan')}
          </button>
          <button
            ref={primaryRef}
            type="button"
            className={cx(styles.button, styles.buttonPrimary)}
            disabled={state.picks.size === 0 || state.importing || !props.writable}
            aria-busy={state.importing || undefined}
            onClick={() => {
              if (commands.length > 0) props.onEnterRisk()
              else props.onConfirmImport()
            }}
          >
            {primaryLabel}
          </button>
        </>
      )
    }
  }

  return (
    <Modal
      open
      wide
      title={t('importScan.title')}
      onClose={modalClose}
      closeLabel={t('importScan.close')}
      pending={importing}
      actions={actions}
    >
      {body}
    </Modal>
  )
}
