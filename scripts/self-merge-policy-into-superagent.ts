/**
 * delivery 段的「worker 自行合并 PR」改造：从本机 superagent 的 prompt revision 里
 * 精确替换掉 auto-merge 那几句，换成 self-merge 规则。内容与 prompts/team/delivery.md 一致。
 *   npx tsx scripts/self-merge-policy-into-superagent.ts           # 预览
 *   npx tsx scripts/self-merge-policy-into-superagent.ts --write   # 备份后落库
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Prompts } from '../src/app/prompts.ts'
import { Store } from '../src/app/store.ts'

/** The auto-merge sentences to drop, as they were joined into one paragraph. */
const DROPPED: readonly string[] = [
  'Never enable auto-merge as the agent account, so the agent does not merge its own work: enable it only with the merge CLI this section names, as `<merge CLI> pr merge <number> --auto --merge --match-head-commit <sha> --repo $DSH_SUPERAGENT_GITHUB_REPOSITORY`. ',
  'When this section names no merge CLI, a person merges every PR. ',
  'With a merge CLI, enable auto-merge for the head commit of a PR you opened from the ticket branch once all of these hold: the PR is ready; it changes fewer than 200 lines (additions plus deletions); each approval those instructions require covers that commit; and if it changes what users see, those instructions name who approves such changes and that approval covers the commit. ',
  'Report ready without waiting for approvals, and enable auto-merge when they arrive. ',
  'Otherwise a person merges the PR; say so in your report. ',
  'Withdraw auto-merge with `<merge CLI> pr merge <number> --disable-auto --repo $DSH_SUPERAGENT_GITHUB_REPOSITORY` as soon as any of these stops holding, such as when a review requests changes, and before you push to the PR; enable it again once they hold for the new head. ',
  'Withdraw auto-merge first as above. ',
]
const SELF_MERGE = [
  "Merge your own ticket's pull request once it is ready: no person has to approve it first, and do not use auto-merge, which GitHub may not offer this repository.",
  'Reread the PR first: it is still open and mergeable, has no merge conflicts, its head is still the commit you verified, and it is the PR you opened from the ticket branch.',
  'Merge with `gh pr merge <number> --merge --match-head-commit <sha> --repo $DSH_SUPERAGENT_GITHUB_REPOSITORY`, so the merge applies to exactly the commit you verified; if the head has moved, verify the new commits before merging.',
  'Do this on your own only for a ready PR you opened from the ticket branch when it changes fewer than 200 lines (additions plus deletions); a larger change, or one that changes what users see where these instructions name who approves such changes without that approval, waits for a person to merge, and say so in your report.',
  'If the repository configures CI on the head, it must pass first; 0/0 checks mean the repository has no checks, so say that instead of claiming CI passed.',
  "Never merge for a reviewer, against a person's hold, or on behalf of anyone else; report ready without waiting for approvals.",
  'Take the credit rewrite below before merging, since no later chance exists once the PR has merged.',
].join(' ')

const HOME = process.env.USERPROFILE ?? ''
const STATE = join(HOME, '.dsh', 'state', 'superagent')
const store = new Store(join(STATE, 'orchestrator.sqlite'))
try {
  const prompts = new Prompts(store, () => 100000, () => undefined, () => true)
  const current = prompts.current()
  let delivery = current.config.delivery
  const missing = DROPPED.filter(sentence => !delivery.includes(sentence))
  if (missing.length) {
    console.error('These auto-merge sentences were not found; the revision has drifted from what this script expects:')
    missing.forEach(sentence => console.error('  ' + sentence.slice(0, 120)))
    console.error('\nNothing written.')
    process.exitCode = 1
  } else {
    for (const sentence of DROPPED) delivery = delivery.replace(sentence, '')
    delivery = delivery.replace('Never approve or merge on behalf of a reviewer.', `${SELF_MERGE} Never approve or merge on behalf of a reviewer.`)
    const config = { ...current.config, delivery }
    prompts.validate(config)
    const changed = current.config.delivery !== config.delivery
    console.log(`prompts changed: ${changed} (revision ${current.revision})`)
    console.log('--- auto-merge / merge CLI lines after ---')
    for (const line of delivery.split(/(?<=\.) /).filter(s => /auto-merge|merge CLI/.test(s))) console.log('  ' + line.slice(0, 170))
    if (!changed) console.log('\nAlready configured; no version written.')
    else if (process.argv.includes('--write')) {
      const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-')
      const backup = join(STATE, 'backups', `self-merge-policy-${stamp}`)
      mkdirSync(backup, { recursive: true })
      writeFileSync(join(backup, 'settings.json'), JSON.stringify(store.settings(), null, 2), { encoding: 'utf8', mode: 0o600 })
      writeFileSync(join(backup, 'prompts.json'), JSON.stringify(current, null, 2), { encoding: 'utf8', mode: 0o600 })
      const saved = prompts.save(config, current.revision, 'panel')
      console.log(`\nBackup: ${backup}`)
      console.log(`Written: prompts=${saved.revision}; applies on subsequent model requests.`)
    } else console.log('\n(dry run; pass --write to back up and save)')
  }
} finally { store.close() }
