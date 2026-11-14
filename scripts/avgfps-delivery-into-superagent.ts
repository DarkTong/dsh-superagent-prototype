/**
 * 把「回帖 = 内容与受众，不是发送动作」写进均帧告警规则，修「worker 用 lark-cli 直接发消息、
 * 落到群主会话并绕过 100 词上限」的问题。只改这一条规则，不动其他规则或既有设置。
 *   npx tsx scripts/avgfps-delivery-into-superagent.ts           # 预览
 *   npx tsx scripts/avgfps-delivery-into-superagent.ts --write   # 备份后落库
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { policyVersion } from '../src/policy.ts'

const HOME = process.env.USERPROFILE ?? ''
const STATE = join(HOME, '.dsh', 'state', 'superagent')
const RULE_ID = 'avgfps-regression'
/** 原文这句把「回帖」当动作，worker 据此认为自己有权直接发消息。 */
const FROM = '最后回帖给出结论与下一步建议。'
const TO = '最后用 orchestrator_report(state=ready) 交出结论与下一步建议，由 orchestrator 投递回帖到卡片所在话题。'
const DELIVERY = [
  '交付纪律：本规则的「回帖」指内容与受众，不是发送动作。飞书消息一律经 orchestrator_report / orchestrator_reply 由 host 投递（host 在源线程内回复，落在卡片话题里）；',
  '不得直接调 lark-cli im +messages-reply 或 +messages-send —— 那会绕过 100 词上限，并可能落到群主会话。',
  '回帖正文保持简短，详细分析留在既有报告或已有文档中，有可访问链接时附上。',
].join('')

const store = new Store(join(STATE, 'orchestrator.sqlite'))
try {
  const settings = store.settings()
  const rule = settings.policy.rules.find(item => item.id === RULE_ID)
  if (!rule) throw new Error(`Missing rule: ${RULE_ID}`)
  if (!rule.instruction.includes(FROM) && !rule.instruction.includes(TO)) {
    throw new Error(`The rule no longer reads as expected; refusing to rewrite it. Expected to find:\n${FROM}`)
  }
  const instruction = rule.instruction.includes(DELIVERY) ? rule.instruction
    : `${rule.instruction.trimEnd().includes(TO) ? rule.instruction.trimEnd() : rule.instruction.trimEnd().replace(FROM, TO)}\n\n${DELIVERY}`
  const rules = settings.policy.rules.map(item => item.id === RULE_ID ? { ...item, instruction } : item)
  const next = { ...settings, policy: { ...settings.policy, rules } }
  const changed = JSON.stringify(settings) !== JSON.stringify(next)

  console.log(`policy changed: ${changed} (revision ${store.blockRevision('policy')})`)
  console.log(`--- ${RULE_ID} after ---\n${instruction}`)
  if (!process.argv.includes('--write')) console.log('\n(dry run; pass --write to back up and save)')
  else if (!changed) console.log('\nAlready configured; no version written.')
  else {
    const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-')
    const backup = join(STATE, 'backups', `avgfps-delivery-${stamp}`)
    mkdirSync(backup, { recursive: true })
    writeFileSync(join(backup, 'settings.json'), JSON.stringify(settings, null, 2), { encoding: 'utf8', mode: 0o600 })
    store.atomic(() => store.saveSettings(next, { source: 'panel', block: 'policy',
      policyVersion: policyVersion(next), policyChanged: true, notified: [] }))
    console.log(`\nBackup: ${backup}`)
    console.log(`Written: policy=${store.blockRevision('policy')}; applies to new assessments and tickets.`)
  }
} finally { store.close() }
