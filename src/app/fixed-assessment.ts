/** Decide only unambiguous, already admitted Feishu notifications. Never grants source access. */
import type { AssessmentOutcome, Candidate, Trigger } from '../core/index.ts'
import type { Settings } from '../policy.ts'
import { AUTORUN_BOT_ID, AUTORUN_CHAT_ID, AUTORUN_RULE_ID, autorunThreshold } from './autorun-avgfps-config.ts'
import { AUTHOR, CHAT, CRASH_RULE, RECIPIENT, crashInstruction } from './crash-distribution-config.ts'
import type { Store } from './store.ts'

export function fpsCard(text: string) {
  const header = /^<card title="([^"\n]*性能[^"\n]*报告[^"\n]*)"/.exec(text)?.[1]
  if (text.split('报告编号').length !== 2 || text.split('<card ').length !== 2) return
  const report = text.match(/报告编号\s*[:：]\s*(\d{6,}\/[\w.-]+)(?=\s|<|$)/)?.[1]
  const cl = text.match(/perfdog链接[：:]\s*\[[^\]\n]*?(\d{6,})\]/i)?.[1]
  if (!header || !report || !cl || !report.startsWith(cl + '/') || !text.trimEnd().endsWith('</card>')) return
  const plain = text.replace(/<\/?(?:font|span|b|strong)\b[^>]*>/gi, '').replace(/&nbsp;/gi, ' ')
  if (plain.split('平均帧率').length !== 2) return
  const metric = plain.match(/平均帧率\s*(\d+(?:\.\d+)?)\s*(?:帧\/s|FPS)\s*[（(]\s*([↓↑])\s*([+-]?)(\d+(?:\.\d+)?)\s*[）)]/i)
  if (!metric || (metric[2] === '↓' ? metric[3] === '+' : metric[3] === '-')) return
  const drop = Number(metric[4]) * (metric[2] === '↓' ? 1 : -1), current = Number(metric[1])
  if (!Number.isFinite(drop) || !Number.isFinite(current) || current + drop < 0) return
  const baseline = plain.match(/基线(?:平均帧率|帧率)\s*[:：]?\s*(\d+(?:\.\d+)?)/)
  if (baseline && Math.abs(Number(baseline[1]) - current - drop) > 0.01) return
  return { header, current, drop, report, cl }
}

/** Check existing origins too, including work accepted before deterministic admission was installed. */
export function reportOwner(store: Store, report: string): string | undefined {
  const rows = store.db.prepare("SELECT t.id, m.value ->> '$.text' AS body FROM ticket t JOIN trigger m ON m.id = t.value ->> '$.origin.triggerId' "
    + "WHERE m.value ->> '$.actor.id' = ? AND m.value ->> '$.meta.chatId' = ? AND instr(m.value ->> '$.text', ?) > 0")
    .all(AUTORUN_BOT_ID, AUTORUN_CHAT_ID, report)
  return rows.find(row => fpsCard(String(row.body))?.report === report)?.id as string | undefined
}

function crashDelivery(settings: Settings) {
  const config = settings.sources.feishu?.config
  const reports = config?.privateReports as { chatId: string; ruleIds: string[]; userId: string }[] | undefined
  const recipients = reports?.filter(row => row.chatId === CHAT && row.ruleIds.includes(CRASH_RULE.id)) ?? []
  return recipients.length > 0 && recipients.every(row => row.userId === RECIPIENT)
}

export function fixedAssessment(settings: Settings, trigger: Trigger, owner?: (report: string) => string | undefined): AssessmentOutcome | undefined {
  if (settings.eval.mode === 'off' || !settings.sources.feishu?.enabled || trigger.source !== 'feishu'
    || trigger.actor.source !== 'feishu' || trigger.addressed || trigger.meta.direct || trigger.meta.rootId || trigger.meta.parentId) return
  const fps = trigger.meta.chatId === AUTORUN_CHAT_ID && !trigger.human && trigger.actor.id === AUTORUN_BOT_ID
  const daily = trigger.meta.chatId === CHAT && trigger.human && trigger.actor.id === AUTHOR
  if (!fps && !daily) return
  const enabled = settings.policy.rules.filter(rule => rule.enabled)
  const rule = enabled.find(r => r.id === (fps ? AUTORUN_RULE_ID : CRASH_RULE.id))
  if (!rule) return
  // A second rule targeting the same source must have the chance to match too.
  for (const other of enabled) {
    if (other === rule) continue
    const text = other.instruction.trim()
    if (text.includes(String(trigger.meta.chatId)) || text.includes(trigger.actor.id)) return
    // Only skip rules explicitly scoped to a different group, channel or human request.
    if (/^(?:仅处理|只处理|仅接收)(?:来自)?群[^。\n]*oc_[a-zA-Z0-9]+/.test(text)
      || /^(?:仅处理 GitHub|人 @|仅接收现有飞书白名单内真人私聊或明确 @)/.test(text)) continue
    return
  }
  let reason: string, title: string, name: string, facts: Record<string, unknown>
  if (fps) {
    const threshold = autorunThreshold(rule), card = fpsCard(trigger.text)
    if (!threshold || !card) return
    facts = { ...card, threshold }
    if (card.drop < threshold) {
      return { kind: 'ignore', reason: '均帧下降未达到 ' + threshold + ' FPS', audit: { deterministic: rule.id, facts } }
    }
    const existing = owner?.(card.report)
    if (existing) return { kind: 'ignore', reason: '相同报告编号及 CL 已有工单 ' + existing, audit: { deterministic: rule.id, facts, existing } }
    reason = '授权跑测报告均帧下降 ' + card.drop + ' FPS，达到 ' + threshold + ' FPS'
    title = '分析 autorun ' + card.header.slice(0, 78) + ' 均帧下降 ' + card.drop + ' FPS (CL ' + card.cl + ')'
    name = 'autorun-' + card.cl
  } else {
    if (crashInstruction(rule.instruction) !== CRASH_RULE.instruction || !trigger.text.includes('当前版本 Crash bug 分布情况')) return
    if (!crashDelivery(settings)) return { kind: 'unavailable', reason: 'Crash 私发配置缺失或冲突，暂停接单' }
    facts = { title: '当前版本 Crash bug 分布情况' }
    reason = '指定来源及作者发布 Crash 分布日报，按规则静默分析'
    title = '分析当前版本 Crash 分布并核对相关缺陷单'
    name = 'crash-dist-daily'
  }
  const scope = daily ? CRASH_RULE.instruction : rule.instruction
  const audit = { deterministic: rule.id, facts, matches: [{ rule_id: rule.id, reason }], intent_evidence: reason }
  if (settings.eval.mode === 'observe') return { kind: 'ignore', reason: { code: 'observed', values: { text: reason } },
    audit: { ...audit, would_accept: true, proposal: { title, scope, worktree_name: name } } }
  return { kind: 'accept', title, scope, name, reason, rules: [rule.id], audit }
}

export function fixedCandidate(settings: Settings, candidate: Candidate, owner?: (report: string) => string | undefined) {
  if (candidate.strength !== 'inferred' || candidate.triggers.length !== 1 || candidate.tickets.length) return
  return fixedAssessment(settings, candidate.triggers[0]!, owner)
}
