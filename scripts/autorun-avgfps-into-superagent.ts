/**
 * 配置 autorun 卡片均帧下降分析，不改其他规则、授权、执行器或技能。
 *   npx tsx scripts/autorun-avgfps-into-superagent.ts           # 预览
 *   npx tsx scripts/autorun-avgfps-into-superagent.ts --write   # 备份后落库
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Prompts } from '../src/app/prompts.ts'
import { Store } from '../src/app/store.ts'
import { policyVersion } from '../src/policy.ts'
import { AUTORUN_RULE, withAutorunAvgfps } from '../src/app/autorun-avgfps-config.ts'

const STATE = join(process.env.USERPROFILE ?? '', '.dsh', 'state', 'superagent')
const store = new Store(join(STATE, 'orchestrator.sqlite'))
try {
  const settings = store.settings()
  const prompts = new Prompts(store, () => 100000, () => undefined, () => true)
  const current = prompts.current()
  const policyRevision = store.blockRevision('policy')
  const sourceRevision = store.blockRevision('source:feishu')
  const next = withAutorunAvgfps(settings, current.config)
  prompts.validate(next.prompts)
  const policyChanged = JSON.stringify(settings.policy) !== JSON.stringify(next.settings.policy)
  const sourceChanged = JSON.stringify(settings.sources) !== JSON.stringify(next.settings.sources)
  const promptsChanged = JSON.stringify(current.config) !== JSON.stringify(next.prompts)
  console.log(`policy changed: ${policyChanged} (revision ${policyRevision})`)
  console.log(`feishu source changed: ${sourceChanged} (revision ${sourceRevision})`)
  console.log(`prompts changed: ${promptsChanged} (revision ${current.revision})`)
  console.log(`--- ${AUTORUN_RULE.id} ---\n${AUTORUN_RULE.instruction}`)
  if (!process.argv.includes('--write')) console.log('\n(dry run; pass --write to back up and save)')
  else if (!policyChanged && !sourceChanged && !promptsChanged) console.log('\nAlready configured; no version written.')
  else {
    // Refuse a stale write rather than overwriting another operator's intervening change.
    if (policyRevision !== store.blockRevision('policy') || sourceRevision !== store.blockRevision('source:feishu')) {
      throw new Error('Configuration changed during setup; reload and retry')
    }
    const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-')
    const backup = join(STATE, 'backups', `autorun-avgfps-${stamp}`)
    mkdirSync(backup, { recursive: true })
    writeFileSync(join(backup, 'settings.json'), JSON.stringify(settings, null, 2), { encoding: 'utf8', mode: 0o600 })
    writeFileSync(join(backup, 'prompts.json'), JSON.stringify(current, null, 2), { encoding: 'utf8', mode: 0o600 })
    store.atomic(() => {
      if (policyChanged) store.saveSettings(next.settings, { source: 'panel', block: 'policy',
        policyVersion: policyVersion(next.settings), policyChanged: true, notified: [] })
      if (sourceChanged) store.saveSettings(next.settings, { source: 'panel', block: 'source:feishu',
        policyVersion: policyVersion(next.settings), policyChanged: false, notified: [] })
      if (promptsChanged) prompts.save(next.prompts, current.revision, 'panel')
    })
    console.log(`\nBackup: ${backup}`)
    console.log(`Written: policy=${store.blockRevision('policy')}, feishu=${store.blockRevision('source:feishu')}, prompts=${prompts.current().revision}`)
    console.log('New policy applies to subsequent assessments; restart dsh-superagent to pick up the added Feishu chat.')
  }
} finally { store.close() }
