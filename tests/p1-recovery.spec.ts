import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defaultFallbacks } from '../src/model-fallbacks.ts'
import { ModelRecovery, modelFailure } from '../src/app/model-recovery.ts'
import { unjudged } from '../src/app/views/overview.ts'
import { policyVersion, SettingsSchema } from '../src/policy.ts'
import { KV } from '../src/kv.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
import { AUTORUN_BOT_ID, AUTORUN_CHAT_ID, autorunRule } from '../src/app/autorun-avgfps-config.ts'
import { AUTHOR, CHAT, CRASH_RULE, RECIPIENT } from '../src/app/crash-distribution-config.ts'
import { fpsCard, fixedAssessment } from '../src/app/fixed-assessment.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'

const main = { provider: 'example-provider', model: 'example-primary' }
const [second, third] = defaultFallbacks(main)
let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })
const card = (id: string, delta = '↓-5.00') => feishu(id,
  '<card title="单人自动化性能冒烟报告 RUSH02 GPU:RTX 2060">' +
  '\nPerfdog链接：[main1234567](link)\n平均帧率 110.0帧/s（ <font color="red">' + delta +
  '</font> ） ，1%Low帧 85.0帧/s（↓-15.00）\n报告编号: 1234567/test_2060\n</card>',
  { chat_id: AUTORUN_CHAT_ID, sender_type: 'bot', sender_id: AUTORUN_BOT_ID, mentions: [] })
const daily = () => feishu('44', '**【当前版本 Crash bug 分布情况】**', { chat_id: CHAT, sender_id: AUTHOR, mentions: [] })
function configure() {
  const s = h.runtime.store.settings()
  return h.runtime.store.saveSettings({ ...s, eval: { ...s.eval, model: main },
    sources: { ...s.sources, feishu: { enabled: true, config: { ...s.sources.feishu!.config,
      chats: [AUTORUN_CHAT_ID, CHAT, 'oc_team'].map(chatId => ({ chatId, listen: 'all' })),
      privateReports: [{ chatId: CHAT, userId: RECIPIENT, ruleIds: [CRASH_RULE.id] }] } } },
    policy: { ...s.policy, rules: [autorunRule(5), CRASH_RULE],
      sources: { ...s.policy.sources, feishu: { allowed: [{ id: AUTHOR }], bots: [{ id: AUTORUN_BOT_ID }] } } } })
}

it('uses the admitted original, preserves silence and deduplicates across messages even during an outage', async () => {
  configure()
  const { runtime: r } = h
  r.recovery.observe({ type: 'turn/end', time: 5, data: { reason: { kind: 'error', error: { status: 402 } } } })
  const root = card('1'), notice = daily()
  for (const t of [root, card('2'), notice, card('3', '↑9.30')]) r.receive(t)
  await r.idle()
  expect(h.candidates()).toEqual([])
  expect(r.store.tickets.list().map(t => t.origin.triggerId).sort()).toEqual([root.id, notice.id].sort())
  expect(r.store.tickets.list().find(t => t.origin.triggerId === notice.id)?.privateResult).toBe(true)
  expect(r.store.receipts.waiting()).toHaveLength(0)
  expect(r.store.read.recentDecisions(0, 5).map(d => d.kind).sort()).toEqual(['accept', 'accept', 'ignore', 'ignore'])
  r.engine.reevaluate(root.id)
  await r.pump()
  await r.idle()
  expect(r.store.tickets.list()).toHaveLength(2)
})

