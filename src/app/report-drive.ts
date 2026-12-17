/** Resolve bot-owned categories directly under the bot's Drive root. Never publish at the root. */
import { key, type Ticket } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import type { Settings } from '../policy.ts'
import { AUTORUN_RULE_ID } from './autorun-avgfps-config.ts'
import { CRASH_RULE_ID } from './crash-distribution-config.ts'

export type ReportClient = Pick<Commands, 'lark' | 'deployment'>
const LEAK_RULE_ID = 'memory-leak-analysis'
export function reportKind(ticket: Ticket) {
  const rules = ticket.mandate.basis.rules ?? []
  const crash = rules.includes(CRASH_RULE_ID), autorun = rules.includes(AUTORUN_RULE_ID)
  const fps = autorun || rules.includes('avgfps-regression')
  const memory = rules.includes(LEAK_RULE_ID)
  if ([crash, fps, memory].filter(Boolean).length > 1) throw new Error('Conflicting report categories. Check the matched rules.')
  const category = crash ? 'Crash 分布' : fps ? '帧率回退分析' : memory ? '内存泄漏分析' : '其他分析'
  return { category, crash, autorun, required: crash || fps || memory }
}

export function reportAccount(settings: Settings): string {
  if (settings.paused) throw new Error('Report publication paused')
  const source = settings.sources.feishu
  const cli = source?.config.cli
  if (!source?.enabled || typeof cli !== 'string' || !cli.trim()) throw new Error('Configure the Feishu bot before publishing reports.')
  return cli
}

type Entry = { type: string; name: string; token: string; parent_token: string; url: string; owner_id?: string }
type Page = { files: Entry[]; has_more: boolean; next_page_token?: string }

/** A repeated cursor or a partial listing must never be mistaken for a missing document. */
async function findItem(cli: ReportClient, parent: string, match: (entry: Entry) => boolean): Promise<Entry | undefined> {
  if (!/^[a-zA-Z0-9_-]+$/.test(parent)) throw new Error('Invalid report folder')
  const seen = new Set<string>()
  let cursor: string | undefined, found: Entry | undefined
  do {
    const params = { folder_token: parent, page_size: 200, page_token: cursor }
    const page: Page = await cli.lark(['drive', 'files', 'list', '--params', JSON.stringify(params)])
    if (!Array.isArray(page?.files) || typeof page.has_more !== 'boolean') throw new Error('Incomplete Feishu folder listing')
    for (const entry of page.files) {
      if (!match(entry)) continue
      if (found || entry.parent_token !== parent || !entry.token) throw new Error('Ambiguous or misplaced Feishu report or category')
      found = entry
    }
    if (!page.has_more) break
    cursor = page.next_page_token
    if (!cursor || seen.has(cursor)) throw new Error('Incomplete Feishu folder pagination')
    seen.add(cursor)
  } while (cursor)
  return found
}

export async function reportFolder(cli: ReportClient, ticket: Ticket) {
  const { category } = reportKind(ticket)
  const bot = cli.deployment.feishu?.botId
  if (!bot) throw new Error('Missing Feishu bot identity')
  // Resolve the real token so the parent check works even on a paginated root listing.
  const meta = await cli.lark<{ token?: string }>(['api', 'GET', '/open-apis/drive/explorer/v2/root_folder/meta'])
  const root = meta?.token
  if (typeof root !== 'string' || !/^[\w-]+$/.test(root)) throw new Error('Cannot resolve the Feishu bot Drive root')
  const folder = await findItem(cli, root, entry => entry.name === category)
  if (folder?.type !== 'folder' || folder.owner_id !== bot || typeof folder.token !== 'string'
    || !/^[\w-]+$/.test(folder.token) || folder.token === root) {
    throw new Error('Missing Feishu category folder owned by the bot at its Drive root: ' + category)
  }
  return { category, parent_token: folder.token }
}

export function reportLink(raw: string): URL {
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.username || url.password || url.port
    || !/(^|\.)(feishu\.cn|larksuite\.com)$/i.test(url.hostname) || !/^\/docx\/[\w-]+\/?$/.test(url.pathname)) {
    throw new Error('Use a Feishu docx report_url in the assigned report folder')
  }
  return url
}

