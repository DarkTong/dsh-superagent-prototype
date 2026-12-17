/** Subprocess wrapper for running gh, lark-cli, and git commands under the deployment's configured accounts. */
import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import type { Deployment } from '../deployment.ts'
import { launchable } from './platform.ts'

const exec = promisify(execFile)
const TIMEOUT_MS = 90_000
/**
 * Error thrown by Commands when a CLI invocation fails, capturing stderr diagnostics, API error codes, and exit status without echoing command arguments.
 * Source channels and pollers inspect its code to distinguish deleted conversations from retryable failures.
 */
export class CliError extends Error {
  constructor(message: string, readonly code?: number, readonly exitCode?: number) { super(message) }
}
/** Extracts a sanitized error from a failed subprocess without echoing argv, which may contain message text. */
export function commandError(error: unknown, program = 'command'): Error {
  if (error instanceof Error && error.name === 'AbortError') return error
  const exitCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'number' ? error.code : undefined
  if (error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string') {
    const stderr = error.stderr.trim()
    let parsed: { error?: { code?: number; message?: string } } | undefined
    try { parsed = JSON.parse(stderr.slice(stderr.indexOf('{'))) as typeof parsed }
    catch { /* Non-JSON CLI diagnostics are retained below. */ }
    const code = parsed?.error?.code
    if (parsed?.error?.message) return new CliError(`${parsed.error.message}${code ? ` (${code})` : ''}`, code, exitCode)
    // `gh` exits non-zero on HTTP errors (such as `gh: Not Found (HTTP 404)`) and on `gh: HTTP 304`, which ETag polling relies on.
    if (stderr) return new CliError(stderr.slice(0, 2000), Number(/\bHTTP (\d{3})\b/.exec(stderr)?.[1]) || undefined, exitCode)
  }
  return new CliError(`${basename(program)} ${ended(error)}`, undefined, exitCode)
}
function ended(error: unknown): string {
  const { killed, signal, code } = (error ?? {}) as { killed?: boolean; signal?: string | null; code?: unknown }
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'printed more output than it may'
  // `execFile` timeout terminates the process with SIGTERM and sets `killed: true`.
  if (killed && signal === 'SIGTERM') return `timed out after ${TIMEOUT_MS / 1000} s`
  if (signal) return `was stopped by ${signal}`
  if (typeof code === 'number') return `exited with code ${code}`
  return typeof code === 'string' ? `could not run: ${code}` : 'failed'
}
export interface Tally { skipped: number }
/** Parses array elements against a schema, skipping invalid items and incrementing `tally.skipped`. */
export function validItems<T>(item: z.ZodType<T>, list: readonly unknown[], tally?: Tally): T[] {
  const items = list.flatMap(value => { const parsed = item.safeParse(value); return parsed.success ? [parsed.data] : [] })
  if (tally) tally.skipped += list.length - items.length
  return items
}
/** Rewrites Feishu error 232011 (bot not in chat) with remediation instructions. */
function membership(error: unknown): unknown {
  if (!(error instanceof CliError) || error.code !== 232011) return error
  const hint = 'The Feishu bot is not a member of the chat. Add the bot in the chat settings, then retry.'
  return new CliError(hint, error.code, error.exitCode)
}
/**
 * Executes gh, lark-cli, and git subprocesses with deployment account credentials, timeouts, and abort signals.
 * Restricts GitHub API calls to the configured repository and translates CLI failures into CliError instances for Sources, MasterAssessor, Outbox, and Settings.
 */