it('honours auto, observe, paused, bot allowlists and rule changes', async () => {
  const s = configure(), t = card('1')
  expect(fixedAssessment(s, t)?.kind).toBe('accept')
  expect(fixedAssessment(s, card('2', '↓-4.99'))?.kind).toBe('ignore')
  expect(fixedAssessment(s, card('3', '↑29.1'))?.kind).toBe('ignore')
  for (const delta of ['↑-8.00', '↓+5.10', 'nan', '↓-5.0%']) expect(fpsCard(card('4', delta).text)).toBeUndefined()
  expect(fpsCard(t.text.replace('报告编号', '基线帧率 130 报告编号'))).toBeUndefined()
  expect(fpsCard(t.text.replace('报告编号', '平均帧率 2 报告编号'))).toBeUndefined()
  expect(fpsCard(t.text.replace('1234567/test', '9999999/test'))).toBeUndefined()
  expect(fixedAssessment(s, { ...t, actor: { source: 'feishu', id: 'other' } })).toBeUndefined()
  expect(fixedAssessment(s, { ...t, meta: { ...t.meta, rootId: 'another' } })).toBeUndefined()
  expect(fixedAssessment(s, { ...daily(), actor: t.actor })).toBeUndefined()
  expect(fixedAssessment(s, { ...daily(), text: '[图片]' })).toBeUndefined()
  s.policy.rules.push({ id: 'unknown', name: 'Another rule', enabled: true, instruction: 'Investigate high CPU' })
  expect(fixedAssessment(s, t)).toBeUndefined()
  s.policy.rules.pop()
  expect(fpsCard(t.text.replace('报告编号', '报告编号: 1111111/other 报告编号'))).toBeUndefined()
  const config = s.sources.feishu!.config
  config.privateReports = []
  expect(fixedAssessment(s, daily())?.kind).toBe('unavailable')
  s.policy.rules[0] = autorunRule(6)
  expect(fixedAssessment(s, t)?.kind).toBe('ignore')
  s.policy.rules[0]!.instruction += ' additional requirement'
  expect(fixedAssessment(s, t)).toBeUndefined()
  s.policy.rules[0] = { ...autorunRule(5), enabled: false }
  expect(fixedAssessment(s, t)).toBeUndefined()
  s.policy.rules[0] = autorunRule(5)
  s.eval.mode = 'observe'
  expect(fixedAssessment(s, t)).toMatchObject({ kind: 'ignore', audit: { would_accept: true } })
  s.eval.mode = 'off'
  expect(fixedAssessment(s, t)).toBeUndefined()
  s.eval.mode = 'auto'
  s.policy.sources.feishu!.bots = []
  h.runtime.store.saveSettings({ ...s, paused: true })
  h.runtime.receive(t)
  await h.runtime.idle()
  expect(h.runtime.store.read.recentDecisions(0, 10)).toHaveLength(0)
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.idle()
  expect(h.runtime.store.tickets.list()).toEqual([])
  expect(h.candidates()).toEqual([])
})

it('changes only the main agent, survives restart and queues outstanding work without expiry', async () => {
  const { runtime: r } = h
  const agent = h.agents.get(r.masterId)!
  const t = feishu('13', '@bot 评估')
  r.receive(t); await r.idle()
  const original = r.engine.candidate(t.id)!
  expect(original.thread.evaluating?.delivered).toBeTruthy()
  const selected = vi.fn()
  Object.assign(agent, { model: { select: selected, current: () => main } })
  r.recovery.bind(agent as unknown as Agent)
  const end = (error?: unknown) => {
    agent.status = 'idle'
    h.ctx.emit('session/event', agent.session as never, { type: 'turn/end', time: Date.now(),
      data: { reason: error ? { kind: 'error', error } : { kind: 'completed' } } } as never)
  }
  end({ status: 402, code: 'QUOTA', message: 'sensitive sample' })
  expect(JSON.stringify(r.recovery.view())).not.toContain('sensitive sample')
  expect(r.engine.candidate(t.id)).toBeUndefined()
  await r.recovery.tick()
  expect(selected).toHaveBeenCalledWith(second)
  expect(h.controller.selectModel).not.toHaveBeenCalled()
  await r.pump(); await r.idle()
  expect(h.candidates()).toEqual([t.id, t.id])
  expect(r.engine.candidate(t.id)?.evalId).not.toBe(original.evalId)
  end({ status: 429 })
  await r.recovery.tick()
  expect(selected).toHaveBeenLastCalledWith(third)
  end({ status: 503 })
  await r.recovery.tick()
  end({ status: 403 })
  await r.recovery.tick()
  await r.pump(); await r.idle()
  expect(r.recovery.view().incident?.phase).toBe('blocked')
  expect(r.engine.candidate(t.id)?.thread.evaluating?.delivered).toBeUndefined()
  const restored = new ModelRecovery(h.ctx, r.store, () => r.engine.deferDelivered(), () => false)
  expect(restored.hold()).toBe(true)
  expect(restored.view().waiting.map(x => x.id)).toContain(t.id)
  expect((await h.api('POST', 'models/recover')).status).toBe(200)
  end()
  expect(r.recovery.view().incident).toBeUndefined()
  expect(r.recovery.view().history).toHaveLength(1)
})

