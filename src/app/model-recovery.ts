/** Durable main-session circuit. Only store classified errors, never provider bodies or request headers. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { RoleModel } from '../policy.ts'
import { preview } from './views/text.ts'
import { KV } from '../kv.ts'
import { defaultFallbacks, routeId } from '../model-fallbacks.ts'
import { resolveRoleModel } from './role-models.ts'
import type { Store } from './store.ts'

type Failure = 'quota' | 'auth' | 'rate' | 'transport' | 'unavailable'
export interface Incident {
  kind: Failure; status?: number; since: number; lastAt: number; failures: number
  tried: string[]; retries: number; next?: number; phase: 'switch' | 'wait' | 'blocked' | 'probe'
  failed?: RoleModel
}
export interface RecoveryState {
  incident?: Incident
  lastSuccess?: number
  lastUsed?: RoleModel
  history?: (Incident & { resolved: number })[]
}
type Event = { type: string; data: unknown; time: number }
type Controller = { current(): RoleModel | undefined; select(model: ModelSelection): void }
const record = (input: unknown) => input && typeof input === 'object' ? input as Record<string, unknown> : {}
function selection(input: unknown): RoleModel | undefined {
  const { provider, model, reasoningEffort } = record(input)
  if (typeof provider !== 'string' || typeof model !== 'string') return
  return { provider, model, ...typeof reasoningEffort === 'string' ? { reasoningEffort } : {} }
}
export function modelFailure(error: unknown): { kind: Failure; status?: number; waitMs?: number; retry?: boolean } | undefined {
  const f = record(error), message = String(f.message ?? error), code = String(f.code ?? '')
  const status = Number(f.status ?? code.match(/^HTTP_(\d{3})$/)?.[1] ?? message.match(/^(?:LlmError:\s*)?(\d{3})\b/)?.[1]) || undefined
  if (status === 401 || status === 403 || /^(AUTH|AUTHENTICATION|PERMISSION_DENIED|ACCOUNT_SIGN_IN_REQUIRED|ACCOUNT_TOKEN_INVALID|INVALID_CREDENTIAL|MISSING_CREDENTIAL)$/.test(code)) return { kind: 'auth', status }
  if (status === 402 || /^(QUOTA|ACCOUNT_QUOTA|budget_exceeded)$/.test(code) || /Insufficient Balance|Budget has been exceeded/i.test(message)) return { kind: 'quota', status }
  if (status === 429 || code === 'RATE_LIMIT') {
    let policy = record(f.retry_policy)
    if (!f.retry_policy && message.includes('{')) {
      try { policy = record(JSON.parse(message.slice(message.indexOf('{'), message.lastIndexOf('}') + 1)).retry_policy) } catch { /* plain text */ }
    }
    const headers = f.headers as { get?(name: string): string | null; 'retry-after'?: string } | undefined
    const hint = headers?.get?.('retry-after') ?? headers?.['retry-after']
    const hintMs = hint && !Number.isFinite(Number(hint)) ? Date.parse(hint) - Date.now() : Number(hint) * 1000
    return { kind: 'rate', status, retry: policy.retry !== false,
      waitMs: Math.max(30000, Number(f.providerRetryAfterMs) || 0, (Number(policy.retry_after) || 0) * 1000, hintMs || 0) }
  }
  if (status && [408, 500, 502, 503, 504].includes(status) || /^(TRANSPORT|SERVER|TIMEOUT|ETIMEDOUT|ECONNRESET|ENOTFOUND|STREAM_CLOSED|EMPTY_RESPONSE|MALFORMED_RESPONSE)$/.test(code)) {
    return { kind: 'transport', status }
  }
  // A provider can accept a custom route locally and reject the model ID on the first request.
  if ((status === 400 || status === 404) && /model_not_found|unknown model|unsupported model|\bmodel\b.{0,100}\b(?:not found|does not exist|not supported|unavailable)\b/i.test(message)) {
    return { kind: 'unavailable', status }
  }
  if (/^(UNKNOWN_MODEL|NO_ADAPTER|MODEL_NOT_FOUND|MODEL_UNAVAILABLE|MODEL_UNSUPPORTED|CONTEXT_WINDOW_EXCEEDED|CONTEXT_LENGTH|CONTEXT_LIMIT|TOKEN_LIMIT|UNSUPPORTED_REASONING_EFFORT)$/.test(code)) return { kind: 'unavailable', status }
  return undefined
}

