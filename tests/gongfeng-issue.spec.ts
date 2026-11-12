import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Engine, type Assessor, type Executor, type Ticket, type TicketOutcome, type Trigger } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { gongfengKind, pollRound, type GongfengConfig } from '../src/sources/gongfeng.ts'
import { originIssue, pollOriginIssues, settlesIssue, settleOriginIssue } from '../src/sources/gongfeng-issue.ts'
import { DISCLOSURE } from '../src/sources/gongfeng-trigger.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { Store } from '../src/app/store.ts'
import { Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'

const PROJECT = { path: 'group/project', id: 42 }
const ACCOUNT = 'agent-bot'
const NOW = new Date().toISOString().replace('Z', '+0000')
const settings = () => SettingsSchema.parse({
  policy: { sources: { gongfeng: { allowed: [{ id: 'alice' }] } } }, eval: { mode: 'auto' },
  sources: { gongfeng: { enabled: true, config: { cli: '/bin/false', projects: [{ path: PROJECT.path, listen: 'addressed' }],
    observeNotes: true, observeReviews: true, observeCi: true } } },
})
function host() {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'gongfeng-origin-')), 'db.sqlite'))
  store.saveSettings(settings())
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  const deployment = testDeployment({ gongfeng: { cli: '/bin/false', login: ACCOUNT, id: 7, projects: [PROJECT] } })
  sources.register(gongfengKind)
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources),
    assessor: { request: vi.fn(async () => {}) } as Assessor,
    executor: { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) } as Executor,
    outbox: { send: () => {}, status: () => undefined, withdraw: () => {} } })
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const parts: SourceContextDeps = { store, engine, outbox: { send: () => {} }, commands, sources, deployment,
    ready: Promise.resolve(), configured: () => true, receive: vi.fn(async () => 'stored' as const) }
  return { store, commands, ctx: sourceContextOf(parts, gongfengKind) }
}
/** Answers 工蜂 MCP tools by name, recording each call so a write can be counted. */
function gongfeng(h: ReturnType<typeof host>, tools: Record<string, unknown>) {
  const calls: { tool: string; args: Record<string, unknown> }[] = []
  vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
  vi.spyOn(h.commands, 'gongfengText').mockImplementation(async (tool: string, args: Record<string, unknown> = {}) => {
    calls.push({ tool, args })
    const answer = tools[tool] ?? []
    const value = typeof answer === 'function' ? (answer as (args: Record<string, unknown>) => unknown)(args) : answer
    if (value instanceof Error) throw value
    return JSON.stringify(value)
  })
  vi.spyOn(h.commands, 'gongfeng').mockImplementation((async (schema: { parse(value: unknown): unknown }, tool: string,
    args: Record<string, unknown> = {}) => schema.parse(JSON.parse(await h.commands.gongfengText(tool, args)))) as never)
  vi.spyOn(h.commands, 'gongfengPages').mockImplementation((async (item: { safeParse(value: unknown): { success: boolean; data?: unknown } },
    tool: string, args: Record<string, unknown> = {}) => {
    const listed = JSON.parse(await h.commands.gongfengText(tool, { ...args, page: 1, per_page: 100 })) as unknown[]
    return Array.isArray(listed) ? listed.flatMap(value => { const parsed = item.safeParse(value); return parsed.success ? [parsed.data] : [] }) : []
  }) as never)
  return calls
}
const user = (username: string) => ({ id: 1, username })
/** An issue the agent opened: its description begins with the disclosure line, which is how the Source tells its writing. */
const automated = (iid: number, extra: Record<string, unknown> = {}) =>
  ({ id: 7000 + iid, iid, title: `Issue ${iid}`, description: `${DISCLOSURE}\n\nThe poll cursor never advanced.`, state: 'opened',
    author: user(ACCOUNT), created_at: NOW, updated_at: NOW, assignees: [] })
/** An issue a person opened, which the agent must never close. */
const personIssue = (iid: number, extra: Record<string, unknown> = {}) =>
  ({ id: 7000 + iid, iid, title: `Issue ${iid}`, description: 'The poll cursor never advanced.', state: 'opened',
    author: user('alice'), created_at: NOW, updated_at: NOW, assignees: [], ...extra })
const trigger = (kind: 'issue' | 'mr', iid: number): Trigger =>
  ({ id: `gongfeng-item:${PROJECT.id}:${kind}:${iid}`, source: 'gongfeng', threads: [{ source: 'gongfeng', id: `${PROJECT.id}:${kind}:${iid}` }],
    actor: { source: 'gongfeng', id: ACCOUNT }, human: false, at: NOW, text: 'work', meta: { project: PROJECT.path, projectId: PROJECT.id, kind, iid } })
const ticket = (id: string, outcome: TicketOutcome, origin = trigger('issue', 1)): Ticket =>
  ({ id, title: id, decisionId: `d-${id}`, mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' },
    actor: { source: 'gongfeng', id: ACCOUNT }, scope: '' }, channels: [], assignments: [], inputs: [], undelivered: [],
    createdAt: NOW, updatedAt: NOW, origin: { triggerId: origin.id, triggerIds: [origin.id] },
    ended: { at: NOW, by: 'executor', outcome } })
