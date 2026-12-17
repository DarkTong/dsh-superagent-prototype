/** Overview page: pending Tickets requiring human action, active system problems, 24-hour flow counts, and Executor load. */
import { useState, type ReactNode } from 'react'
import type { ApiResponse } from '../app/api.ts'
import { usePoll, type Problem } from './api.ts'
import { Button, Icon } from './controls.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { setupPage, settingsRoute, type Route } from './route.ts'
import { TicketLine } from './rows.tsx'
import { healthText, localized, reasonLabel, valueLabel, readableMarkers } from './text.ts'
import { CheckSetupButton, ConfirmButton, Hint, LoadState, Section, SetupMessage } from './widgets.tsx'

function ProblemLine({ problem, onChanged, version }: { problem: Problem; onChanged: () => Promise<void>; version?: string }) {
  const { t, call, navigate } = usePanel()
  const post = useAction((request: () => Promise<unknown>) => request(), { reload: onChanged })
  const row = (title: string, detail: ReactNode, route: Route | undefined, hint?: string, actions?: ReactNode) => <li
    className="dt-row dt-link dt-att dt-att-error">
    <div className="dt-row-main">
      <div className="dt-att-what">{route ? <button type="button" className="dt-open dt-open-wrap"
        onClick={() => navigate(route)}>{title}</button> : title}</div>
      {detail}{hint && <Hint>{hint}</Hint>}{actions && <div className="dt-row-meta dt-row-buttons">{actions}</div>}
    </div>
  </li>
  const go = (label: string, route: Route) => <Button variant="outline" size="sm" icon={<Icon name="settings"
    size={14} />} onClick={() => navigate(route)}>{label}</Button>
  const raw = (text: string | undefined) => text && <p className="dt-error dt-clamp dt-mono">{text}</p>
  const worded = (text: string) => <p className="dt-error">{text}</p>
  switch (problem.kind) {
    // A failed optional Source's account check pauses only that Source; other setup problems halt the entire service.
    case 'setup': return row(t(problem.place === 'feishu' ? 'problemSetupFeishu' : 'problemSetup'), <p className="dt-error"><SetupMessage
      problem={problem} /></p>,
      setupPage(problem.place), t(`problemSetupFix.${problem.place}`), <CheckSetupButton />)
    case 'no-source': return row(t('problemNoSource'), undefined, settingsRoute('source'), undefined, go(t('actionOpenSources'),
      settingsRoute('source')))
    case 'no-allowed': return row(t('problemNoAllowed'), undefined, settingsRoute('eval'), undefined, go(t('actionAddAllowed'),
      settingsRoute('eval')))
    case 'executor-paused': return row(t('problemPaused'), undefined, { page: 'execution' }, undefined,
      <ConfirmButton variant="outline" icon="play" label={t('resumeProcessing')} title={t('resumeProcessing')}
        message={t('resumeProcessingConfirm')}
        onConfirm={async () => { await call('POST executor/pause', { body: { paused: false } }); await onChanged() }} />)
    case 'runtime-error': return row(t('problemRuntime', { name: valueLabel(t, 'health', problem.name) }), raw(problem.detail), undefined)
    case 'source-error': {
      const health = problem.source.health
      return row(t('sourceError', { source: localized(t, problem.source.title) }), health.code ? worded(healthText(t, health))
        : raw(health.detail), { page: 'source' }, t('sourceErrorHint'))
    }
    case 'eval-overdue': return row(t('problemEvalOverdue', { thread: readableMarkers(t, problem.thread.title) }), undefined, { page: 'trigger',
      id: problem.thread.key })
    case 'eval-unavailable': return row(t('problemEvalUnavailable', { thread: readableMarkers(t, problem.thread.title) }), raw(reasonLabel(t,
      problem.reason)),
      { page: 'trigger', id: problem.thread.key, query: { trigger: problem.triggerId } }, undefined, <>
        <Button variant="outline" size="sm" icon={<Icon name="refresh" size={14} />} disabled={post.busy}
          onClick={() => { void post.run(() => call('POST triggers/:id/requeue', { id: problem.triggerId })) }}>{t('requeue')}</Button>
        <Button variant="outline" size="sm" icon={<Icon name="dismiss" size={14} />} disabled={post.busy}
          onClick={() => { void post.run(() => problem.batch && version ? call('POST evaluations/review', { body: {
            policyVersion: version, action: 'dismiss', items: [{ triggerId: problem.triggerId, decisionId: problem.decisionId }] } })
            : call('POST decisions/:id/dismiss', { id: problem.decisionId })) }}>{t('dismiss')}</Button>
      </>)
    case 'outgoing': return row(t('problemReply', { source: valueLabel(t, 'source', problem.outgoing.channel.source),
      attempts: problem.outgoing.attempts }),
      raw(problem.outgoing.error), undefined)
  }
}