/** Follows the main agent's selections and turns, and holds unresolved evaluations until a model can take them. */
export class ModelRecovery {
  private agent?: Agent
  private switching?: Promise<void>
  private applying = false
  private route?: RoleModel
  private draining = false
  private busy = 0
  constructor(private readonly ctx: Context, private readonly store: Store, private readonly defer: () => void,
    private readonly paused: () => boolean, private readonly now: () => number = Date.now) {}
  private read(): RecoveryState { return this.store.get(KV.runtime.recovery) ?? {} }
  private write(state: RecoveryState) { this.store.set(KV.runtime.recovery, state) }
  private controller(): Controller | undefined {
    return (this.agent as unknown as { model?: Controller } | undefined)?.model
  }
  bind(agent: Agent) {
    this.agent = agent
    const state = this.read(), { incident } = state
    const events = agent.session.snapshotEvents()
    const last = events.findLast(e => e.type === 'model/selection' || e.type === 'request/header')
    this.route = selection(this.controller()?.current?.()) ?? (last?.type === 'model/selection' ? selection(last.data) : undefined)
      ?? selection(agent.session.requestHeader()?.config) ?? state.lastUsed ?? this.store.settings().eval.model ?? undefined
    const success = events.findLast(e => e.type === 'turn/end' && record(record(e.data).reason).kind === 'completed')
    if (success && success.time > (state.lastSuccess ?? 0)) this.write({ ...state, lastSuccess: success.time })
    // A new selection may already have persisted when the previous process stopped.
    if (incident && incident.phase !== 'probe' && this.route && !incident.tried.includes(routeId(this.route))) {
      this.write({ ...this.read(), incident: { ...incident, next: undefined, phase: 'probe' } })
    }
  }
  private choices() {
    const config = this.store.settings().eval
    return config.fallbackModels ?? defaultFallbacks(this.route)
  }
  view() {
    const state = this.read(), config = this.store.settings()
    const workers = this.store.tickets.open().flatMap(ticket => {
      const active = ticket.assignments.at(-1)
      const retryAt = active?.rateLimit?.retryAt
      const failure = retryAt && active?.state === 'running' ? { kind: 'rate' as const, status: 429 }
        : active?.report?.state === 'failed' ? modelFailure(active.report.summary) : undefined
      return failure ? [{ id: ticket.id, title: ticket.title, kind: failure.kind, status: failure.status, retryAt }] : []
    })
    return { ...state, workers, actual: this.route, primary: config.eval.model, executor: config.executor.model, alternatives: this.choices(),
      waiting: this.store.threads.active().flatMap(t => t.evaluating && !t.evaluating.delivered
        ? t.evaluating.triggerIds.map(id => ({ id, thread: t.key, title: preview(this.store.triggers.get(id)?.text ?? id, 90) })) : []) }
  }
  /** Send a single probe and drain the backlog one candidate at a time. */
  hold(reserved = false): boolean {
    const incident = this.read().incident
    if (incident && incident.phase !== 'probe') return true
    if (!this.draining && !incident) return false
    const active = this.store.threads.active().filter(t => t.evaluating)
    if (this.busy > (reserved ? 1 : 0) || active.some(t => t.evaluating?.delivered)) return true
    if (!incident && active.length <= 1) this.draining = false
    return false
  }
  async deliver(run: () => Promise<void>) {
    this.busy++
    try { await run() } finally { this.busy-- }
  }
  observe(event: Event): void {
    if (event.type !== 'model/selection' && event.type !== 'request/header' && event.type !== 'turn/end') return
    const data = record(event.data), state = this.read()
    if (event.type === 'model/selection') {
      this.route = selection(data) ?? this.route
      if (!this.applying && state.incident) this.retry()
      return
    }
    if (event.type === 'request/header') {
      this.route = selection(record(data.header).config) ?? this.route
      this.write({ ...state, lastUsed: this.route })
      return
    }
    const reason = record(data.reason), time = event.time || this.now()
    const prior = state.incident
    if (reason.kind === 'completed') {
      if (prior) {
        state.history = [{ ...prior, resolved: time }, ...state.history ?? []].slice(0, 20)
        delete state.incident
        this.draining = true
      }
      this.write({ ...state, lastSuccess: time })
      return
    }
    if (reason.kind !== 'error') return
    const problem = modelFailure(reason.error)
    if (!problem) return
    const tried = new Set(prior?.tried)
    if (this.route) tried.add(routeId(this.route))
    const incident: Incident = { kind: problem.kind, status: problem.status, since: prior?.since ?? time,
      lastAt: time, failures: (prior?.failures ?? 0) + 1, failed: this.route, tried: [...tried],
      retries: prior?.retries ?? 0, phase: 'switch' }
    if (problem.kind === 'transport' || (problem.kind === 'rate' && problem.retry)) {
      const seconds = (problem.kind === 'rate' ? [30, 60, 120] : [5, 15, 60])[incident.retries]
      if (seconds) incident.next = time + Math.max(seconds * 1000, problem.waitMs ?? 0)
    }
    this.store.atomic(() => {
      this.write({ ...state, incident })
      this.defer()
    })
  }
  /** Explicit retry after an operator changes credentials or confirms funding. */
  retry() {
    const state = this.read()
    if (!state.incident) return
    this.write({ ...state, incident: { ...state.incident, phase: 'probe', tried: [], retries: 0, next: undefined } })
  }
  private async select(model: RoleModel, current: () => boolean) {
    const selected = await resolveRoleModel(this.ctx, model)
    if (!current() || !this.agent || this.agent.status !== 'idle') return false
    if (selected.provider !== model.provider || selected.model !== model.model) throw new Error('Unexpected model resolution')
    this.applying = true
    try {
      // SessionController.selectModel also writes the global default. Only select on this agent.
      const controller = this.controller()
      if (controller?.select) controller.select(selected)
      else this.agent.session.append('model/selection', selected)
      this.route = selection(selected)
      await this.ctx.sessionPersistence.flush()
      return true
    } finally { this.applying = false }
  }
  async apply(revision: number) {
    const model = this.store.settings().eval.model
    if (!model || this.busy || this.switching || this.applying || !this.agent || this.agent.status !== 'idle') return false
    const applied = await this.select(model, () => this.store.blockRevision('eval') === revision && !this.busy && !this.switching && !this.applying)
    if (applied) this.retry()
    return applied
  }
  /** Called by the regular pass; no timers or additional model requests during a pause. */
  tick() {
    if (this.paused() || this.applying || !this.agent || this.agent.status !== 'idle') return
    if (this.switching) return this.switching
    const state = this.read(), incident = state.incident
    if (!incident) return
    if (this.busy) return
    if (incident.phase === 'wait' && (incident.next ?? Infinity) <= this.now()) {
      this.write({ ...state, incident: { ...incident, next: undefined, phase: 'probe', retries: incident.retries + 1 } })
    }
    if (incident.phase !== 'switch') return
    this.switching = this.advance(state, incident).finally(() => { this.switching = undefined })
    return this.switching
  }
  async drain() { await this.switching }
  private async advance(state: RecoveryState, incident: Incident) {
    const revision = this.store.blockRevision('eval')
    const current = () => {
      const latest = this.read().incident
      return !this.paused() && latest?.phase === 'switch' && latest.lastAt === incident.lastAt
        && this.store.blockRevision('eval') === revision
    }
    for (const choice of this.choices()) {
      if (incident.tried.includes(routeId(choice))) continue
      try {
        if (!await this.select(choice, current)) return
        if (current()) this.write({ ...state, incident: { ...incident, next: undefined, phase: 'probe' } })
        return
      } catch {
        // Invalid or no longer available routes are skipped. Never persist adapter error text.
        incident.tried.push(routeId(choice))
      }
    }
    if (current()) this.write({ ...state, incident: { ...incident, phase: incident.next ? 'wait' : 'blocked' } })
  }
}
