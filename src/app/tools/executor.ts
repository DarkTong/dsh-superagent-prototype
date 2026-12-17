/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, and reporting status. */
import { z } from 'zod'
import { liveTicket, type EngineForExecutor, type Ticket } from '../../core/index.ts'
import { IM_WORDS } from '../../infra/text.ts'
import { claimPull, readPull } from '../../sources/github-pull.ts'
import { claimMerge, readMerge } from '../../sources/gongfeng-pull.ts'
import type { SourceContext } from '../../sources/host.ts'
import { readResource, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { reportRelay, threadFollowedNotice } from '../notices.ts'
import { reportAccount } from '../report-drive.ts'
import { AnalysisSchema, analysisDelivery, crashParagraphReview } from '../analysis-report.ts'
import type { Sessions } from '../sessions.ts'
import { AcknowledgementSchema, readTool, tool, type Tool } from './tool.ts'

export interface ExecutorToolsHost {
  readonly stateDir: string
  readonly engine: Pick<EngineForExecutor, 'report' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext'>
  readonly store: Pick<Store, 'tickets' | 'replyStatus' | 'atomic'>
  readonly sessions: Pick<Sessions, 'relay' | 'notify'>
  readonly resources: ResourceHost
  /** GitHub Source context whose pull-request rules govern claiming a reported PR. */
  readonly github: SourceContext
  /** 工蜂 Source context whose merge-request rules govern claiming a reported merge request. */
  readonly gongfeng: SourceContext
  sendReplies(): Promise<void>
}

export function executorTools(host: ExecutorToolsHost, ticket: Ticket): Tool[] {
  const ticketId = ticket.id
  const reviewCrash = crashParagraphReview()
  return [
    readTool('Read ticket context. Follow next_offset and next_resource.',
      true, (resource, offset, limit, signal) => readResource(host.resources, resource, offset, limit, ticketId, signal)),
    tool({
      name: 'orchestrator_ack',
      description: 'Acknowledge one original human request before substantial work, as the replies section says; it posts as a reply to that message.',
      schema: z.object({
        trigger_id: z.string(),
        text: AcknowledgementSchema.describe(`At most ${IM_WORDS} words; Markdown is supported.`),
      }).strict(),
      execute: async args => {
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: args.trigger_id, text: args.text })
        if (reply.status !== 'sent') await host.sendReplies()
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id)!, reused: reply.reused }
      },
    }),
    tool({
      name: 'orchestrator_thread_unrelated',
      description: 'Stop following an attached thread that is not about this ticket, as the work section says; its own threads cannot be dropped.',
      schema: z.object({
        thread: z.string().min(1).describe('Thread key from trigger/<id>, e.g. feishu:<chat>:<root> or github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('One sentence on why the thread is not about this ticket.'),
      }).strict(),
      execute: async args => { host.engine.markUnrelated(ticketId, args.thread, args.reason); return { removed: true, thread: args.thread } },
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: 'Follow a related thread, such as an Issue or another PR, for context only.',
      schema: z.object({
        thread: z.string().describe('Thread key, such as github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('How it relates, in one sentence.'),
      }).strict(),
      execute: async args => host.store.atomic(() => {
        const at = args.thread.indexOf(':')
        if (at < 1 || at === args.thread.length - 1) throw new Error('A thread key is <source>:<id>, such as github:<number>')
        const followed = host.engine.followForContext(ticketId, { source: args.thread.slice(0, at), id: args.thread.slice(at + 1) })
        if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, args.thread, args.reason))
        return { followed, thread: args.thread }
      }),
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: 'Hand back a message that asks for work beyond this ticket or for another one, for a fresh assessment; once per message. queued is false while another ticket still decides it, and for a message that was never this ticket\'s to decide, such as a bot\'s, which is assessed without it.',
      schema: z.object({
        trigger_id: z.string().min(1),
        reason: z.string().trim().min(1).max(300).describe('One sentence on what it asks for beyond this ticket.'),
      }).strict(),
      execute: async args => ({ trigger_id: args.trigger_id, queued: host.engine.handback(ticketId, args.trigger_id, args.reason) }),
    }),
    tool({
      name: 'orchestrator_report',
      description: 'Report assignment status per work and handoff.',
      schema: z.object({
        state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped']),
        summary: z.string().min(1),
        analysis: AnalysisSchema.optional().describe(`Ready reports need four short lines (~60 Chinese characters). ${IM_WORDS} words including the link. `
          + 'Shorten IM or correct the same document and retry. Keep internal details in summary.'),
        human_action: z.string().trim().min(1).max(1000).nullish().describe('One concrete question for a person, also with state=progress; omit to keep the pending one, null to clear it.'),
        question_for_trigger_id: z.string().optional().describe('With human_action: the human message that raised the question, which is asked where that person wrote.'),
        pr_number: z.number().int().positive().nullish().describe('A GitHub ticket\'s PR: its source PR, or one by the agent account from a branch named after this ticket (DSH_SUPERAGENT_NAME).'),
        merge_request: z.number().int().positive().nullish().describe('A 工蜂 ticket\'s merge request iid: its source merge request, or one by the agent account from a branch named after this ticket (DSH_SUPERAGENT_NAME).'),
        reply_to_trigger_id: z.string().optional().describe('Original human question answered.'),
      }).strict(),
      execute: async (args, signal) => {
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) throw new Error('Ticket ended (its merge request or PR was closed, or work finished); do not resume it')
        if (args.analysis && args.state !== 'ready') throw new Error('Only a ready report can deliver analysis')
        // A ticket names the object its own Source binds; the other Source's field is refused rather than silently ignored.
        const gongfeng = sourceOf(current) === 'gongfeng'
        if (gongfeng && args.pr_number != null) throw new Error('This ticket follows a 工蜂 merge request: report merge_request, not pr_number')
        if (!gongfeng && args.merge_request != null) throw new Error('This ticket follows a GitHub PR: report pr_number, not merge_request')
        const merge = args.merge_request != null ? await readMerge(host.gongfeng, gongfengProject(host.gongfeng, current), args.merge_request, signal) : undefined
        if (args.merge_request != null && !merge) throw new Error(`Cannot verify 工蜂 merge request !${args.merge_request} in the ticket's project`)
        const pull = args.pr_number != null ? await readPull(host.github, args.pr_number, signal) : undefined
        const checkCurrent = () => {
          signal.throwIfAborted()
          const latest = host.store.tickets.get(ticketId)
          if (!latest || !liveTicket(latest) || latest.assignments.at(-1)?.state === 'ended'
            || latest.assignments.at(-1)?.id !== current.assignments.at(-1)?.id) {
            throw new Error('Ticket or assignment changed during report verification')
          }
        }
        const delivery = args.state === 'ready' ? await analysisDelivery(current, host.stateDir, args.analysis, {
          crash: reviewCrash, feishu: () => host.resources.commands.withSignal(signal),
          account: () => reportAccount(host.resources.store.settings()), checkCurrent,
        }) : undefined
        if (delivery) checkCurrent()
        // Claim the object, record the report, and queue the relay atomically so a rejected claim or invalid report leaves no partial state.
        return host.store.atomic(() => {
          const refused = pull ? claimPull(host.github, ticketId, pull) : merge ? claimMerge(host.gongfeng, ticketId, merge) : undefined
          if (refused) throw new Error(refused)
          const report = { state: args.state, summary: args.summary, ...(delivery ? { delivery } : {}),
            ...(args.human_action !== undefined ? { question: args.human_action } : {}),
            ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
            ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}) }
          const updated = host.engine.report(ticketId, report)
          const relay = reportRelay(updated, report)
          if (relay) host.sessions.relay(relay.id, relay.text)
          const notification = relay ? 'orchestrator' : 'internal_only'
          return { reported: true, notification, ...(updated.attention ? { attention: updated.attention } : {}) }
        })
      },
    }),
  ]
}
/** The Source a ticket started on, which decides whether it binds a GitHub PR or a 工蜂 merge request. */
const sourceOf = (ticket: Ticket): string => ticket.mandate.actor.source
/** Resolve the original project's identity before interpreting its project-local iid. */
function gongfengProject(gongfeng: SourceContext, ticket: Ticket) {
  const projects = gongfeng.deployment.gongfeng?.projects ?? []
  const meta = gongfeng.triggers.get(ticket.origin.triggerId)?.meta ?? ticket.mandate.basis.scope
  const matches = projects.filter(p => (meta?.project == null || meta.project === p.path)
    && (meta?.projectId == null || String(meta.projectId) === String(p.id)))
  if (matches.length !== 1) throw new Error('Cannot resolve the original 工蜂 project for this ticket')
  return matches[0]!
}
