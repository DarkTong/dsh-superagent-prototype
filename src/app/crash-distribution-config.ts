/** Configuration for the silent Crash-distribution watch and its private, evidence-based analysis report. */
import type { PromptConfig } from './prompts.ts'
import type { Rule, Settings } from '../policy.ts'
import type { FeishuConfig } from '../sources/feishu.ts'

export const CRASH_RULE_ID = 'stability-crash-distribution'
export const CRASH_SKILL_NAME = 'stability-crash-distribution'
export const CHAT = 'oc_demoChat'
export const AUTHOR = 'ou_demoAuthor'
export const RECIPIENT = 'ou_demoRecipient'
const RECIPIENT_CHAT = 'oc_demoRecipientChat'

export const CRASH_RULE: Rule = { id: CRASH_RULE_ID, name: '稳定性报告群 Crash 分布静默分析', enabled: true, instruction: [
  `只处理群「稳定性报告群」(${CHAT}) 中指定发布人（${AUTHOR}）发布、正文含「当前版本 Crash bug 分布情况」的新消息。这是已获用户授权的固定分析请求，不要求消息 @机器人。其他群、其他作者、其他标题不接。`,
  '接单与整个分析过程必须静默：省略 acknowledgement，不调用 orchestrator_ack，不在来源群发文字、表情、回复、加急或其他通知。只有用户本人在该群主动 @机器人提出请求时，才按显式请求在原会话回复。',
  'worker 必须调用 `dsh-superagent-stability-crash-distribution`，读取并执行其正本技能。读取原消息和截图，核实是否 @指定收件人，读取消息内全部 TAPD 链接，对其中与指定收件人有关的缺陷单逐一做多源分析；未 @也要报告，不得代替处理人操作单据。',
  '这是只读取证和报告任务，不是代码修改任务。禁止修改代码、创建 PR/MR、修改 TAPD 单据或评论、修改 CrashSight 标签。报告必须有可核对的证据、明确的推断标注、阻塞项与完整飞书报告链接。',
].join('\n') }

const SKILL = [
  '分析「稳定性报告群」里指定发布人的「当前版本 Crash bug 分布情况」：核对 @指定收件人，读取全部 TAPD 链接，结合 CrashSight、附件、日志与本地代码，私发有证据的分析报告；群内保持静默。',
  '完整流程与硬性约束读 `skills/stability-crash-distribution/SKILL.md`；先读原始消息，不凭路由摘要替代。',
  '本任务不修改 TAPD、CrashSight 或代码。先读取 dsh-superagent-analysis-report。完整报告写入工单目录 `crash-distribution-report.md`，ready 时在 analysis 中填写 @结论、分析单数、主要发现和下一步。主机发布到「Crash 分布」，只私发指定收件人摘要和飞书文档链接。',
].join('\n')
const SCOPE = '稳定性报告群 Crash 分布：读取消息、TAPD、CrashSight、附件/日志与相关本地代码，写完整分析报告。只读取证；不改单据、代码或标签，不创建 PR/MR。'
const DELIVERY = '稳定性报告群 Crash 分布自动报告只私发指定收件人，来源群不发送任何确认、进度、结果或表情。结果只含摘要和飞书文档链接。只有主机的私发回执才算送达。'
// Installed prompt snapshots predate online archiving. Translate only the original integration's own wording.
export function crashGuidance(text: string): string {
  return text.replaceAll('结果包含 @结论、各相关单的核心结论及本地完整报告路径；报告不得声称已发送，只有主机的私发回执才算送达。',
    '结果只含摘要和飞书文档链接。只有主机的私发回执才算送达。')
    .replaceAll('主机归档后附上路径，只私发指定收件人。', '主机发布到「Crash 分布」，只私发指定收件人摘要和飞书文档链接。')
}

export function crashInstruction(instruction: string) {
  const legacy = CRASH_RULE.instruction.replace('完整飞书报告链接。', '完整报告路径。')
  return instruction === legacy ? CRASH_RULE.instruction : instruction
}

const section = (original: string, addition: string): string => original.includes(addition) ? original : `${original.trimEnd()}\n${addition}`

/** Adds the integration idempotently while preserving unrelated settings and prompts. */
export function withCrashDistribution(settings: Settings, prompts: PromptConfig): { settings: Settings; prompts: PromptConfig } {
  const at = settings.policy.rules.findIndex(rule => rule.id === CRASH_RULE_ID)
  const rules = at < 0 ? [...settings.policy.rules, CRASH_RULE] : settings.policy.rules.map((rule, index) => index === at ? CRASH_RULE : rule)
  const old = settings.sources.feishu?.config as Partial<FeishuConfig> | undefined
  if (!old) throw new Error('Configure the Feishu source before enabling private Crash reports')
  const config = FeishuConfigForWrite(old)
  return { settings: { ...settings, sources: { ...settings.sources, feishu: { enabled: true, config } },
      policy: { ...settings.policy, rules } },
    prompts: { ...prompts, scope: section(prompts.scope, SCOPE), delivery: section(crashGuidance(prompts.delivery), DELIVERY),
      skills: { ...prompts.skills, [CRASH_SKILL_NAME]: SKILL } } }
}
function FeishuConfigForWrite(old: Partial<FeishuConfig>): FeishuConfig {
  if (!old.cli) throw new Error('The Feishu bot CLI must already be configured')
  const privateReports = [...(old.privateReports ?? [])]
  const index = privateReports.findIndex(report => report.chatId === CHAT && report.userId === RECIPIENT)
  if (index < 0) privateReports.push({ chatId: CHAT, userId: RECIPIENT, name: '指定收件人', ruleIds: [CRASH_RULE_ID] })
  else {
    const previous = privateReports[index]!
    privateReports[index] = { ...previous, ruleIds: [...new Set([...previous.ruleIds, CRASH_RULE_ID])] }
  }
  return { ...old, cli: old.cli, linkTimeoutMs: old.linkTimeoutMs ?? 5000, readPageSize: old.readPageSize ?? 20,
    directMessages: old.directMessages ?? true, otherChats: old.otherChats ?? 'none',
    chats: [...(old.chats ?? []).filter(chat => chat.chatId !== CHAT), { chatId: CHAT, name: '稳定性报告群', listen: 'all' }],
    privateReports,
    privateReportIds: { ...(old.privateReportIds ?? {}), [RECIPIENT]: RECIPIENT_CHAT } }
}
