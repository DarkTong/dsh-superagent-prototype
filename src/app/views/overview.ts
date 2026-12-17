/** Overview view: active system problems, tickets awaiting human action, executor load, and 24-hour trigger flow. */
import { reasonText, ticketStage } from '../../core/index.ts'
import type { Health } from '../../sources/host.ts'
import type { SetupProblem } from '../../setup.ts'
import { fixedAssessment, reportOwner } from '../fixed-assessment.ts'
import { anyoneAllowed, settingsPolicy } from '../../policy.ts'
import type { Store } from '../store.ts'
import { dayAgo, newestFirst, ownersOf, snapshot, threadSummary, type ViewHost } from './records.ts'
import { sourceHealth, type HealthMap } from './sources.ts'
import { ticketRow, type ExecutorLoad } from './tickets.ts'
import { preview } from './text.ts'

/** Filter at trigger granularity, including when an Eval held several unrelated messages. */
export function unjudged(store: Store, since = '') {
  const owners = ownersOf(store)
  return store.read.unresolved(since).flatMap(({ decision, triggerId }) => {
    if (decision.dismissedTriggers?.includes(triggerId)) return []
    const thread = store.threads.get(decision.threadKey), trigger = store.triggers.get(triggerId)
    if (!thread || !trigger || thread.evaluating?.triggerIds.includes(triggerId) || thread.pending.includes(triggerId)) return []
    if (owners(trigger).length || store.triggers.disposition(triggerId)?.acked?.length) return []
    return [{ thread, decision, trigger }]
  })
}
/** Health reports the last hour. The actionable list has no time cutoff. */
export function evalsHealth(store: Store, now = Date.now()): Health {
  const since = new Date(now - 3_600_000).toISOString()
  const open = unjudged(store, since)
  if (!open.length) return { state: 'ready', detail: 'No unavailable Eval in the last hour' }
  const latest = open[0]!.decision
  return { state: 'error', at: latest.at, detail: `${open.length} Eval(s) unavailable in the last hour without a later judgement; `
    + `the latest on ${latest.threadKey}: ${reasonText(latest.reason)}` }
}
/**
 * Builds the operator overview: active system problems, tickets awaiting human action, executor load, and 24-hour trigger flow.
 * @param setup - Setup problem to surface first (where setup stopped, or a Source paused by setup).
 */
export function overview(host: ViewHost, health: HealthMap, policyVersionValue: string, load: ExecutorLoad, setup?: SetupProblem,
  models?: ReturnType<import('../model-recovery.ts').ModelRecovery['view']>) {
  const { store, sources } = host
  const view = snapshot(host)
  const settings = store.settings()
  const policy = settingsPolicy(settings, sources)
  const now = new Date().toISOString(), since = dayAgo()
  const evaluating = store.threads.active().filter(thread => thread.evaluating)
  const instances = sources.instances()
  const running = instances.filter(instance => instance.enabled && instance.installed).map(instance => sourceHealth(sources, instance, health))
  // Exclude source-owned and policy-sync health entries so only core runtime errors surface as `runtime-error`.
  const sourceParts = new Set(instances.flatMap(instance => sources.kind(instance.kind)?.health ?? []))
  const problems = [
    ...(setup ? [{ kind: 'setup' as const, ...setup }] : []),
    ...(running.length ? [] : [{ kind: 'no-source' as const }]),
    // Only allowed senders can originate work, so empty allowlists mean no request can ever become a ticket.
    ...(anyoneAllowed(settings) ? [] : [{ kind: 'no-allowed' as const }]),
    ...running.flatMap(source => source.health.filter(item => item.state === 'error').map(item => ({ kind: 'source-error' as const, source: { id: source.id, title: source.title, health: item } }))),
    ...(settings.paused ? [{ kind: 'executor-paused' as const }] : []),
    // Unavailable Evals behind the `evals` health entry are listed individually as `eval-unavailable` below.
    ...Object.entries(health).filter(([name, item]) => item.state === 'error' && !sourceParts.has(name) && !name.startsWith('sync:')
      && name !== 'evals')
      .map(([name, item]) => ({ kind: 'runtime-error' as const, name, detail: item.detail })),
    ...evaluating.filter(thread => thread.evaluating!.delivered && !thread.evaluating!.pausedAt && thread.evaluating!.deadline < now)
      .map(thread => ({ kind: 'eval-overdue' as const, thread: threadSummary(view, thread) })),
    ...unjudged(store).map(({ thread, decision, trigger }) => {
      const tickets = thread.subscriptions.flatMap(id => store.tickets.get(id) ?? [])
      const gate = policy.gate(trigger, thread, tickets)
      const forecast = !gate.admissible ? 'ignore' as const
        : gate.strength === 'inferred' && !tickets.length ? fixedAssessment(settings, trigger, key => reportOwner(store, key))?.kind : undefined
      return { kind: 'eval-unavailable' as const, decisionId: decision.id, at: decision.at,
        thread: { ...threadSummary(view, thread), title: preview(trigger.text, 100) || thread.key },
        reason: decision.reason, triggerId: trigger.id, forecast, batch: decision.triggerIds.length > 1 }
    }),
    ...store.read.failingReplies().map(item => ({ kind: 'outgoing' as const, outgoing: { id: item.id, channel: item.channel,
      text: preview(item.text),
      attempts: item.attempts, error: item.error } })),
  ]
  const open = store.tickets.open().sort(newestFirst)
  const stats = Object.values(store.read.triggerStats(since))
  const received = stats.reduce((sum, item) => sum + item.received, 0), filtered = stats.reduce((sum, item) => sum + item.filtered, 0)
  const judgement = store.read.flow(since)
  return {
    ...models ? { models } : {}, problems,
    person: open.filter(ticket => ticketStage(ticket).stage === 'person').map(ticket => ticketRow(view, ticket)),
    executor: { ...load, maxWorkers: settings.executor.maxWorkers, idle: open.filter(ticket => ticketStage(ticket).stage === 'idle').length },
    flow: { received, filtered, triggers: received - filtered, judged: judgement.judged, accepted: judgement.accepted,
      evaluating: evaluating.length, dropped: store.read.droppedSince(since) },
    policyVersion: policyVersionValue,
  }
}
export type OverviewView = ReturnType<typeof overview>
