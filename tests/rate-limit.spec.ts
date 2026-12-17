import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { latestAssignment } from '../src/core/index.ts'
import { rateLimitPlan } from '../src/executor/rate-limit.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

const saturated = new Error('429 {"code":14003,"retry_policy":{"retry":true,"retry_after":30}}')

it('backs off after consecutive 429s, including delayed recovery, and stops when bounded', () => {
  let previous
  for (const [index, seconds] of [30, 60, 120, 300, 900, 900, 900].entries()) {
    const next = rateLimitPlan(saturated, previous, 1000)
    expect(next).toEqual({ consecutive: index + 1, total: index + 1, retryAt: 1000 + seconds * 1000 })
    previous = next!
  }
  expect(rateLimitPlan(saturated, previous, 1000)).toBeNull()
})

it('gives a progressing 14003 worker two bounded cooldowns without resetting the turn total', () => {
  let elapsed = 0
  for (let total = 0; total < 36; total++) {
    const next = rateLimitPlan(saturated, { consecutive: 0, total }, elapsed)
    elapsed += (total === 12 ? 900 : total === 24 ? 1800 : 30) * 1000
    expect(next).toEqual({ consecutive: 1, total: total + 1, retryAt: elapsed })
  }
  expect(rateLimitPlan(saturated, { consecutive: 0, total: 36 }, elapsed)).toBeNull()
  expect(rateLimitPlan(saturated, { consecutive: 7, total: 12 }, elapsed)).toBeNull()
})

it('extends only explicit temporary 14003 retries, preserving provider limits at each boundary', () => {
  const prior = { consecutive: 0, total: 12 }
  const error = { status: 429, code: 14003, retry_policy: { retry: true } }
  const wrapped = { status: 429, code: 'RATE_LIMIT', message: saturated.message, providerRetryAfterMs: 950000 }
  expect(rateLimitPlan(wrapped, prior, 0)?.retryAt).toBe(950000)
  expect(rateLimitPlan({ ...wrapped, retry_policy: { retry: false } }, prior, 0)).toBeNull()
  expect(rateLimitPlan({ ...error, headers: { 'Retry-After': '1900' } }, prior, 0)?.retryAt).toBe(1900000)
  expect(rateLimitPlan(new Error('429 {"error":{"code":"14003","retry_policy":{"retry":true}}}'), prior, 0)?.retryAt).toBe(900000)
  for (const failure of [new Error('429'), { ...error, code: 123 }, { ...error, retry_policy: {} },
    { ...error, retry_policy: { retry: false } }, { ...error, retry_policy: { retry: true, retry_after: 90000 } }]) {
    expect(rateLimitPlan(failure, prior, 0)).toBeNull()
  }
  expect(rateLimitPlan({ ...error, status: 503 }, prior, 0)).toBeUndefined()
})

it('respects provider minimums and prohibitions without changing other failure classes', () => {
  expect(rateLimitPlan(new Error('429 {"retry_policy":{"retry_after":95}}'), undefined, 0)?.retryAt).toBe(95000)
  expect(rateLimitPlan({ status: 429, headers: new Headers({ 'Retry-After': '55' }) }, undefined, 0)?.retryAt).toBe(55000)
  expect(rateLimitPlan({ status: '429', headers: { 'retry-after': new Date(80000).toUTCString() } }, undefined, 0)?.retryAt).toBe(80000)
  expect(rateLimitPlan({ status: 429, retry_policy: { retry: false } }, undefined, 0)).toBeNull()
  expect(rateLimitPlan({ status: 429, retry_policy: { retry_after: 90000 } }, undefined, 0)).toBeNull()
  expect(rateLimitPlan({ status: 401, message: '429' }, undefined, 0)).toBeUndefined()
  expect(rateLimitPlan(new Error('503'), undefined, 0)).toBeUndefined()
})

