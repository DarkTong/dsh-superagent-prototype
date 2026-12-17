/** Idempotent configuration for autorun average-FPS regression analysis. */
import type { PromptConfig } from './prompts.ts'
import type { Rule, Settings } from '../policy.ts'

export const AUTORUN_CHAT_ID = 'oc_demoAutorunChatId'
export const AUTORUN_RULE_ID = 'autorun-avgfps-regression'
/** autorun推送 在本群的 open_id；同一 app 在不同群的 open_id 不同，不能用别群的。 */
export const AUTORUN_BOT_ID = 'ou_demoAutorunBotId'
export const AUTORUN_REPORT_SKILL = [
  '先加载 dsh-superagent-analysis-report，按「飞书帧率报告」的要求写清重点，让人容易扫读。标题和结构自定。',
  '创建、读取或编辑本流程的飞书分析报告时，使用本技能加载飞书文档操作说明。',
  '先完整读取 `~/.agents/skills/lark-doc\\SKILL.md` 及其要求的 `../lark-shared/SKILL.md`，按其中命令和权限约定操作。',
  '使用执行器环境提供的 lark-cli 机器人身份。先读取 report-folder，创建时传 --parent-token 指定该分类。创建后回读原文，核对可读性、重点标注、证据和链接。发现问题在原文修订，保留返回的真实 URL。',
].join('\n')
export function autorunRule(drop: number): Rule {
  return { id: AUTORUN_RULE_ID, name: 'autorun 平均帧率下降分析', enabled: true, instruction: [
  `仅处理群 ${AUTORUN_CHAT_ID} 中已授权机器人 ${AUTORUN_BOT_ID}（卡面标识 autorun推送）推送的性能测试报告卡片。卡面须有「平均帧率」及当前值、基线值或下降量；仅当较基线下降 >= ${Number.isInteger(drop) ? drop.toFixed(1) : drop} FPS 时接单，上升、1%Low帧和其他指标不触发。字段不足、其他群或其他卡片不接。`,
  '这是只读分析工单，不启动或重跑性能测试，不修改代码，不创建 PR/MR。worker 读取完整卡片，提取分支、当前/基线 CL、PerfDog/Trace 链接、报告编号、机型与场景；卡片箭头只作解析线索，必须核对数值和方向。',
  '通过 perf-mcp定位对应 run 与 trace；不得用 UNC/SSHFS 打开生产 SQLite。若当前或基线分析未就绪，启动后台只读轮询任务等待，完成通知后继续；就绪须为目标 trace 均已完成、analysis_hash 可用且报告在性能平台可访问，不能仅凭任务状态 done。先读 性能平台仓库的 AGENTS.md 的取数纪律，再按本规则执行。',
  '先按同机型/场景/画质/内存与启动配置筛选可比 run，用 compare_runs_by_group 的方差判据复核真回归，并用 get_metric_timeseries 缩小 CL 窗口。用 diff_analysis_timers 多对多对比 GT/RT/RHI，必要时结合 GPU、V2 卡顿帧与真实调用栈；只有 V2 结论可作帧根因依据，旧版或 TraceMcpS1CLI 结论须标低置信度。',
  '沿对应 Trace 链接和 性能平台报告取客户端日志，核对启动参数、画质、场景、加载/编译/着色器及异常；只读调查 CL 改动与代码，把 event/栈、日志时间和代码改动交叉验证。相关不等于因果，证据不足时写未能定位，不编造 CL、提交人或根因。',
  '用 lark-doc 创建完整中文分析报告，包含数据口径、帧率及混杂因子、线程/event 增量、日志证据、代码/CL 证据、根因与置信度、局限和建议，附可访问的报告/Trace/日志链接。再以 orchestrator_report(state=ready) 交出报告 URL 与简短结论，由 orchestrator 在原卡片话题回帖；worker 不直接发飞书消息。',
  '去重键为报告编号 + 当前 CL；同一键已有工单时并入，不重开。仍在等待或数据失败的工单不重复接单。',
].join('\n') }
}
export const AUTORUN_RULE = autorunRule(5)

/** An edited instruction outside the supported template needs semantic assessment. */
export function autorunThreshold(rule: Rule): number | undefined {
  const drop = Number(rule.instruction.match(/仅当较基线下降 >= (\d+(?:\.\d+)?) FPS/)?.[1])
  return rule.id === AUTORUN_RULE_ID && drop > 0 && Number.isFinite(drop)
    && autorunRule(drop).instruction === rule.instruction ? drop : undefined
}