it.each(['resolution', 'request'])('continues to GLM if the specified Kimi model fails during %s', async phase => {
  const { runtime: r } = h
  const agent = h.agents.get(r.masterId)!
  const select = vi.fn()
  Object.assign(agent, { model: { current: () => main, select } })
  r.recovery.bind(agent as unknown as Agent)
  const fail = async (error: unknown) => {
    r.recovery.observe({ type: 'turn/end', time: Date.now(), data: { reason: { kind: 'error', error } } })
    await r.recovery.tick()
  }
  const exampleModel = (model: string) => ({ provider: main.provider, model })
  expect(defaultFallbacks(main)).toEqual(['example-first', 'example-second', 'example-third'].map(exampleModel))
  await fail({ status: 402 })
  expect(select).toHaveBeenCalledExactlyOnceWith(exampleModel('example-first'))
  if (phase === 'resolution') vi.mocked(h.ctx.llm.resolveCallConfig).mockRejectedValueOnce(new Error('unknown model'))
  await fail({ status: 429 })
  if (phase === 'request') {
    expect(select).toHaveBeenLastCalledWith(exampleModel('example-second'))
    await fail({ status: 404, message: 'The model example-second does not exist' })
  }
  expect(select).toHaveBeenLastCalledWith(exampleModel('example-third'))
  expect(select).toHaveBeenCalledTimes(phase === 'resolution' ? 2 : 3)
  expect(r.recovery.view().incident?.phase).toBe('probe')
  expect(modelFailure({ status: 404, message: 'file not found' })).toBeUndefined()
})

it('honours retry hints, bounds retries and refuses silent provider changes', async () => {
  const { runtime: r } = h
  const cfg = r.store.settings()
  r.store.saveSettings({ ...cfg, eval: { ...cfg.eval, fallbackModels: [] } })
  let now = 1_000, paused = true
  const recovery = new ModelRecovery(h.ctx, r.store, () => {}, () => paused, () => now)
  recovery.bind(h.agents.get(r.masterId) as unknown as Agent)
  for (let n = 0; n < 4; n++) {
    recovery.observe({ type: 'turn/end', time: now, data: { reason: { kind: 'error', error: { status: 429, providerRetryAfterMs: 130000 } } } })
    if (paused) {
      await recovery.tick()
      expect(recovery.view().incident?.phase).toBe('switch')
      paused = false
    }
    await recovery.tick()
    if (n < 3) {
      expect(recovery.view().incident?.next).toBe(now + 130000)
      now += 129999
      await recovery.tick()
      expect(recovery.hold()).toBe(true)
      now++
      await recovery.tick()
      expect(recovery.hold()).toBe(false)
    }
  }
  expect(recovery.view().incident?.phase).toBe('blocked')
  expect(defaultFallbacks({ provider: 'other', model: 'example' })).toEqual([])
  expect(modelFailure({ code: 'QUOTA' })?.kind).toBe('quota')
  expect(modelFailure({ code: 'HTTP_429' })?.kind).toBe('rate')
  expect(modelFailure({ code: 'CONTEXT_WINDOW_EXCEEDED' })?.kind).toBe('unavailable')
  expect(modelFailure({ code: 'ABORTED' })).toBeUndefined()
  expect(modelFailure({ code: 'CONTENT_REFUSED' })).toBeUndefined()
  expect(modelFailure({ status: 401 })?.kind).toBe('auth')
  expect(modelFailure({ status: 502 })?.kind).toBe('transport')
  expect(modelFailure({ status: 429, message: '429 {"retry_policy":{"retry":false}}' })?.retry).toBe(false)
  expect(modelFailure({ status: 429, headers: { 'retry-after': '90' } })?.waitMs).toBe(90000)
  expect(modelFailure({ status: 400, message: 'bad argument' })).toBeUndefined()
  expect(SettingsSchema.safeParse({ eval: { model: main, fallbackModels: [main] } }).success).toBe(false)
})

it('skips invalid routes, coalesces concurrent passes and recovers with a manually selected route', async () => {
  const { runtime: r } = h
  const agent = h.agents.get(r.masterId)!
  const selected = vi.fn()
  Object.assign(agent, { model: { current: () => main, select: selected } })
  r.recovery.bind(agent as unknown as Agent)
  vi.mocked(h.ctx.llm.resolveCallConfig).mockRejectedValueOnce(new Error('unavailable route'))
  const fail = () => r.recovery.observe({ type: 'turn/end', time: Date.now(),
    data: { reason: { kind: 'error', error: { code: 'ACCOUNT_QUOTA' } } } })
  fail()
  agent.status = 'running'
  await r.recovery.tick()
  expect(selected).not.toHaveBeenCalled()
  agent.status = 'idle'
  await Promise.all([r.recovery.tick(), r.recovery.tick()])
  expect(selected).toHaveBeenCalledExactlyOnceWith(third)
  fail()
  await r.recovery.tick()
  expect(selected).toHaveBeenCalledTimes(2)
  fail()
  await r.recovery.tick()
  expect(r.recovery.view().incident?.phase).toBe('blocked')
  const restarted = new ModelRecovery(h.ctx, r.store, () => {}, () => false)
  Object.assign(agent, { model: { current: () => ({ ...main, model: 'manual' }), select: selected } })
  restarted.bind(agent as unknown as Agent)
  expect(restarted.view().incident?.phase).toBe('probe')
  expect(restarted.view().actual?.model).toBe('manual')
  restarted.observe({ type: 'turn/end', time: Date.now(), data: { reason: { kind: 'completed' } } })
  expect(restarted.view().history).toHaveLength(1)
  expect(selected).toHaveBeenCalledTimes(2)
})