function verifiedLink(item: Entry) {
  if (item.type !== 'docx' || !item.url) throw new Error('Expected a Feishu report document')
  const url = reportLink(item.url)
  if (url.pathname.split('/')[2] !== item.token) throw new Error('Feishu document ID mismatch')
  return url.origin + url.pathname
}

export async function readReport(cli: ReportClient, link: string) {
  const result = await cli.lark<{ document?: { document_id?: string; content?: string } }>(
    ['docs', '+fetch', '--doc', link, '--doc-format', 'markdown'])
  const doc = result?.document, content = doc?.content
  if (doc?.document_id !== new URL(link).pathname.split('/')[2] || typeof content !== 'string'
    || !content.replace(/^<title>.*?<\/title>/, '').trim()) throw new Error('Cannot read the Feishu report. Check its content and bot access.')
  return content
}

/** Use the URL returned by Drive, never a worker-supplied query, fragment or alternate domain. */
export async function existingReport(cli: ReportClient, parent: string, url: URL) {
  const item = await findItem(cli, parent, entry => entry.token === url.pathname.split('/')[2])
  if (!item) throw new Error('Report outside its assigned folder. Read report-folder and use its parent_token.')
  const link = verifiedLink(item)
  return { link, content: await readReport(cli, link) }
}

const pending = new Map<string, Promise<string>>()

/** Reconcile by ticket and draft revision before a create, including after a lost CLI response or restart. */
export async function publishDraft(cli: ReportClient, parent: string, ticket: Ticket, markdown: string, checkCurrent: () => void) {
  const heading = /^#\s+([^\r\n]+)\r?\n/.exec(markdown.trim())
  const body = markdown.trim().slice(heading?.[0].length ?? 0).trim()
  const digest = key(ticket.id, markdown).slice(0, 12)
  const title = (heading?.[1] ?? ticket.title).replace(/\s+/g, ' ').trim().slice(0, 100) + ' · ' + digest
  if (!body || /^#[ \t]+[^\n]+$/.test(body)) throw new Error('Missing Feishu report body')
  if (/(?:!\[|<\s*(?:img|source|whiteboard|cite|sheet)\b|file:\/\/|[a-z]:[\\/](?!\/)|\\\\[^\\\s]+\\|\/(?:home|Users)\/|(?:LoginName|access_token|app_secret|authorization)\s*[:=])/i.test(markdown)) {
    throw new Error('Remove local paths, embedded media and credentials from the reader-facing report before publishing.')
  }
  const id = key(parent, title)
  const publish = async () => {
    const byName = (entry: Entry) => entry.name === title
    let item = await findItem(cli, parent, byName)
    if (!item) {
      checkCurrent()
      const result = await cli.lark<{ document: { document_id: string } }>(
        ['docs', '+create', '--parent-token', parent, '--title', title, '--doc-format', 'markdown', '--content', '-'], undefined, body)
      item = await findItem(cli, parent, byName)
      if (!item || !result?.document?.document_id || result.document.document_id !== item.token) {
        throw new Error('Cannot verify the new report in its category. Retry with the same draft.')
      }
    }
    const link = verifiedLink(item)
    const content = await readReport(cli, link)
    const plain = (s: string) => s.replace(/<[^>]+>|\[[^\]]*\]\([^)]+\)/g, part => part.startsWith('[') ? part.slice(1, part.indexOf(']')) : '')
      .replace(/[^\p{L}\p{N}]/gu, '')
    const text = plain(content.replace(/^<title>.*?<\/title>/, '')), expected = plain(body)
    if (!expected || text.length < expected.length * 0.9 || !text.includes(expected.slice(0, 24)) || !text.includes(expected.slice(-24))) {
      throw new Error('Feishu report readback differs from the submitted draft. Verify the document before retrying.')
    }
    return link
  }
  const existing = pending.get(id)
  if (existing) return existing
  const run = publish().finally(() => { pending.delete(id) })
  pending.set(id, run)
  return run
}
