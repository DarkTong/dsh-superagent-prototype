/** Preview or install the Crash distribution watch after backing up both settings and prompts. */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Prompts } from '../src/app/prompts.ts'
import { Store } from '../src/app/store.ts'
import { policyVersion } from '../src/policy.ts'
import { CRASH_RULE, withCrashDistribution } from '../src/app/crash-distribution-config.ts'

const STATE = join(process.env.USERPROFILE ?? '', '.dsh', 'state', 'superagent')
const store = new Store(join(STATE, 'orchestrator.sqlite'))
try {
  const settings = store.settings()
  const prompts = new Prompts(store, () => 100000, () => undefined, () => true)
  const current = prompts.current()
  const next = withCrashDistribution(settings, current.config)
  prompts.validate(next.prompts)
  const policyChanged = JSON.stringify(settings) !== JSON.stringify(next.settings)
  const promptsChanged = JSON.stringify(current.config) !== JSON.stringify(next.prompts)
  console.log(`policy changed: ${policyChanged}; prompts changed: ${promptsChanged}`)
  console.log(CRASH_RULE.instruction)
  if (!process.argv.includes('--write')) console.log('(dry run; pass --write to back up and save)')
  else if (policyChanged || promptsChanged) {
    const backup = join(STATE, 'backups', `crash-distribution-${new Date().toISOString().replaceAll(/[:.]/g, '-')}`)
    mkdirSync(backup, { recursive: true })
    writeFileSync(join(backup, 'settings.json'), JSON.stringify(settings, null, 2), { encoding: 'utf8', mode: 0o600 })
    writeFileSync(join(backup, 'prompts.json'), JSON.stringify(current, null, 2), { encoding: 'utf8', mode: 0o600 })
    store.atomic(() => {
      if (policyChanged) store.saveSettings(next.settings, { source: 'panel', block: 'policy', policyVersion: policyVersion(next.settings), policyChanged: true, notified: [] })
      if (promptsChanged) prompts.save(next.prompts, current.revision, 'panel')
    })
    console.log(`Backup: ${backup}\nSaved policy and prompts; new model requests use them immediately.`)
    console.log('Policy and prompts are installed. Save the Feishu source block through the running management API before enabling traffic.')
  } else console.log('Already configured; no version written.')
} finally { store.close() }
