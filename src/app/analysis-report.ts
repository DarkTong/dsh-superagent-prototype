/** Turns a worker's analysis into a short, checked delivery and archives verified Feishu reports. */
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { key, type Ticket } from '../core/index.ts'
import { checkedImText, IM_WORDS, wordCount } from '../infra/text.ts'
import { ensurePrivateDirectory } from '../infra/platform.ts'
import { existingReport, publishDraft, reportFolder, reportKind, reportLink, type ReportClient } from './report-drive.ts'

const line = z.string().trim().min(1).max(500)
export const AnalysisSchema = z.object({
  conclusion: line, impact: line, evidence: line, next_action: line,
  report_url: z.url({ protocol: /^https$/ }).max(2048).optional(),
  trace_basis: z.enum(['target_pair', 'other_batch', 'one_side', 'indirect']).optional(),
}).strict()

/** Let the worker rewrite its own claims. The host keeps the citation intact and checks before any archive or relay. */
function checkedAnswer(text: string, citation?: string): string {
  const reserved = citation ? wordCount(citation) : 0
  const budget = IM_WORDS - reserved
  return checkedImText(citation ? `${text}\n${citation}` : text, budget <= 0
    ? 'The required link leaves no space for an answer. Report blocked with this reason. Do not shorten the link.'
    : `Report not accepted. The link uses ${reserved} words. The four analysis fields together have ${budget} words left. `
      + `Retry orchestrator_report now with state=ready. Rewrite only conclusion, impact, evidence and next_action in at most ${Math.min(60, budget)} words total. `
      + 'Preserve key numbers, uncertainty and the priority action. Keep the same report file, URL and trace_basis. Do not split the message.')
}

/** Both local reports and the CLI's Markdown export separate paragraphs with blank lines. */
function inspectProse(content: string, maxLocations: number) {
  const lines: number[] = []
  let fence = '', length = 0, start = 0, chinese = false
  let emphasized = false, longest = 0
  for (const [index, line] of content.split(/\r?\n/).entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (marker && !fence) fence = marker
    else if (fence && marker?.startsWith(fence) && line.trim() === marker) fence = ''
    if (!fence && /^#{1,6}\s+(?:附录|附表|附[：:]|Appendix\b)/i.test(line)) break
    if (marker || fence || /^(?: {4}|\t)|^\s*<title>/.test(line)) {
      start = 0
      continue
    }
    // The author chooses where and how to draw attention, including in a list or a table.
    emphasized ||= /\*\*[^*\s][^*]*\*\*|<b>|<callout\b|^\s*>\s*\S|^(?:关键结论|结论|重点|建议|下一步)[：:]/.test(line)
    if (/^\s*$|^\s*(?:[#|>]|[-*+]\s|\d+[.)]\s)/.test(line)) {
      start = 0
      continue
    }
    if (!start) { start = index + 1; length = 0; chinese = false }
    const text = line.replace(/\[([^\[\]]+)\]\(https?:\/\/[^\s)]*\)/g, '$1').replace(/https?:\/\/[^\s)>]+/g, '').trim()
    length += text.replaceAll('**', '').length
    chinese ||= /\p{Script=Han}/u.test(text)
    if (chinese) longest = Math.max(longest, length)
    if (length > 150 && chinese && lines.length < maxLocations && lines.at(-1) !== start) lines.push(start)
  }
  return { lines, emphasized, longest }
}

/** Check the full report, including when the original link pointed to a selection. */
function reviewAutorun(content: string): void {
  const { lines, emphasized, longest } = inspectProse(content, 20)
  const issues: string[] = []
  if (!emphasized) issues.push('Highlight the key findings so readers can spot them quickly.')
  // A single moderately long paragraph can still explain a coherent point.
  if (lines.length > 1 || longest > 300) issues.push(`Break up dense prose near Markdown lines ${lines.join(', ')} by topic.`)
  if (issues.length) throw new Error(`Feishu report not delivered. Edit the same document. ${issues.join(' ')} `
    + 'Choose a readable layout. Preserve evidence, caveats and links. '
    + 'Read back and retry orchestrator_report ready with the same URL.')
}

/** One editorial pass per assignment in this worker session. A second submission accepts the author's judgment. */
export function crashParagraphReview() {
  let reviewed: string | undefined
  return (ticket: Ticket, content: string) => {
    const assignment = ticket.assignments.at(-1)?.id
    if (!assignment || reviewed === assignment) return
    const { lines } = inspectProse(content, 5)
    if (!lines.length) return
    reviewed = assignment
    throw new Error(`Report not yet archived. Review long paragraphs starting at lines ${lines.join(', ')} of crash-distribution-report.md. `
      + 'Split them by topic with blank lines, aiming for 150 characters each. Preserve evidence, caveats and links. '
      + 'Then retry orchestrator_report ready in this turn. If the paragraphs must stay together, resubmit unchanged after review.')
  }
}

/** Keep one private copy of each revision, outside the disposable ticket directory. */
async function archive(ticket: Ticket, stateDir: string, content: string, crash: boolean) {
  const reports = join(stateDir, 'reports')
  const root = join(reports, key(ticket.id))
  const prefix = crash ? 'crash-distribution' : 'analysis'
  const target = join(root, prefix + '-' + key(content).slice(0, 12) + '.md')
  await mkdir(reports, { recursive: true, mode: 0o700 })
  if (!(await lstat(reports)).isDirectory()) throw new Error('Expected a local reports directory')
  await ensurePrivateDirectory(root)
  await writeFile(target, content, { flag: 'wx', mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error
  })
  if (!(await lstat(target)).isFile() || await readFile(target, 'utf8') !== content) throw new Error('Archived report verification failed')
}

type Review = {
  crash: ReturnType<typeof crashParagraphReview>
  feishu: () => ReportClient
  account: () => string
  checkCurrent: () => void
}

async function readDraft(ticket: Ticket, crash: boolean) {
  const directory = ticket.execution?.directory
  if (!directory) throw new Error('Missing report ticket directory')
  const name = crash ? 'crash-distribution-report.md' : 'analysis-report.md'
  const file = join(directory, name)
  const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    throw new Error('Missing ' + name + (crash ? '' : ' or a verified report_url in the assigned folder'))
  })
  if (!stat.isFile() || !stat.size || stat.size > 4 * 1024 * 1024) throw new Error('Expected a non-empty report up to 4 MiB')
  const content = await readFile(file, 'utf8')
  if (!content.trim()) throw new Error(crash ? 'Empty Crash report' : 'Empty analysis report')
  return content
}