type Overview = ApiResponse<'GET overview'>
type Unresolved = Extract<Problem, { kind: 'eval-unavailable' }>
const routeName = (m?: { provider: string; model: string; reasoningEffort?: string } | null) =>
  m ? [m.provider, m.model, m.reasoningEffort].filter(Boolean).join(' / ') : '—'
const stamp = (time?: number) => time ? new Date(time).toLocaleString() : '—'

function Models({ models, reload }: { models: NonNullable<Overview['models']>; reload: () => Promise<void> }) {
  const { t, call, navigate } = usePanel()
  const incident = models.incident
  return <Section title={t('modelStatus')} action={<Button variant="ghost" size="sm"
    onClick={() => navigate(settingsRoute('eval'))}>{t('assessorModel')}</Button>}>
    <div className="dt-flow">{t('actualModel')} <strong>{routeName(models.actual)}</strong> · {t('lastSuccessAt')} {stamp(models.lastSuccess)}</div>
    <Hint>{t('configuredModel')} {routeName(models.primary)} · {t('workerDefault')} {routeName(models.executor)}</Hint>
    {incident && <div className="dt-row dt-att dt-att-error">
      <div className="dt-row-main">
        <strong>{t(`incident.${incident.kind}`)} {incident.status} · {t(`phase.${incident.phase}`)}</strong>
        <p>{routeName(incident.failed)} · {stamp(incident.since)} × {incident.failures}
          {incident.phase === 'wait' && ' → ' + stamp(incident.next)}</p>
        {incident.phase === 'blocked' && <ConfirmButton label={t('retryModel')} title={t('retryModel')} message={t('retryModelHint')}
          onConfirm={async () => { await call('POST models/recover'); await reload() }} />}
      </div>
    </div>}
    {models.waiting.length > 0 && <details><summary>{t('waitingAssessments')} · {models.waiting.length}</summary>
      {models.waiting.map(item => <div key={item.id}><button className="dt-textlink" type="button"
        onClick={() => navigate({ page: 'trigger', id: item.thread, query: { trigger: item.id } })}>{item.title}</button></div>)}
    </details>}
    {!!models.workers.length && <details><summary>{t('workerIssues')} · {models.workers.length}</summary>
      {models.workers.map(item => <p key={item.id}>
        <button className="dt-textlink" type="button" onClick={() => navigate({ page: 'execution', id: item.id })}>{item.title}</button>
        {' · '}{t(`incident.${item.kind}`)} {item.status}{item.retryAt && ' → ' + stamp(item.retryAt)}
      </p>)}</details>}
    {!!models.history?.length && <details><summary>{t('recoveredHistory')} · {models.history.length}</summary>
      {models.history.map(row => <p key={row.since}>{t(`incident.${row.kind}`)} {row.status} · {routeName(row.failed)}
        {' · '}{stamp(row.since)} → {stamp(row.resolved)}</p>)}</details>}
  </Section>
}

