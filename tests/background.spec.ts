/** A worker's background work in DSH: waiting for its shell jobs and subagents, and stopping them. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it, vi } from 'vitest'
import { causes, stopBackground, stopSubagents, untilQuiet } from '../src/executor/background.ts'
import { jobRegistry } from './fixtures/host.ts'

/** A context with DSH's job registry and subagents, and an idle worker agent with one live subagent, `child-1`. */
function setup(waitForChildren: (agent: Agent) => Promise<boolean>, drainChildren: () => Promise<void> = async () => {}) {
  const jobs = jobRegistry()
  const agent = { id: 'worker-t1', status: 'idle', whenIdle: async () => {}, inbox: { nextTurn: [], nextStep: [] }, cancel: vi.fn() } as unknown as
    Agent & { status: string; cancel: ReturnType<typeof vi.fn> }
  const subagents = { waitForChildren: vi.fn(waitForChildren), listChildren: async () => [{ id: 'child-1' }], drainChildren: vi.fn(drainChildren) }
  const services: Record<string, unknown> = { jobs: jobs.service, subagents }
  const ctx = { get: (name: string) => services[name], agents: { get: () => agent } } as unknown as Context
  return { ctx, agent, jobs, subagents }
}

it('is not quiet when an end during the subagent check woke the worker, whose own idle looks again', async () => {
  const { ctx, agent, jobs } = setup(async () => {
    // The job settles meanwhile, and its end wakes the worker.
    jobs.end(id); (agent as { status: string }).status = 'running'
    return false
  })
  const id = jobs.run('worker-t1')
  expect(await untilQuiet(ctx, agent, new AbortController().signal)).toBe(false)
})

it('stops waiting for subagents that never settle once the host stops', async () => {
  let joining!: () => void
  const joined = new Promise<void>(resolve => { joining = resolve })
  const { ctx, agent } = setup(() => { joining(); return new Promise(() => {}) })
  const stop = new AbortController()
  const quiet = untilQuiet(ctx, agent, stop.signal)
  // The host stops while the wait for its subagents runs.
  await joined
  stop.abort()
  expect(await quiet).toBe(false)
})

it('looks at the jobs only when one ends, not at each output of a noisy one', async () => {
  const { ctx, agent, jobs } = setup(async () => false)
  const id = jobs.run('worker-t1')
  const stop = new AbortController()
  const quiet = untilQuiet(ctx, agent, stop.signal)
  await new Promise(resolve => setTimeout(resolve, 0))
  const looked = jobs.service.list.mock.calls.length
  for (let line = 0; line < 100; line++) jobs.output(id)
  expect(jobs.service.list.mock.calls.length).toBe(looked)
  jobs.end(id)
  expect(await quiet).toBe(true)
})

it('joins a worker\'s subagents once for the looks that wait on them, as DSH cannot cancel the join', async () => {
  const { ctx, agent, subagents } = setup(() => new Promise(() => {}))
  for (let look = 0; look < 3; look++) {
    const stop = new AbortController()
    const quiet = untilQuiet(ctx, agent, stop.signal)
    stop.abort()
    expect(await quiet).toBe(false)
  }
  expect(subagents.waitForChildren).toHaveBeenCalledTimes(1)
})

it('gives up a release of subagents that does not end within 10 seconds, and cancels the turn their ends woke', async () => {
  const { ctx, agent } = setup(async () => false, () => new Promise(() => {}))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    let stopped = false
    const stopping = stopSubagents(ctx, agent).then(() => { stopped = true })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await stopping
  } finally { vi.useRealTimers() }
  expect(agent.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: false })
})

it('says what failed inside a stopped background, not only that something did', async () => {
  const { ctx } = setup(async () => false, () => { throw new Error('the subagent catalog is gone') })
  const stopped = await stopBackground(ctx, 'worker-t1', 'the ticket ended').catch((error: unknown) => error)
  expect(stopped).toBeInstanceOf(AggregateError)
  // A report reads as this text, so the reason must be in it: `String(an AggregateError)` alone would hide it.
  expect(String(stopped)).toContain('the subagent catalog is gone')
})

