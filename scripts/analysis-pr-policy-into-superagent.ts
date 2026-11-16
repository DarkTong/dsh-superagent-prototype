/**
 * 把「分析类工单不产出仓库文件 / 分析类 PR 用 close 不用 merge」写进 superagent 的 delivery 段。
 *   npx tsx scripts/analysis-pr-policy-into-superagent.ts           # 预览
 *   npx tsx scripts/analysis-pr-policy-into-superagent.ts --write   # 备份后落库
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Prompts } from '../src/app/prompts.ts'
import { Store } from '../src/app/store.ts'

const MARKER = '<!-- analysis-pr-not-a-delivery -->'
const POLICY = [
  MARKER,
  'Reproduction and analysis scripts are working artifacts, not deliverables: keep them in the ticket directory and out of the repository.',
  'A report or script that an earlier ticket committed is not authorization to commit another; precedent does not create scope.',
  'A pull request that only adds analysis documents or one-off scripts is not a delivery: close it with `gh pr close` rather than merging it, and do not wait for a person to merge it.',
  'When a person asks to clear residual tickets, close such pull requests instead of merging them, so scratch files do not accumulate on the default branch.',
].join('\n')

const HOME = process.env.USERPROFILE ?? ''
const STATE = join(HOME, '.dsh', 'state', 'superagent')
const store = new Store(join(STATE, 'orchestrator.sqlite'))
try {
  const prompts = new Prompts(store, () => 100000, () => undefined, () => true)
  const current = prompts.current()
  const base = current.config.delivery.split(MARKER)[0]!.trimEnd()
  const config = { ...current.config, delivery: `${base}\n${POLICY}` }
  prompts.validate(config)
  const changed = current.config.delivery !== config.delivery
  console.log(`prompts changed: ${changed} (revision ${current.revision})`)
  console.log(`--- appended policy ---\n${POLICY}`)
  if (!changed) console.log('\nAlready configured; no version written.')
  else if (process.argv.includes('--write')) {
    const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-')
    const backup = join(STATE, 'backups', `analysis-pr-policy-${stamp}`)
    mkdirSync(backup, { recursive: true })
    writeFileSync(join(backup, 'settings.json'), JSON.stringify(store.settings(), null, 2), { encoding: 'utf8', mode: 0o600 })
    writeFileSync(join(backup, 'prompts.json'), JSON.stringify(current, null, 2), { encoding: 'utf8', mode: 0o600 })
    const saved = prompts.save(config, current.revision, 'panel')
    console.log(`\nBackup: ${backup}`)
    console.log(`Written: prompts=${saved.revision}; applies on subsequent model requests.`)
  } else console.log('\n(dry run; pass --write to back up and save)')
} finally { store.close() }