function Reviews({ rows, reload, version }: { rows: Unresolved[]; reload: () => Promise<void>; version: string }) {
  const { call, t, notify } = usePanel()
  const [checked, setChecked] = useState<string[]>([])
  const [preview, setPreview] = useState<{ rows: Unresolved[]; version: string }>()
  const selected = rows.filter(row => checked.includes(row.triggerId))
  const action = useAction(async (kind: 'retry' | 'dismiss') => {
    if (!preview) return
    const result = await call('POST evaluations/review', { body: { policyVersion: preview.version, action: kind,
      items: preview.rows.map(({ triggerId, decisionId }) => ({ triggerId, decisionId })) } })
    notify(t('batchResult', result))
    setPreview(undefined)
    setChecked([])
    await reload()
  })
  const forecast = (row: Unresolved) => t(row.forecast === 'accept' ? 'predictAccept' : row.forecast === 'ignore'
    ? 'predictIgnore' : row.forecast === 'unavailable' ? 'predictBlocked' : 'predictModel')
  return <Section title={t('outstandingReviews')} count={rows.length}>
    {preview ? <>
      <Hint>{t('batchHint')}</Hint>
      <ol>{preview.rows.map(row => <li key={row.triggerId}>{forecast(row)} · {row.thread.title}</li>)}</ol>
      <div className="dt-actions">
        <Button size="sm" disabled={action.busy} onClick={() => void action.run('retry')}>{t('batchRetry')}</Button>
        <Button variant="outline" size="sm" disabled={action.busy} onClick={() => void action.run('dismiss')}>{t('batchDismiss')}</Button>
        <Button variant="ghost" size="sm" disabled={action.busy} onClick={() => setPreview(undefined)}>{t('cancel')}</Button>
      </div>
    </> : <>
      <div className="dt-actions">
        <label><input type="checkbox" checked={selected.length === Math.min(200, rows.length)}
          onChange={event => setChecked(event.target.checked ? rows.slice(0, 200).map(row => row.triggerId) : [])} />{t('reviewAll')}</label>
        <Button size="sm" variant="outline" disabled={!selected.length}
          onClick={() => setPreview({ rows: selected, version })}>{t('batchReview')} ({selected.length})</Button>
      </div>
      {rows.map(row => <div key={row.triggerId}>
        <label className="dt-flow"><input type="checkbox" checked={checked.includes(row.triggerId)}
          disabled={selected.length >= 200 && !checked.includes(row.triggerId)}
          onChange={event => setChecked(event.target.checked ? [...checked, row.triggerId] : checked.filter(id => id !== row.triggerId))} />
          {forecast(row)} · {stamp(Date.parse(row.at))}</label>
        <ul className="dt-list dt-cards"><ProblemLine problem={row} onChanged={reload} version={version} /></ul>
      </div>)}
    </>}
  </Section>
}

export function OverviewPage() {
  const { t, call, navigate } = usePanel()
  const { setup } = usePanelData()
  const { data, error, reload } = usePoll(() => call('GET overview'), [])
  if (!data) return <LoadState error={error} loading />
  const reviews = data.problems.filter((p): p is Unresolved => p.kind === 'eval-unavailable')
  const others = data.problems.filter(p => p.kind !== 'eval-unavailable')
  const stat = (label: string, value: ReactNode, route?: Route) => <span className="dt-stat">
    <span className="dt-stat-label">{label}</span>
    {route ? <button type="button" className="dt-textlink dt-stat-value" onClick={() => navigate(route)}>{value}</button> : <span
      className="dt-stat-value">{value}</span>}
  </span>
  const more = (route: Route) => <button type="button" className="dt-textlink dt-more-link"
    onClick={() => navigate(route)}>{t('details')}</button>
  return <>
    {error && <LoadState error={error} loading={false} />}
    {data.models && <Models models={data.models} reload={reload} />}
    <Section title={t('pendingTickets')} count={data.person.length}>
      {data.person.length ? <ul className="dt-list dt-cards">{data.person.map(ticket => <TicketLine key={ticket.id} ticket={ticket} question
        onChanged={reload} />)}</ul>
        : <Hint>{t('needsYouNone')}</Hint>}
    </Section>
    {reviews.length > 0 && <Reviews rows={reviews} version={data.policyVersion} reload={reload} />}
    {others.length > 0 && <Section title={t('problems')} count={others.length}>
      <ul className="dt-list dt-cards">{others.map((problem, index) => <ProblemLine key={index} problem={problem}
        onChanged={reload} />)}</ul>
    </Section>}
    <Section title={t('lastDay')} action={more({ page: 'trigger', query: { filter: 'recent' } })}>
      {/* Received and evaluated counts operate on Triggers rather than Threads or Decisions, so they do not link to filtered views. */}
      <div className="dt-stats">
        {stat(t('flowReceivedLabel'), data.flow.received)}
        {stat(t('flowFilteredLabel'), data.flow.filtered, data.flow.filtered ? { page: 'source' } : undefined)}
        {stat(t('flowJudgedLabel'), data.flow.judged)}
        {stat(t('flowAcceptedLabel'), data.flow.accepted, { page: 'eval', query: { window: '24h' } })}
        {data.flow.dropped > 0 && stat(t('flowDroppedLabel'), data.flow.dropped, { page: 'source' })}
      </div>
    </Section>
    <Section title={t('term.executor')} action={more({ page: 'execution' })}>
      {/* Pauses surface in `problems` above, so Executor counts render the same in both states; while setup waits, nothing runs. */}
      {setup?.problem ? <Hint>{t('executorWaitingSetup')}</Hint> : <div className="dt-stats">
        {stat(t('executingLabel'), `${data.executor.running} / ${data.executor.maxWorkers}`)}
        {stat(t('queuedLabel'), data.executor.queued)}
        {stat(t('idleLabel'), data.executor.idle)}
      </div>}
    </Section>
  </>
}