export class Commands {
  /**
   * @param resolved - returns the resolved deployment setup, or throws while setup is still pending.
   * @param environment - variables overriding `process.env` for every command (such as isolated git settings).
   */
  constructor(private readonly resolved: () => Deployment, private readonly environment: Record<string, string | undefined>, private readonly signal: AbortSignal) {}
  get deployment(): Deployment { return this.resolved() }
  get repository(): string { return this.deployment.repository }
  /** Check a candidate bot's roster before switching the running deployment. */
  withFeishu(feishu: NonNullable<Deployment['feishu']>): Commands {
    return new Commands(() => ({ ...this.deployment, feishu }), this.environment, this.signal)
  }
  withSignal(signal?: AbortSignal): Commands { return signal ? new Commands(this.resolved, this.environment, AbortSignal.any([this.signal, signal])) : this }
  async run(program: string, args: string[], cwd?: string, stdin?: string): Promise<string> {
    try {
      // A `.cmd` wrapper is followed to the command it forwards to, so a JSON argument keeps its quotes. `windowsHide`
      // keeps any shell's console off screen (execFile defaults it to true, stated here so it survives a default change).
      const target = launchable(program, args)
      const child = exec(target.program, target.args, { cwd, signal: this.signal, timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
        env: { ...process.env, ...target.env, ...this.environment, GH_PROMPT_DISABLED: '1', LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' } })
      // Stream report bodies without exposing them in process arguments or hitting Windows command-line limits.
      if (stdin === undefined) return (await child).stdout
      const input = child.child.stdin
      if (!input) {
        await child
        throw new Error('Cannot open command input')
      }
      const [result] = await Promise.all([child, pipeline([stdin], input)])
      return result.stdout
    } catch (error) { throw commandError(error, program) }
  }
  /** Runs the agent's GitHub CLI and parses its JSON output; callers should prefer `api`, which is restricted to the configured repository and validates output. */
  async gh<T>(args: string[]): Promise<T> { return JSON.parse(await this.run(this.deployment.github.cli, args)) as T }
  /**
   * Calls the GitHub API on a path within the configured repository, validating JSON output when a schema is provided
   * or returning raw CLI output (such as raw files or `--include` headers) when omitted.
   * @throws CliError with GitHub's HTTP status as `code` on failure.
   */
  async api<T>(schema: z.ZodType<T>, path: string, ...flags: string[]): Promise<T>
  async api(path: string, ...flags: string[]): Promise<string>
  async api<T>(schema: z.ZodType<T> | string, ...rest: string[]): Promise<T | string> {
    if (typeof schema === 'string') return this.run(this.deployment.github.cli, ['api', this.path(schema), ...rest])
    const [path = '', ...flags] = rest
    return schema.parse(await this.gh(['api', this.path(path), ...flags]))
  }
  /** Fetches all pages of a GitHub API list within the configured repository, skipping items that fail schema validation. */
  async pages<T>(item: z.ZodType<T>, path: string, tally?: Tally): Promise<T[]> {
    const pages = z.array(z.array(z.unknown())).parse(await this.gh(['api', this.path(path), '--paginate', '--slurp']))
    return validItems(item, pages.flat(), tally)
  }
  private path(path: string): string {
    const outside = /^\/|^[a-z]+:|(^|\/)\.\.?(\/|\?|$)/i.test(path)
    if (outside) throw new Error('GitHub calls are restricted to the configured repository')
    return path ? `repos/${this.repository}/${path}` : `repos/${this.repository}`
  }
  /**
   * Runs the Feishu bot's `lark-cli` and returns the JSON `data` payload.
   * @throws CliError with Feishu's error code on failure (rewriting 232011 when the bot is not in the chat).
   */
  async lark<T>(args: string[], cwd?: string, stdin?: string): Promise<T> {
    const bot = this.deployment.feishu
    if (!bot) throw new Error('The Feishu Source has no working bot CLI')
    const argv = [...args, '--as', 'bot', '--format', 'json']
    const output = await (stdin === undefined ? this.run(bot.cli, argv, cwd) : this.run(bot.cli, argv, cwd, stdin))
      .catch((error: unknown) => { throw membership(error) })
    const result = JSON.parse(output) as { ok: boolean; data: T; error?: { code?: number; message?: string } }
    const code = result.error?.code
    if (!result.ok) throw membership(new CliError(`${result.error?.message ?? 'Feishu command failed'}${code ? ` (${code})` : ''}`, code))
    return result.data
  }
  /** Runs `git` on PATH using the agent's isolated git environment and credential helper. */
  async git(args: string[], cwd: string): Promise<string> { return this.run('git', args, cwd) }
  /**
   * Calls one 工蜂 MCP tool through the agent's 工蜂 CLI and parses the JSON it prints.
   * 工蜂 exposes no REST token the agent may use (the personal token page forbids AI use), so every read and write goes
   * through the MCP gateway; the CLI carries the OAuth token and the tool contract stays `gongfeng-mcp call <tool> <json>`.
   * @throws CliError when the tool fails or the gateway refuses the call.
   */
  /** Calls one 工蜂 MCP tool and parses its JSON answer against `schema`. */
  async gongfeng<T>(schema: z.ZodType<T>, tool: string, args: Record<string, unknown> = {}): Promise<T> {
    return schema.parse(JSON.parse(await this.gongfengText(tool, args)))
  }
  /** Calls one 工蜂 MCP tool and returns the exact text the CLI printed. */
  async gongfengText(tool: string, args: Record<string, unknown> = {}): Promise<string> {
    return this.run(this.gongfengCli(), ['call', this.gongfengTool(tool), JSON.stringify(args)])
  }
  private gongfengCli(): string {
    const gongfeng = this.deployment.gongfeng
    if (!gongfeng) throw new Error('The 工蜂 Source has no working CLI')
    return gongfeng.cli
  }
  /**
   * Reads every page of a 工蜂 MCP list tool by asking for the next page until one comes back short.
   * 工蜂 caps a page at 100, and its tools answer an empty list or an object with a `message` when there is nothing to read.
   */
  async gongfengPages<T>(item: z.ZodType<T>, tool: string, args: Record<string, unknown> = {}, tally?: Tally, maxPages = 20, perPage = 100): Promise<T[]> {
    const items: T[] = []
    for (let page = 1; page <= maxPages; page++) {
      const listed = await this.gongfeng(z.union([z.array(z.unknown()), z.looseObject({ message: z.string() }).transform(() => [] as unknown[])]),
        tool, { ...args, page, per_page: perPage })
      items.push(...validItems(item, listed as unknown[], tally))
      if ((listed as unknown[]).length < perPage) break
    }
    return items
  }
  private gongfengTool(tool: string): string {
    // A tool name is a bare identifier; anything else would be passed to the CLI as another argv word.
    if (!/^[a-z][a-z0-9_]*$/.test(tool)) throw new Error(`工蜂 calls name an MCP tool, not ${JSON.stringify(tool)}`)
    return tool
  }
}
