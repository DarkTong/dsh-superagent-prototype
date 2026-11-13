/**
 * 配置内存泄漏群 AI 分析报告的命名规则，不改其他来源或已有设置。
 *   npx tsx scripts/memleak-report-naming-into-superagent.ts           # 预览
 *   npx tsx scripts/memleak-report-naming-into-superagent.ts --write   # 备份后落库
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Prompts } from '../src/app/prompts.ts'
import { Store } from '../src/app/store.ts'
import { policyVersion } from '../src/policy.ts'

const RULE_ID = 'fb823fdf-24de-4900-b8cc-711cb585d22c'
const RULE_LINE = 'AI 分析报告的文档名统一为「机型+版本+地图内存泄漏跑测」，例如「3060-release1259695-rush01内存泄漏跑测」。'
const DELIVERY = [
  '内存泄漏-自动跑测录制多局数据群的 AI 分析报告，文档名统一为「机型+版本+地图内存泄漏跑测」，例如「3060-release1259695-rush01内存泄漏跑测」。',
  '从该次跑测通知和产物中核实机型、版本与地图后替换对应字段；不得保留占位符或沿用通用报告名。',
].join('\n')
const STATE = join(process.env.USERPROFILE ?? '', '.dsh', 'state', 'superagent')
const store = new Store(join(STATE, 'orchestrator.sqlite'))
try {
  const settings = store.settings()
  const prompts = new Prompts(store, () => 100000, () => undefined, () => true)
  const current = prompts.current()
  const rules = settings.policy.rules.map(rule => rule.id === RULE_ID && !rule.instruction.includes(RULE_LINE)
    ? { ...rule, instruction: `${rule.instruction.trimEnd()}\n\n${RULE_LINE}` } : rule)
  if (!rules.some(rule => rule.id === RULE_ID)) throw new Error(`Missing memory-leak monitoring rule: ${RULE_ID}`)
  const nextSettings = { ...settings, policy: { ...settings.policy, rules } }
  const delivery = current.config.delivery.includes(DELIVERY) ? current.config.delivery
    : `${current.config.delivery.trimEnd()}\n${DELIVERY}`
  const nextPrompts = { ...current.config, delivery }
  prompts.validate(nextPrompts)
  const policyChanged = JSON.stringify(settings) !== JSON.stringify(nextSettings)
  const promptsChanged = JSON.stringify(current.config) !== JSON.stringify(nextPrompts)
  console.log(`policy changed: ${policyChanged} (revision ${store.blockRevision('policy')})`)
  console.log(`prompts changed: ${promptsChanged} (revision ${current.revision})`)
  console.log(`--- report naming ---\n${DELIVERY}`)
  if (!process.argv.includes('--write')) console.log('\n(dry run; pass --write to back up and save)')
  else if (!policyChanged && !promptsChanged) console.log('\nAlready configured; no version written.')
  else {
    const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-')
    const backup = join(STATE, 'backups', `memleak-report-naming-${stamp}`)
    mkdirSync(backup, { recursive: true })
    writeFileSync(join(backup, 'settings.json'), JSON.stringify(settings, null, 2), { encoding: 'utf8', mode: 0o600 })
    writeFileSync(join(backup, 'prompts.json'), JSON.stringify(current, null, 2), { encoding: 'utf8', mode: 0o600 })
    store.atomic(() => {
      if (policyChanged) store.saveSettings(nextSettings, { source: 'panel', block: 'policy',
        policyVersion: policyVersion(nextSettings), policyChanged: true, notified: [] })
      if (promptsChanged) prompts.save(nextPrompts, current.revision, 'panel')
    })
    console.log(`\nBackup: ${backup}`)
    console.log(`Written: policy=${store.blockRevision('policy')}, prompts=${prompts.current().revision}; applies on subsequent model requests.`)
  }
} finally { store.close() }
