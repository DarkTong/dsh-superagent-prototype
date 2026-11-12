/** Closing the 工蜂 issue a Ticket started from, once the Ticket ends and only when the agent opened that issue. */
import { z } from 'zod'
import type { Ticket, Trigger } from '../core/index.ts'
import type { Tally } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import { automatedBody } from './disclosure.ts'
import { GongfengItemSchema, gongfengTime, SOURCE } from './gongfeng-trigger.ts'
import type { SourceContext } from './host.ts'

/** The 工蜂 issue a Ticket started from. */
export interface OriginIssue { project: string; iid: number }
/**
 * What the Source decided about a Ticket's origin issue: it left it open because a person opened it; found it closed
 * already, by whoever; or closed it because the agent opened it and the Ticket's ending says the work is done.
 */
export type OriginIssueOutcome = 'left-for-person' | 'already-closed' | 'closed'
/** The outcomes that settle the issue a Ticket started from; a person's stop and failed or blocked work do not. */
const SETTLING: ReadonlySet<string> = new Set(['merged', 'closed', 'dropped'])

/**
 * The issue the Trigger that started a Ticket names, when that Trigger belongs to an issue rather than to a merge request.
 * A comment on an issue names the issue too, so a Ticket started from one started from that issue.
 */
export function originIssue(trigger: Trigger | undefined): OriginIssue | undefined {
  if (!trigger || trigger.source !== SOURCE || trigger.meta.kind !== 'issue') return undefined
  const project = String(trigger.meta.project ?? '')
  const iid = Number(trigger.meta.iid ?? 0)
  return project && Number.isInteger(iid) && iid > 0 ? { project, iid } : undefined
}

/** True when `ticket`'s ending settles the issue it started from. */
export const settlesIssue = (ticket: Pick<Ticket, 'ended'>): boolean => !!ticket.ended && SETTLING.has(ticket.ended.outcome)

/**
 * Decides a Ticket's origin issue, once: it closes the issue only when the agent opened it, which a description opening with
 * the disclosure line tells. An issue a person opened is their record, and whether it is done is their judgment, so it is
 * left open. Nothing here touches a merge request, which has its own merged and closed states.
 * @returns what was decided, or undefined when the issue could not be read and a later round should try again.
 */
export async function settleOriginIssue(ctx: SourceContext, issue: OriginIssue, signal?: AbortSignal, tally?: Tally): Promise<OriginIssueOutcome | undefined> {
  const commands = ctx.commands.withSignal(signal)
  // A list tool answers at most the one item asked for, which is how an iid is read through the MCP contract.
  const found = await commands.gongfengPages(GongfengItemSchema, 'search_project_issues', { project_id: issue.project, iid: issue.iid }, tally)
  const [item] = found
  // Nothing answered says nothing about the issue, so it is read again rather than decided on.
  if (!item) return undefined
  if (!automatedBody(item.description)) return 'left-for-person'
  if (item.state !== 'opened') return 'already-closed'
  await commands.gongfeng(z.unknown(), 'update_issue', { project_id: issue.project, issue_iid: issue.iid, state_event: 'close' })
  return 'closed'
}

/**
 * Settles the origin issue of every ended Ticket whose outcome settles it, each once: a decided issue is recorded against
 * its Ticket, so a later round closes nothing again and asks nobody's account twice. One ticket or issue failing leaves the
 * rest to settle, and the failure is reported once per round rather than hidden.
 */
export async function pollOriginIssues(ctx: SourceContext, signal?: AbortSignal, tally?: Tally): Promise<string[]> {
  const failures: string[] = []
  for (const ticket of ctx.tickets.list()) {
    if (signal?.aborted) return failures
    if (!settlesIssue(ticket) || ctx.state.get(KV.gongfeng.origin(ticket.id))) continue
    const issue = originIssue(ctx.triggers.get(ticket.origin.triggerId))
    if (!issue) continue
    try {
      const outcome = await settleOriginIssue(ctx, issue, signal, tally)
      // An issue that could not be read is left unrecorded, so the next round tries it again.
      if (outcome) ctx.state.set(KV.gongfeng.origin(ticket.id), { at: gongfengTime(undefined), outcome })
    } catch (error) {
      if (!signal?.aborted) failures.push(`${issue.project}#${issue.iid}: ${String(error)}`)
    }
  }
  return failures
}