/** Only the four reader-facing lines and a verified, canonical Drive link go to IM. */
export async function analysisDelivery(ticket: Ticket, stateDir: string, analysis: z.infer<typeof AnalysisSchema> | undefined,
  review: Review): Promise<string | undefined> {
  const kind = reportKind(ticket)
  if (!analysis) {
    if (kind.required) throw new Error('This report needs analysis. Load dsh-superagent-analysis-report before reporting ready.')
    return undefined
  }
  const fields = [analysis.conclusion, analysis.impact, analysis.evidence, analysis.next_action]
  if (fields.some(field => /[\r\n\u2028\u2029]|(?:https?|file):|www\.|[a-z]:[\\/]|\\\\|(?:^|[\s(（~])\/[\w.-]+\/|\.md\b/i.test(field))) {
    throw new Error('Use four short lines without URLs, local paths or Markdown files. The host attaches the Feishu link.')
  }
  const text = fields.join('\n')
  if (ticket.mandate.actor.source !== 'feishu' && !kind.required) return checkedAnswer(text, analysis.report_url)
  if (kind.autorun && (analysis.trace_basis !== 'target_pair' || !analysis.report_url)) {
    throw new Error('Autorun needs both target traces and the verified report_url. Keep waiting or report a concrete blocker.')
  }
  if (kind.crash && analysis.report_url) throw new Error('Submit crash-distribution-report.md without report_url. The host publishes it privately.')
  const url = analysis.report_url ? reportLink(analysis.report_url) : undefined
  checkedAnswer(text, url ? url.origin + url.pathname : 'https://tenant.feishu.cn/docx/document')
  const draft = url ? undefined : await readDraft(ticket, kind.crash)
  if (draft && kind.crash) review.crash(ticket, draft)
  const cli = review.feishu()
  const account = review.account()
  const bot = cli.deployment.feishu?.botId
  const check = () => {
    review.checkCurrent()
    if (review.account() !== account || cli.deployment.feishu?.botId !== bot) throw new Error('Report account changed. Retry the report.')
  }
  check()
  const { parent_token } = await reportFolder(cli, ticket)
  check()
  let link: string
  if (url) {
    const existing = await existingReport(cli, parent_token, url)
    if (kind.autorun) reviewAutorun(existing.content)
    await archive(ticket, stateDir, existing.content, false)
    link = existing.link
  } else {
    await archive(ticket, stateDir, draft!, kind.crash)
    link = await publishDraft(cli, parent_token, ticket, draft!, check)
  }
  check()
  return checkedAnswer(text, link)
}
