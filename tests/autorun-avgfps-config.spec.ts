import { expect, it } from 'vitest'
import { AUTORUN_BOT_ID, AUTORUN_CHAT_ID, AUTORUN_RULE_ID, autorunRule, withAutorunAvgfps } from '../src/app/autorun-avgfps-config.ts'
import { composeSkill, defaultPrompts, updatePromptBlock } from '../src/app/prompts.ts'
import { CRASH_RULE_ID, withCrashDistribution } from '../src/app/crash-distribution-config.ts'
import { SettingsSchema } from '../src/policy.ts'

const base = () => SettingsSchema.parse({ sources: { feishu: { enabled: true, config: {
  chats: [{ chatId: 'oc_existing', listen: 'all' }], directMessages: true,
} } }, policy: { sources: { feishu: { allowed: [], bots: [] } }, rules: [{ id: 'other', name: 'Other', enabled: true, instruction: 'Keep this rule.' }] } })

it('adds the autorun chat and rule without replacing existing configuration', () => {
  const settings = base(), prompts = defaultPrompts()
  const next = withAutorunAvgfps(settings, prompts)
  expect(next.settings.policy.rules.map(rule => rule.id)).toEqual(['other', AUTORUN_RULE_ID])
  expect(next.settings.sources.feishu?.config.chats).toEqual([
    { chatId: 'oc_existing', listen: 'all' }, { chatId: AUTORUN_CHAT_ID, name: '性能测试群', listen: 'all' },
  ])
  expect(AUTORUN_RULE_ID && next.settings.policy.rules[1]?.instruction).toContain('>= 5.0 FPS')
  expect(next.settings.policy.sources.feishu?.bots).toEqual([{ id: AUTORUN_BOT_ID, name: 'autorun推送' }])
  expect(next.prompts.scope).toContain('后台任务等待')
  expect(next.prompts.delivery).toContain('完整飞书文档')
  expect(next.prompts.delivery).toContain('事件级前后 diff')
  expect(next.prompts.skills['autorun-feishu-report']).toContain('lark-doc\\SKILL.md')
})

it('is idempotent and preserves an already monitored chat', () => {
  const settings = base()
  settings.sources.feishu!.config.chats = [{ chatId: AUTORUN_CHAT_ID, listen: 'all' }]
  const first = withAutorunAvgfps(settings, defaultPrompts())
  expect(withAutorunAvgfps(first.settings, first.prompts)).toEqual(first)
})

it('points autorun at the bundled Feishu writing instructions without replacing team guidance', () => {
  const { prompts } = withAutorunAvgfps(base(), defaultPrompts())
  const guide = composeSkill(prompts, 'analysis-report')
  expect(composeSkill(prompts, 'autorun-feishu-report')).toContain('「飞书帧率报告」')
  expect(guide).toContain('## 飞书帧率报告')
  expect(guide).toContain('标题、结构、篇幅和排版由作者根据材料决定')
  expect(guide).not.toContain('用发现作小标题')
  prompts.skills['analysis-report'] = 'Team guide'
  expect(composeSkill(withAutorunAvgfps(base(), prompts).prompts, 'analysis-report')).toBe('Team guide')
})

it('preserves an edited FPS threshold when refreshing the integration', () => {
  const first = withAutorunAvgfps(base(), defaultPrompts())
  first.settings.policy.rules[1] = autorunRule(6.5)
  expect(withAutorunAvgfps(first.settings, first.prompts)).toEqual(first)
})

it('replaces an earlier version of its own lines instead of stacking a second copy', () => {
  const first = withAutorunAvgfps(base(), defaultPrompts())
  const stale = { ...first.prompts, delivery: first.prompts.delivery.replace(/回帖首句同时.*$/m, '回帖第一句必须写明证据强度：本次是否做了事件级前后 diff（两侧 trace 均已分析）、只有单侧 trace 构成、还是仅有卡片与日志旁证。') }
  const next = withAutorunAvgfps(first.settings, stale)
  expect(next.prompts.delivery).not.toContain('回帖第一句必须')
  expect(next.prompts.delivery.split('\n').filter(line => line.includes('完整飞书文档'))).toHaveLength(1)
  expect(next.prompts.delivery).toContain('事件级前后 diff')
  expect(withAutorunAvgfps(next.settings, next.prompts)).toEqual(next)
})

it('migrates duplicate and unclosed integration blocks without deleting later rules', () => {
  const old = 'manual\r\nold\r\n<!-- perf -->\r\nold\r\ncrash\r\nautorun'
  const migrated = updatePromptBlock(old, 'perf', 'current', ['old'])
  expect(migrated).toBe('manual\n<!-- perf -->\ncurrent\n<!-- /perf -->\ncrash\nautorun')
  expect(updatePromptBlock(migrated, 'perf', 'current')).toEqual(migrated)
  expect(updatePromptBlock(migrated, 'perf', 'new')).toEqual(migrated.replace('current', 'new'))
})

it('requires a private source and preserves existing recipient rules across crash upgrades', () => {
  expect(() => withCrashDistribution(SettingsSchema.parse({}), defaultPrompts())).toThrow('Feishu')
  const settings = base()
  settings.sources.feishu!.config.cli = 'lark-cli'
  const first = withCrashDistribution(settings, defaultPrompts())
  const reports = first.settings.sources.feishu!.config.privateReports as { ruleIds: string[] }[]
  reports[0]!.ruleIds = ['other']
  const next = withCrashDistribution(first.settings, first.prompts)
  expect(next.settings.sources.feishu!.config.privateReports).toMatchObject([{ ruleIds: ['other', CRASH_RULE_ID] }])
  expect(withCrashDistribution(next.settings, next.prompts)).toEqual(next)
})

it('does not silently broaden a mentions-only chat', () => {
  const settings = base()
  settings.sources.feishu!.config.chats = [{ chatId: AUTORUN_CHAT_ID, listen: 'mentions' }]
  expect(() => withAutorunAvgfps(settings, defaultPrompts())).toThrow('mentions-only')
})

it('adds the autorun bot even when another bot already holds a different id', () => {
  const settings = base()
  settings.policy.sources.feishu!.bots = [{ id: 'ou_other', name: 'Example_Bot' }]
  const next = withAutorunAvgfps(settings, defaultPrompts())
  expect(next.settings.policy.sources.feishu?.bots).toEqual([
    { id: 'ou_other', name: 'Example_Bot' }, { id: AUTORUN_BOT_ID, name: 'autorun推送' },
  ])
})