export const AUTORUN_SCOPE = [
  'autorun 平均帧率下降分析是只读取证工单：性能平台数据未就绪时用后台任务等待，不就绪不出根因报告；不要求代码修改或 PR。',
  '等待期间不得用 reanalyze、重跑测试或改代码代替等待；明确 failed/partial_failed 或权限/服务不可用时，报告具体阻塞证据。',
].join('\n')

export const AUTORUN_DELIVERY = [
  'autorun 平均帧率下降分析交付完整飞书文档和原卡片话题简短回帖；报告 URL 必须实际可访问，回帖由 orchestrator 投递。',
  '报告分别陈述「卡片达到规则中设定的 FPS 触发阈值」与「多样本方差下是否确认回归」，未确认根因时给出已排除项、证据缺口与下一步。',
  '回帖首句同时说明回归判断与证据强度，标明目标批次事件级前后 diff、单侧 trace 或间接旁证。邻近批次不能代替本次跑测。首屏写出优先行动。',
  '未做事件级前后 diff 时，回帖不得把线程/event 增量写成结论，只能写已排除项与缺口；报告里的同样表述须标为形态观察而非归因。',
].join('\n')

const SCOPE_LINES = AUTORUN_SCOPE.split('\n'), DELIVERY_LINES = [...AUTORUN_DELIVERY.split('\n'),
  '报告分别陈述「卡片达到 5 FPS 触发阈值」与「多样本方差下是否确认回归」，未确认根因时给出已排除项、证据缺口与下一步。',
  '回帖第一句必须写明证据强度：本次是否做了事件级前后 diff（两侧 trace 均已分析）、只有单侧 trace 构成、还是仅有卡片与日志旁证。']
/** Replace this integration's lines in a shared prompt section instead of stacking a second copy when its text changes. */
function section(original: string, addition: string, owned: readonly string[]): string {
  const kept = original.split('\n').filter(line => !owned.includes(line.trim())).join('\n').trimEnd()
  return `${kept}\n${addition}`
}

/** Add only this integration, preserving other rules, sources, prompts and skills. */
export function withAutorunAvgfps(settings: Settings, prompts: PromptConfig): { settings: Settings; prompts: PromptConfig } {
  const at = settings.policy.rules.findIndex(rule => rule.id === AUTORUN_RULE_ID)
  const rules = at < 0 ? [...settings.policy.rules, AUTORUN_RULE]
    : settings.policy.rules.map((rule, index) => index === at && !autorunThreshold(rule) ? AUTORUN_RULE : rule)
  const feishu = settings.sources.feishu
  if (!feishu) throw new Error('Missing Feishu source configuration')
  const chats = feishu.config.chats as { chatId: string; name?: string; listen: string }[]
  const existing = chats.find(chat => chat.chatId === AUTORUN_CHAT_ID)
  if (existing && existing.listen !== 'all') throw new Error('The autorun chat must receive all messages; refusing to change an explicit mentions-only setting automatically')
  const nextChats = existing ? chats : [...chats, { chatId: AUTORUN_CHAT_ID, name: '性能测试群', listen: 'all' }]
  const feishuPolicy = settings.policy.sources.feishu
  if (!feishuPolicy) throw new Error('Missing Feishu policy configuration')
  const bots = (feishuPolicy.bots as { id: string; name?: string }[] | undefined) ?? []
  const nextBots = bots.some(bot => bot.id === AUTORUN_BOT_ID) ? bots
    : [...bots, { id: AUTORUN_BOT_ID, name: 'autorun推送' }]
  return {
    settings: { ...settings, policy: { ...settings.policy, rules,
      sources: { ...settings.policy.sources, feishu: { ...feishuPolicy, bots: nextBots } } },
      sources: { ...settings.sources, feishu: { ...feishu, config: { ...feishu.config, chats: nextChats } } } },
    prompts: { ...prompts, scope: section(prompts.scope, AUTORUN_SCOPE, SCOPE_LINES), delivery: section(prompts.delivery, AUTORUN_DELIVERY, DELIVERY_LINES),
      skills: { ...prompts.skills, 'autorun-feishu-report': AUTORUN_REPORT_SKILL } },
  }
}
