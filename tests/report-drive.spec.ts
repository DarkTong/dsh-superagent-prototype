import { describe, expect, it } from 'vitest'
import { Commands } from '../src/infra/commands.ts'
import { analysisDelivery, crashParagraphReview } from '../src/app/analysis-report.ts'
import { CRASH_RULE, CRASH_RULE_ID, crashInstruction } from '../src/app/crash-distribution-config.ts'
import { AUTORUN_RULE_ID } from '../src/app/autorun-avgfps-config.ts'
import { composePrompt, composeSkill, defaultPrompts } from '../src/app/prompts.ts'
import { existingReport, publishDraft, reportAccount, reportFolder, reportKind, reportLink } from '../src/app/report-drive.ts'
import type { Ticket } from '../src/core/index.ts'
import { SettingsSchema } from '../src/policy.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { fakeDrive } from './fixtures/report-drive.ts'

const ticket = (...rules: string[]) => ({
  id: 'job', title: '分析', mandate: { strength: 'inferred', actor: { source: 'feishu' }, basis: { rules } },
}) as Ticket
const draft = '# 分布\n\n**无需接手。**\n\n## 证据\n\n[单据](https://example.test/case) 已关闭。'
const check = () => {}

describe('Feishu report folders', () => {
  it.each([
    [CRASH_RULE_ID, 'Crash 分布'], [AUTORUN_RULE_ID, '帧率回退分析'], ['avgfps-regression', '帧率回退分析'],
    ['memory-leak-analysis', '内存泄漏分析'], ['other', '其他分析'],
  ])('selects the category for %s from the admission rules', async (rule, category) => {
    const { cli, folders } = fakeDrive()
    const t = ticket(rule)
    t.title = 'Crash FPS leakage' // Never classify on a title from a sender.
    const resolved = await reportFolder(cli, t)
    expect(resolved.category).toBe(category)
    expect(resolved.parent_token).toBe(folders.find(f => f.name === category)!.token)
  })

  it('ignores legacy destinations and refuses missing, paused or disabled bot accounts', () => {
    expect(() => reportKind(ticket(AUTORUN_RULE_ID, CRASH_RULE_ID))).toThrow('Conflicting')
    expect(() => reportAccount(SettingsSchema.parse({}))).toThrow('Configure')
    const config = feishuKind.schema.parse({ cli: 'bot', reportFolder: 'https://team.feishu.cn/drive/folder/Personal' })
    expect(config).not.toHaveProperty('reportFolder')
    expect(feishuKind.fields.some(field => field.key === 'reportFolder')).toBe(false)
    const settings = (enabled: boolean, paused = false) => SettingsSchema.parse({ paused, sources: { feishu: { enabled, config } } })
    expect(reportAccount(settings(true))).toBe('bot')
    expect(() => reportAccount(settings(false))).toThrow('Configure')
    expect(() => reportAccount(settings(true, true))).toThrow('paused')
  })

  it('never falls back to a personal folder or publishes to the bot root on an invalid route', async () => {
    const { cli, folders, lark, state } = fakeDrive()
    const read = () => reportFolder(cli, ticket(CRASH_RULE_ID))
    for (const token of ['', undefined, 'https://example.feishu.cn/drive/folder/Personal']) {
      lark.mockResolvedValueOnce({ token } as never)
      await expect(read()).rejects.toThrow('Drive root')
    }
    const folder = folders[0]!
    for (const invalid of [{ owner_id: 'ou_person' }, { owner_id: '' }, { parent_token: 'personal' }, { token: 'root' }, { type: 'shortcut' }]) {
      folders[0] = { ...folder, ...invalid }
      await expect(read()).rejects.toThrow(/Missing Feishu category|misplaced/)
    }
    expect(state.creates).toBe(0)
    expect(lark.mock.calls.every(([args]) => args[0] === 'api' || JSON.parse(args[4]!).folder_token === 'root')).toBe(true)
  })

  it('requires a unique direct child even when matching across pages', async () => {
    const { cli, folders, lark } = fakeDrive()
    const read = () => reportFolder(cli, ticket(CRASH_RULE_ID))
    lark.mockResolvedValueOnce({ token: 'root' } as never)
    lark.mockResolvedValueOnce({ files: [], has_more: true, next_page_token: 'p2' } as never)
    await expect(read()).resolves.toEqual({ category: 'Crash 分布', parent_token: 'folder0' })
    expect(JSON.parse(lark.mock.calls[2]![0][4]!)).toMatchObject({ folder_token: 'root', page_token: 'p2' })
    lark.mockResolvedValueOnce({ token: 'root' } as never)
    lark.mockResolvedValueOnce({ files: folders, has_more: true, next_page_token: 'p2' } as never)
    await expect(read()).rejects.toThrow('Ambiguous')
    lark.mockResolvedValueOnce({ token: 'root' } as never)
    lark.mockResolvedValueOnce({ files: [], has_more: true } as never)
    await expect(read()).rejects.toThrow('pagination')
    folders.shift()
    await expect(read()).rejects.toThrow('Missing Feishu category')
    expect(lark.mock.calls.every(([args]) => args[1] === 'GET' || (args[0] === 'drive' && args[2] === 'list'))).toBe(true)
  })

  it('rejects wrong folders, spoofed links and an incorrect readback ID', async () => {
    const { cli, add, lark } = fakeDrive()
    const entry = add('folder2', 'id', '报告', '正文')
    for (const url of ['https://feishu.cn@x.com/docx/a', 'https://user@a.feishu.cn/docx/b',
      'https://example.feishu.cn:4433/docx/y', 'https://a.feishu.cn/wiki/no', 'http://a.feishu.cn/docx/id']) {
      expect(() => reportLink(url)).toThrow('Feishu')
    }
    await expect(existingReport(cli, 'folder1', reportLink(entry.url))).rejects.toThrow('outside')
    expect(lark).toHaveBeenCalledTimes(1)
    entry.token = 'wrong'
    await expect(existingReport(cli, 'folder2', reportLink(entry.url.replace('/id', '/wrong')))).rejects.toThrow('ID mismatch')
  })

  it('publishes once across a lost response, concurrent retry and later rechecks, with distinct revisions', async () => {
    const { cli, state, docs, lark } = fakeDrive()
    const send = (text = draft) => publishDraft(cli, 'folder0', ticket(CRASH_RULE_ID), text, check)
    state.loseResponse = true
    await expect(send()).rejects.toThrow('timeout')
    state.loseResponse = false
    expect(await Promise.all([send(), send()])).toEqual([docs[0]!.url, docs[0]!.url])
    expect(state.creates).toBe(1)
    const updated = draft + '\n补充证据'
    const links = await Promise.all([send(updated), send(updated)])
    expect(state.creates).toBe(2)
    expect(links).toEqual([docs[1]!.url, docs[1]!.url])
    expect(docs[1]!.parent_token).toBe('folder0')
    expect(lark.mock.calls.find(([args]) => args[1] === '+create')![0].join(' ')).not.toContain('无需接手')
    docs[0]!.content = '意外的文档'
    await expect(send()).rejects.toThrow('readback differs')
    expect(state.creates).toBe(2)
  })

  it('refuses to publish a stale ticket or a draft containing private machine details', async () => {
    const { cli, state } = fakeDrive()
    const send = (body: string, verify = check) => publishDraft(cli, 'folder0', ticket(), body, verify)
    await expect(send(draft, () => { throw new Error('ended') })).rejects.toThrow('ended')
    for (const body of ['C:\\Users\\test\\secret', '![x](file:///a)', '-LoginName=demo', '<img src="private">']) {
      await expect(send(body)).rejects.toThrow('Remove local paths')
    }
    expect(state.creates).toBe(0)
  })

  it('keeps paths and extra URLs out of the four summary fields before any remote operation', async () => {
    const { cli, lark } = fakeDrive()
    const context = { feishu: () => cli, account: () => 'bot', crash: crashParagraphReview(), checkCurrent: check }
    for (const evidence of ['C:\\a\\report.md', '输出 /tmp/report', 'https://evil.test', 'file://share', 'line\nmore']) {
      await expect(analysisDelivery(ticket(CRASH_RULE_ID), '', { conclusion: 'a', impact: 'b', evidence, next_action: 'c' }, context))
        .rejects.toThrow('four short lines')
    }
    expect(lark).not.toHaveBeenCalled()
    await expect(analysisDelivery(ticket('avgfps-regression'), '', undefined, context)).rejects.toThrow('needs analysis')
    await expect(analysisDelivery(ticket('other'), '', undefined, context)).resolves.toBeUndefined()
  })

  it('renders the old private-delivery text without mutating saved revisions or custom scope', () => {
    const old = CRASH_RULE.instruction.replace('完整飞书报告链接。', '完整报告路径。')
    expect(crashInstruction(old)).toBe(CRASH_RULE.instruction)
    expect(crashInstruction(old + 'additional')).toBe(old + 'additional')
    const config = defaultPrompts()
    config.skills[CRASH_RULE_ID] = '主机归档后附上路径，只私发指定收件人。'
    config.delivery = '结果包含 @结论、各相关单的核心结论及本地完整报告路径；报告不得声称已发送，只有主机的私发回执才算送达。'
    expect(composeSkill(config, CRASH_RULE_ID)).toContain('飞书文档链接')
    expect(composePrompt(config, 'worker')).not.toContain('本地完整报告路径')
    expect(config.delivery).toContain('本地完整报告路径')
  })

  it('passes long UTF-8 Markdown over stdin without shell arguments', async () => {
    const commands = new Commands(() => { throw new Error('no deployment') }, {}, new AbortController().signal)
    const body = '报告 & "$" '.repeat(8000)
    expect(await commands.run(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], undefined, body)).toBe(body)
  })
})
