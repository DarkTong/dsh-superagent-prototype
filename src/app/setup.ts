/** Probes repository and account CLIs, configures the worker execution environment and command shims, and tracks setup readiness. */
import type { Context } from '@deepseek-ai/cordis'
import { UserError } from '../core/index.ts'
import { SETUP_FIELDS, resolveDeployment, resolveFeishuBot, resolveGongfeng, workerProbe, type Deployment, type FeishuBot,
  type GongfengAccount, type Machine } from '../deployment.ts'
import { agentVariables, applyEnvironment, verifyEnvironment, withoutDirectory, workerBin, writeEnvironment } from '../infra/environment.ts'
import type { Settings, SettingsBlock } from '../policy.ts'
import { SetupError, type SetupPlace, type SetupProblem } from '../setup.ts'

export interface SetupHost {
  readonly context: Context
  readonly machine: Machine
  readonly lifetime: AbortSignal
  restart(): void
}

/** A Source kind whose account setup probes on its own, so a failure pauses only that Source. */
type OptionalPlace = Exclude<SetupPlace, 'deployment' | 'github'>
/** Each kind's account probe, by the kind id; GitHub is not optional and is resolved first. */
const OPTIONAL = { feishu: resolveFeishuBot, gongfeng: resolveGongfeng } as const satisfies Record<OptionalPlace, unknown>

const setupFields = (settings: Settings) =>
  JSON.stringify(Object.entries(SETUP_FIELDS).map(([id, keys]) => keys.map(key => settings.sources[id]?.config[key] ?? '')))
export const setupChanged = (before: Settings, after: Settings): boolean => setupFields(before) !== setupFields(after)

/**
 * Resolves the target repository, GitHub account, and the optional Feishu bot and 工蜂 account by probing CLIs, then writes and applies the isolated git and shim environment used by worker processes.
 * `Runtime` runs it at startup to gate orchestration readiness, while `Settings` uses it to validate account changes, update blocked command shims, and schedule restarts.
 */