it('names each distinct reason once, however many failures carry it', () => {
  expect(causes([new Error('a'), new Error('a'), new Error('b')])).toBe(': a; b')
  expect(causes([])).toBe('')
  // A nested aggregate keeps its own message with the reasons under it, which arrive with their own `: `.
  expect(causes([new AggregateError([new Error('inner')], 'outer failed')])).toBe(': outer failed (: inner)')
})

/** DSH 0.2.3 exposes a recursive catalog and scoped interrupts. A root drain closes admission permanently. */
function treeHost() {
  const { agent, jobs } = setup(async () => false)
  const tree = {
    waitForTreeWork: vi.fn(async (_root: Agent) => false),
    listDescendants: vi.fn(async (_id: string): Promise<{ id: string; kind: string; activity?: string }[]> => []),
    interrupt: vi.fn((_id: string, _authority: unknown) => {}),
    drainDescendants: vi.fn(async () => {}),
  }
  const ctx = { get: (name: string) => name === 'subagents' ? tree : jobs.service,
    agents: { get: (id: string) => id === agent.id ? agent : undefined } } as unknown as Context
  return { agent, ctx, tree }
}

it('handles quiet workers and empty recursive catalogs on DSH 0.2.3', async () => {
  const { ctx, agent, tree } = treeHost()
  tree.waitForTreeWork.mockResolvedValueOnce(true)
  expect(await untilQuiet(ctx, agent, new AbortController().signal)).toBe(true)
  expect(tree.waitForTreeWork).toHaveBeenCalledTimes(2)
  expect(tree.waitForTreeWork).toHaveBeenCalledWith(agent)
  await stopBackground(ctx, agent.id, 'assignment ended')
  expect(tree.listDescendants.mock.calls[0]?.[0]).toBe(agent.id)
  expect(tree.interrupt).not.toHaveBeenCalled()
  expect(tree.drainDescendants).not.toHaveBeenCalled()
  expect(agent.cancel).not.toHaveBeenCalled()
})

it('interrupts live descendants under the worker authority and leaves the same root reusable', async () => {
  const { ctx, agent, tree } = treeHost()
  tree.listDescendants.mockResolvedValueOnce([
    { id: 'old', kind: 'child', activity: 'inactive' },
    { id: 'unavailable', kind: 'diagnostic' },
    { id: 'parent', kind: 'child', activity: 'running' },
    { id: 'nested', kind: 'child', activity: 'running' },
  ])
  await stopSubagents(ctx, agent, true)
  expect(tree.interrupt.mock.calls.map(([id]) => id)).toEqual(['nested', 'parent'])
  expect(tree.interrupt).toHaveBeenCalledWith('nested', { kind: 'ancestor', agent })
  expect(tree.waitForTreeWork).toHaveBeenCalledWith(agent)
  expect(agent.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: true })
  tree.listDescendants.mockResolvedValueOnce([{ id: 'next', kind: 'child', activity: 'running' }])
  await stopSubagents(ctx, agent)
  expect(tree.interrupt).toHaveBeenCalledWith('next', { kind: 'ancestor', agent })
  expect(tree.drainDescendants).not.toHaveBeenCalled()
})

it('continues after a failed interrupt and reports the original cleanup failure', async () => {
  const { ctx, agent, tree } = treeHost()
  tree.listDescendants.mockResolvedValueOnce(['a', 'b'].map(id => ({ id, kind: 'child', activity: 'running' })))
  tree.interrupt.mockImplementationOnce(() => { throw new Error('activation failed') })
  await expect(stopBackground(ctx, agent.id, 'end')).rejects.toThrow('activation failed')
  expect(tree.interrupt).toHaveBeenCalledTimes(2)
  expect(tree.waitForTreeWork).toHaveBeenCalledTimes(1)
  expect(agent.cancel).toHaveBeenCalledTimes(1)
})

it('bounds the join after an interrupt even when the tree hangs', async () => {
  const { ctx, agent, tree } = treeHost()
  tree.listDescendants.mockResolvedValueOnce([{ id: 'child', kind: 'child', activity: 'running' }])
  tree.waitForTreeWork.mockImplementationOnce(() => new Promise(() => {}))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const stop = stopSubagents(ctx, agent)
    await vi.advanceTimersByTimeAsync(10_000)
    await stop
    expect(agent.cancel).toHaveBeenCalledOnce()
  } finally { vi.useRealTimers() }
})
