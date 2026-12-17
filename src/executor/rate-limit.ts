/** A provider's wait is a minimum, in seconds. Keep only counters and the deadline in the assignment. */
import type { Assignment } from '../core/model.ts'

type Limit = NonNullable<Assignment['rateLimit']>
const seconds = [30, 60, 120, 300, 900, 900, 900]
const resumesPerWindow = 12
// Only a retryable provider overload can open another window. Never reset the running total.
const windowCooldowns = [0, 15 * 60, 30 * 60]

function waitSeconds(value: unknown, now: number): number {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.max(0, value) : 0
  if (typeof value !== 'string' || !value.trim()) return 0
  const parsed = Number(value)
  if (Number.isFinite(parsed)) return Math.max(0, parsed)
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, (date - now) / 1000) : 0
}

/** undefined delegates to the normal error handler. null is a terminal rate limit. */
export function rateLimitPlan(error: unknown, prior: Limit | undefined, now: number): Limit | null | undefined {
  const obj = error as { status?: number | string; code?: unknown; message?: string; retry_policy?: Policy
    providerRetryAfterMs?: number
    headers?: { get?(name: string): unknown; 'retry-after'?: string; 'Retry-After'?: string } } | null
  const message = String(obj?.message ?? error).trim()
  if (obj?.status != null ? Number(obj.status) !== 429 : !/\b429\b/.test(message)) return undefined
  type Policy = { retry?: boolean; retry_after?: unknown }
  let policy = obj?.retry_policy
  let providerCode = obj?.code
  if (message.includes('{')) {
    try {
      const body = JSON.parse(message.slice(message.indexOf('{'), message.lastIndexOf('}') + 1))
      const embedded = body?.retry_policy ?? body?.error?.retry_policy
      if (embedded?.retry === false) return null
      policy ??= embedded
      providerCode = body?.code ?? body?.error?.code ?? providerCode
    } catch { /* Some providers send plain text. */ }
  }
  const consecutive = (prior?.consecutive ?? 0) + 1
  const total = (prior?.total ?? 0) + 1
  const backoff = seconds[consecutive - 1]
  if (policy?.retry === false || backoff == null) return null
  // Crossing 12 requires tool progress because the consecutive retry limit is seven.
  const window = Math.floor((total - 1) / resumesPerWindow)
  const cooldown = windowCooldowns[window]
  if (cooldown == null || (window > 0 && (String(providerCode) !== '14003' || policy?.retry !== true))) return null
  const firstInWindow = (total - 1) % resumesPerWindow === 0
  const headers = obj?.headers
  const hint = headers?.get?.('retry-after') ?? headers?.['retry-after'] ?? headers?.['Retry-After']
  const providerWait = typeof obj?.providerRetryAfterMs === 'number' && Number.isFinite(obj.providerRetryAfterMs)
    ? obj.providerRetryAfterMs / 1000 : 0
  const delay = Math.max(backoff, firstInWindow ? cooldown : 0, providerWait,
    waitSeconds(policy?.retry_after, now), waitSeconds(hint, now))
  if (delay > 86_400) return null // No automatic wake sooner than an exceptionally long provider delay.
  return { consecutive, total, retryAt: now + Math.ceil(delay * 1000) }
}