export class Setup {
  private resolved?: Deployment
  problem?: SetupProblem
  /** Why an optional Source's account is unusable although it is configured; that Source pauses and the rest runs. */
  private readonly sourceProblems: Partial<Record<OptionalPlace, SetupProblem>> = {}
  /** PATH with the worker shim directory removed so the host's own CLI calls invoke the real binaries. */
  private readonly path: string
  /** Environment variables pointing agent subprocesses at the isolated git config and command shims. */
  private readonly variables: Record<string, string | undefined>
  private restoreEnvironment?: () => void
  constructor(private readonly host: SetupHost) {
    this.path = withoutDirectory(process.env.PATH ?? '', workerBin(host.machine.stateDir))
    this.variables = agentVariables(host.machine.stateDir)
  }
  /** Host command environment with agent git variables applied and the worker shim directory excluded from PATH. */
  get commandEnvironment(): Record<string, string | undefined> { return { ...this.variables, PATH: this.path } }
  get deployment(): Deployment {
    if (!this.resolved) throw new Error(`dsh-superagent is waiting for setup: ${this.problem?.detail ?? 'setup has not run'}`)
    return this.resolved
  }
  /** Why the Feishu bot is unavailable although the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.sourceProblems.feishu }
  /** Why the 工蜂 account is unavailable although the 工蜂 Source configures a CLI. */
  get gongfengProblem(): SetupProblem | undefined { return this.sourceProblems.gongfeng }
  /** Every optional Source's problem, by the kind it pauses. */
  get problems(): Partial<Record<OptionalPlace, SetupProblem>> { return this.sourceProblems }
  configured(): boolean { return this.resolved !== undefined }
  /** Resolve deployment accounts and apply the worker environment, recording `SetupError` failures in `problem` and `problems` and rethrowing unexpected errors. */
  async run(settings: Settings): Promise<boolean> {
    try { this.resolved = await this.resolve(settings); return true }
    catch (error) {
      if (!(error instanceof SetupError)) throw error
      this.problem = error.problem
      return false
    }
  }
  /** Trigger a restart to re-run setup, refusing if setup and every optional Source are already healthy so running assignments are not interrupted. */
  check(): void {
    if (this.configured() && !Object.keys(this.sourceProblems).length) throw new UserError('setupComplete')
    this.restart()
  }
  /** Defer the restart to the next macrotask so the current HTTP or tool caller receives its response first. */
  restart(): void { setTimeout(this.host.restart, 0) }
  /** Verify account CLIs for a modified source block before saving, ignoring setup errors belonging to other blocks. */
  async checkAccounts(block: SettingsBlock, settings: Settings): Promise<FeishuBot | void> {
    const { machine } = this.host
    const id = block.startsWith('source:') ? block.slice(7) as OptionalPlace : undefined
    const probe = id && id in OPTIONAL ? OPTIONAL[id] : undefined
    const check = probe ? probe(machine, settings.sources[id!]?.config, this.probe())
      : resolveDeployment(machine, settings.sources.github?.config, this.probe())
    const account = await check.catch((error: unknown) => { if (!(error instanceof SetupError) || error.place === id) throw error })
    if (account && 'botId' in account) return account
  }
  async blockCommands(blocked: readonly string[]): Promise<void> {
    if (this.resolved) await writeEnvironment(this.resolved, blocked)
  }
  restore(): void { this.restoreEnvironment?.(); this.restoreEnvironment = undefined }
  /** Probes CLIs the way worker shells run them, using `stateDir` as `cwd` since it exists even before the repository clone is valid. */
  private probe() {
    const { context, machine, lifetime } = this.host
    return workerProbe(context.subprocess, machine.stateDir, machine.stateDir, lifetime)
  }
  private async resolve(settings: Settings): Promise<Deployment> {
    const { context, machine, lifetime } = this.host
    const probe = this.probe()
    // Each optional Source is probed afresh on its own: a failure pauses that Source only, so the rest still runs, and a
    // problem a later run does not hit is dropped.
    const sourceProblems = this.sourceProblems as Partial<Record<OptionalPlace, SetupProblem>>
    for (const id of Object.keys(sourceProblems)) delete sourceProblems[id as OptionalPlace]
    const deployment = await resolveDeployment(machine, settings.sources.github?.config, probe)
    const feishu = await this.optional('feishu', settings, probe)
    const gongfeng = await this.optional('gongfeng', settings, probe)
    const resolved: Deployment = { ...deployment, ...(feishu ? { feishu } : {}), ...(gongfeng ? { gongfeng } : {}) }
    const machineProblem = (error: unknown): never => {
      if (error instanceof SetupError) throw error
      throw new SetupError('environmentFailed', { output: error instanceof Error ? error.message : String(error) })
    }
    await writeEnvironment(resolved, settings.executor.blockedCommands).catch(machineProblem)
    this.restoreEnvironment = applyEnvironment(this.variables, machine.stateDir, this.path)
    await verifyEnvironment(resolved, context.subprocess, lifetime).catch((error: unknown) => {
      this.restore()
      machineProblem(error)
    })
    return resolved
  }
  /** Probes one optional Source's account, keeping its problem instead of failing setup. */
  private async optional(id: 'feishu', settings: Settings, probe: ReturnType<Setup['probe']>): Promise<FeishuBot | undefined>
  private async optional(id: 'gongfeng', settings: Settings, probe: ReturnType<Setup['probe']>): Promise<GongfengAccount | undefined>
  private async optional(id: OptionalPlace, settings: Settings, probe: ReturnType<Setup['probe']>): Promise<FeishuBot | GongfengAccount | undefined> {
    try { return await OPTIONAL[id](this.host.machine, settings.sources[id]?.config, probe) }
    catch (error) {
      if (!(error instanceof SetupError)) throw error
      this.sourceProblems[id] = error.problem
      this.host.context.logger.warn('dsh-superagent leaves the %s Source out: %s', id, error.message)
      return undefined
    }
  }
}