it('holds the backlog without expiring it, then admits only one recovery probe', async () => {
  const { runtime: r } = h
  const cfg = r.store.settings()
  r.store.saveSettings({ ...cfg, eval: { ...cfg.eval, fallbackModels: [] } })
  r.recovery.observe({ type: 'turn/end', time: 2, data: { reason: { kind: 'error', error: { code: 'MISSING_CREDENTIAL' } } } })
  await r.recovery.tick()
  for (const id of ['10', '11', '12']) r.receive(feishu(id, '@bot review'))
  await r.idle()
  expect(r.recovery.view().waiting).toHaveLength(3)
  for (const thread of r.store.threads.active()) {
    if (!thread.evaluating) continue
    thread.evaluating.deadline = '2020-01-01T00:00:00.000Z'
    r.store.threads.save(thread)
  }
  await r.pump()
  await r.idle()
  expect(r.store.read.recentDecisions(0, 5)).toEqual([])
  expect(h.candidates()).toEqual([])
  r.recovery.retry()
  r.store.db.exec("UPDATE effect SET due = 0 WHERE kind = 'assessment'")
  await r.pump()
  await r.idle()
  expect(h.candidates()).toHaveLength(1)
  expect(r.recovery.view().waiting).toHaveLength(2)
  expect(r.recovery.hold()).toBe(true)
  const [probe] = h.candidates()
  if (typeof probe !== 'string') throw new Error('Missing probe trigger')
  r.engine.decide(probe, { kind: 'ignore', reason: 'probe' })
  r.recovery.observe({ type: 'turn/end', time: Date.now(), data: { reason: { kind: 'completed' } } })
  r.store.db.exec("UPDATE effect SET due = 0 WHERE kind = 'assessment'")
  await r.pump()
  await r.idle()
  expect(h.candidates()).toHaveLength(2)
  expect(r.recovery.view().waiting).toHaveLength(1)
})

it('retains unresolved siblings across days, previews without writes and skips stale and repeated bulk selections', async () => {
  const { runtime: r } = h
  const a = feishu('1', '@bot A'), b = feishu('2', '@bot B', { root_id: 'om_1' })
  await r.settings.pause(true, 'panel')
  r.receive(a); r.receive(b)
  await r.settings.pause(false, 'panel'); await r.idle()
  const d = r.engine.decide(a.id, { kind: 'unavailable', reason: 'timeout' })
  r.store.decisions.save({ ...d, at: '2024-01-01T00:00:00.000Z' })
  expect(unjudged(r.store)).toHaveLength(2)
  const items = [a, b].map(t => ({ triggerId: t.id, decisionId: d.id }))
  const body = { items: [items[0], items[0]], action: 'dismiss', policyVersion: policyVersion(r.store.settings()) }
  expect((await h.api('POST', 'evaluations/review', { ...body, policyVersion: 'old' })).status).toBe(409)
  expect((await h.api('POST', 'evaluations/review', body)).body).toEqual({ changed: 1, skipped: 1 })
  r.store.decisions.save({ ...d, id: 'unrelated', triggerIds: [a.id], kind: 'ignore' })
  expect(unjudged(r.store).map(item => item.trigger.id)).toEqual([b.id])
  const retry = { ...body, items, action: 'retry' }
  expect((await h.api('POST', 'evaluations/review', retry)).body).toEqual({ changed: 1, skipped: 1 })
  expect((await h.api('POST', 'evaluations/review', retry)).body).toEqual({ changed: 0, skipped: 2 })
  expect(r.store.get(KV.runtime.recovery)?.incident).toBeUndefined()
})

it('applies a saved model only when requested and never saves the host default', async () => {
  const { runtime: r } = h
  const value = { ...r.store.settings().eval, model: main, fallbackModels: [second, third] }
  const save = (applyCurrent: boolean) => h.api('PUT', 'settings/eval', { value, revision: r.store.blockRevision('eval'), applyCurrent })
  expect((await save(false)).status).toBe(200)
  expect(r.recovery.view().actual).not.toEqual(main)
  expect((await save(true)).body.applied).toBe(true)
  expect(r.recovery.view().actual).toEqual(main)
  expect(h.controller.selectModel).not.toHaveBeenCalled()
})