describe('worker rate limits', () => {
  let h: Host
  beforeEach(async () => { h = await startRuntime() })
  afterEach(async () => { vi.useRealTimers(); await h.stop() })
  async function setup() {
    const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 检查项目'))
    const agent = h.agents.get(sessionId)!
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const current = () => h.runtime.store.tickets.get(ticket.id)!
    const assignment = () => latestAssignment(current())!
    const fail = (error = saturated) => {
      h.ctx.emit('agent/error', { agent, turn: 1, step: 1, error } as never)
      agent.status = 'idle'
      h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
    }
    const sent = () => h.deliveries.mock.calls.map(([x]) => x)
      .filter(x => x.sessionId === sessionId && x.text.includes('provider rate limit'))
    const tool = (isError: boolean) => h.ctx.emit('session/event', agent.session as never,
      { type: 'tool/result', data: { message: { isError } } } as never)
    return { agent, current, assignment, fail, sent, tool }
  }

  it('releases its slot, ignores duplicate errors, and resets consecutive failures on a successful tool', async () => {
    const { fail, sent, assignment, tool } = await setup()
    fail(); fail()
    await vi.advanceTimersByTimeAsync(29999)
    expect(h.runtime.executor.activeCount()).toBe(0)
    expect(sent()).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(sent()).toHaveLength(1)
    tool(true)
    fail()
    expect(assignment().rateLimit?.consecutive).toBe(2)
    await vi.advanceTimersByTimeAsync(60000)
    expect(sent()).toHaveLength(2)
    tool(false)
    fail()
    expect(assignment().rateLimit).toMatchObject({ consecutive: 1, total: 3 })
    await vi.advanceTimersByTimeAsync(30000)
    expect(sent()).toHaveLength(3)
    expect(assignment().report).toBeUndefined()
  })

  it('releases the slot at the cumulative cap, then resumes the same worker once and clears on completion', async () => {
    const { current, assignment, fail, agent, sent, tool } = await setup()
    const ticket = current()
    latestAssignment(ticket)!.rateLimit = { consecutive: 1, total: 12 }
    h.runtime.store.tickets.save(ticket)
    tool(false)
    const id = assignment().id
    fail()
    fail()
    expect(assignment().rateLimit).toEqual({ consecutive: 1, total: 13, retryAt: Date.now() + 900000 })
    h.runtime.executor.resume()
    await vi.advanceTimersByTimeAsync(899999)
    expect(h.runtime.executor.activeCount()).toBe(0)
    expect(sent()).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(sent()).toHaveLength(1)
    expect(assignment().id).toBe(id)
    expect(assignment().rateLimit).toEqual({ consecutive: 1, total: 13 })
    agent.status = 'idle'
    h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
    await vi.advanceTimersByTimeAsync(0)
    expect(assignment().rateLimit).toBeUndefined()
  })

  it('stops even a progressing worker at the final cap without the generic retry loop', async () => {
    const { current, assignment, fail, sent } = await setup()
    const ticket = current()
    latestAssignment(ticket)!.rateLimit = { consecutive: 0, total: 36 }
    h.runtime.store.tickets.save(ticket)
    fail()
    await vi.advanceTimersByTimeAsync(3600000)
    expect(assignment().report?.state).toBe('failed')
    expect(sent()).toHaveLength(0)
  })

  it('uses the stored deadline on restart, and waits through a pause', async () => {
    const { current, assignment, sent } = await setup()
    const t = current()
    latestAssignment(t)!.rateLimit = { consecutive: 5, total: 5, retryAt: Date.now() + 900000 }
    h.runtime.store.tickets.save(t)
    h.agents.get('worker-' + t.id)!.status = 'idle'
    h.runtime.executor.resume()
    h.runtime.executor.resume()
    await vi.advanceTimersByTimeAsync(899999)
    expect(sent()).toHaveLength(0)
    await h.runtime.settings.pause(true, 'panel')
    await vi.advanceTimersByTimeAsync(1)
    expect(sent()).toHaveLength(0)
    await h.runtime.settings.pause(false, 'panel')
    await vi.advanceTimersByTimeAsync(5000)
    expect(sent()).toHaveLength(1)
    expect(assignment().rateLimit?.retryAt).toBeUndefined()
  })

  it('an earlier human wake cancels the timer', async () => {
    const { fail, sent, agent } = await setup()
    fail()
    await vi.advanceTimersByTimeAsync(1000)
    agent.status = 'running'
    h.ctx.emit('agent/status', { agent, status: 'running' } as never)
    agent.status = 'idle'
    await vi.advanceTimersByTimeAsync(60000)
    expect(sent()).toHaveLength(0)
  })

  it('does not trigger the ordinary transient retries for a provider veto', async () => {
    const { fail, sent, assignment } = await setup()
    fail(new Error('429 {"retry_policy":{"retry":false}}'))
    await vi.advanceTimersByTimeAsync(60000)
    expect(assignment().report?.state).toBe('failed')
    expect(sent()).toHaveLength(0)
  })

  it('keeps a quiet worker watching an owned MR idle on restart', async () => {
    const { current, assignment } = await setup()
    const t = current()
    latestAssignment(t)!.report = { state: 'waiting', summary: 'waiting for review', at: new Date().toISOString() }
    t.follows = [{ thread: 'gongfeng:mr:51', own: true }]
    h.runtime.store.tickets.save(t)
    h.runtime.executor.resume()
    expect(assignment().id).toBe(t.assignments[0]!.id)
    expect(current().assignments).toHaveLength(1)
  })
})
