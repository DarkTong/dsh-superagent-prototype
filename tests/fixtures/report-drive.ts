/** A closed, in-memory Drive. No CLI calls leave this fixture. */
import { vi } from 'vitest'
import type { ReportClient } from '../../src/app/report-drive.ts'
import type { Host } from './host.ts'
import { Commands } from '../../src/infra/commands.ts'

export function fakeDrive(host?: Host) {
  const folders = ['Crash 分布', '帧率回退分析', '内存泄漏分析', '其他分析'].map((name, n) =>
    ({ type: 'folder', name, token: 'folder' + n, parent_token: 'root', owner_id: 'ou_bot' }))
  const docs: { name: string; token: string; type: string; url: string; parent_token: string; content: string }[] = []
  const add = (parent_token: string, token: string, name: string, content: string) => {
    const item = { type: 'docx', token, parent_token, name, content, url: 'https://example.feishu.cn/docx/' + token }
    docs.push(item)
    return item
  }
  const state = { loseResponse: false, unreadable: false, creates: 0 }
  const lark = vi.fn(async (args: string[], _cwd?: string, stdin?: string) => {
    const flag = (name: string) => args[args.indexOf(name) + 1]!
    if (args.join(' ') === 'api GET /open-apis/drive/explorer/v2/root_folder/meta') return { token: 'root' }
    if (args[0] === 'drive' && args[1] === 'files' && args[2] === 'list') {
      const folder = JSON.parse(flag('--params')).folder_token
      if (!folder) throw new Error('Unexpected root fallback')
      return { files: folder === 'root' ? folders : docs.filter(d => d.parent_token === folder), has_more: false }
    }
    if (args[0] === 'docs' && args[1] === '+fetch') {
      const doc = docs.find(d => d.url === flag('--doc'))
      if (state.unreadable || !doc) throw new Error('readback denied')
      return { document: { document_id: doc.token, content: doc.content } }
    }
    if (args[0] === 'docs' && args[1] === '+create' && stdin && flag('--content') === '-') {
      const parent = flag('--parent-token')
      if (!folders.some(f => f.token === parent)) throw new Error('Missing category')
      const title = flag('--title')
      const item = add(parent, 'doc' + (++state.creates), title, '<title>' + title + '</title>\n\n' + stdin)
      if (state.loseResponse) throw new Error('timeout after create')
      return { document: { document_id: item.token, url: item.url } }
    }
    throw new Error('Unexpected command: ' + args.slice(0, 2).join(' '))
  })
  const cli = { lark, deployment: { feishu: { botId: 'ou_bot' } } } as unknown as ReportClient
  if (host) {
    vi.mocked(Commands.prototype.lark).mockImplementation(cli.lark)
  }
  return { folders, docs, add, state, cli, lark }
}