const closed = (iid: number) => ({ ...personIssue(iid), state: 'closed' })

describe('gongfeng origin issue', () => {
  it('names the issue a Ticket started from, and only when it started from an issue rather than a merge request', () => {
    expect(originIssue(trigger('issue', 7))).toEqual({ project: PROJECT.path, iid: 7 })
    expect(originIssue(trigger('mr', 7))).toBeUndefined()
    expect(originIssue(undefined)).toBeUndefined()
    // A Trigger from another Source names no 工蜂 issue even if its meta happens to carry one.
    expect(originIssue({ ...trigger('issue', 7), source: 'github' })).toBeUndefined()
  })
  it('settles only an ending that says the work is done', () => {
    expect(['merged', 'closed', 'dropped'].every(outcome => settlesIssue(ticket('t', outcome as TicketOutcome)))).toBe(true)
    // A person's stop and a Ticket that ends failed or blocked keep the issue open.
    expect(settlesIssue(ticket('t', 'stopped'))).toBe(false)
    expect(settlesIssue({ ended: undefined })).toBe(false)
  })
  it('closes an issue the agent opened, once', async () => {
    const h = host()
    const calls = gongfeng(h, { search_project_issues: [automated(1)], update_issue: { state: 'closed' } })
    expect(await settleOriginIssue(h.ctx, { project: PROJECT.path, iid: 1 })).toBe('closed')
    expect(calls.filter(call => call.tool === 'update_issue').map(call => call.args))
      .toEqual([{ project_id: PROJECT.path, issue_iid: 1, state_event: 'close' }])
  })
  it('leaves an issue a person opened open, without writing to it', async () => {
    const h = host()
    const calls = gongfeng(h, { search_project_issues: [personIssue(1)] })
    expect(await settleOriginIssue(h.ctx, { project: PROJECT.path, iid: 1 })).toBe('left-for-person')
    expect(calls.some(call => call.tool === 'update_issue')).toBe(false)
  })
  it('settles the origin issue of an ended Ticket, and records the decision so a later round repeats neither', async () => {
    const h = host()
    const issue = trigger('issue', 1)
    h.store.triggers.save(issue)
    h.store.tickets.save(ticket('t1', 'merged', issue))
    const calls = gongfeng(h, { search_project_issues: [automated(1)], update_issue: { state: 'closed' } })
    expect(await pollOriginIssues(h.ctx)).toEqual([])
    expect(calls.filter(call => call.tool === 'update_issue')).toHaveLength(1)
    expect(h.store.get(KV.gongfeng.origin('t1'))).toMatchObject({ outcome: 'closed' })
    // The second round asks nothing and closes nothing again.
    calls.length = 0
    expect(await pollOriginIssues(h.ctx)).toEqual([])
    expect(calls).toEqual([])
  })
  it('settles nothing for a Ticket a person stopped, or one still open', async () => {
    const h = host()
    const issue = trigger('issue', 1)
    h.store.triggers.save(issue)
    h.store.tickets.save(ticket('t-stopped', 'stopped', issue))
    h.store.tickets.save({ ...ticket('t-open', 'merged', issue), ended: undefined })
    const calls = gongfeng(h, { search_project_issues: [automated(1)], update_issue: { state: 'closed' } })
    expect(await pollOriginIssues(h.ctx)).toEqual([])
    expect(calls).toEqual([])
  })
  it('reports an issue it cannot read and tries it again, rather than recording a decision it did not make', async () => {
    const h = host()
    const issue = trigger('issue', 1)
    h.store.triggers.save(issue)
    h.store.tickets.save(ticket('t1', 'merged', issue))
    gongfeng(h, { search_project_issues: new Error('HTTP 500'), update_issue: { state: 'closed' } })
    expect(await pollOriginIssues(h.ctx)).toHaveLength(1)
    expect(h.store.get(KV.gongfeng.origin('t1'))).toBeUndefined()
    // A list that answers nothing says nothing about the issue, so no decision is recorded either.
    const h2 = host()
    h2.store.triggers.save(issue)
    h2.store.tickets.save(ticket('t1', 'merged', issue))
    gongfeng(h2, { search_project_issues: [] })
    expect(await pollOriginIssues(h2.ctx)).toEqual([])
    expect(h2.store.get(KV.gongfeng.origin('t1'))).toBeUndefined()
  })
  it('closes the issue from a polling round, and leaves a merge request Ticket\'s issue alone', async () => {
    const h = host()
    const fromIssue = trigger('issue', 1), fromMerge = trigger('mr', 9)
    h.store.triggers.save(fromIssue)
    h.store.triggers.save(fromMerge)
    h.store.tickets.save(ticket('t1', 'closed', fromIssue))
    h.store.tickets.save(ticket('t2', 'merged', fromMerge))
    const calls = gongfeng(h, { search_project_issues: [automated(1)], search_merge_request: [], update_issue: { state: 'closed' },
      get_issue_notes: [], search_merge_request_notes: [] })
    await pollRound(h.ctx)
    expect(calls.filter(call => call.tool === 'update_issue').map(call => call.args.issue_iid)).toEqual([1])
    expect(h.store.get(KV.gongfeng.origin('t2'))).toBeUndefined()
  })
})
