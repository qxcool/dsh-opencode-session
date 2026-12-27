// OpenCode Go account pool.
//
// The plugin's fetch bridge calls this module to pick one healthy saved
// credential per request. Accounts are addressed by credential reference
// (`apiKeyEnv`), never by secret value. Rate-limited / quota-exhausted /
// rejected keys cool down independently; a request that fails on one key before
// any stream chunk is returned is retried on the next healthy key.

import { createHash } from 'node:crypto'
import { failureForHttpStatus, parseRetryAfterMs } from './adapter.js'

export const DEFAULT_POOL_PROVIDERS = Object.freeze(['opencode-go'])
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 10 * 60_000
export const DEFAULT_QUOTA_COOLDOWN_MS = 30 * 60_000
export const DEFAULT_AUTH_COOLDOWN_MS = 24 * 60 * 60_000
export const MIN_ACCOUNT_COOLDOWN_MS = 60_000
export const MAX_ACCOUNT_COOLDOWN_MS = 24 * 60 * 60_000
export const MAX_POOL_SESSIONS = 1024
export const DEFAULT_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage'
export const DEFAULT_USAGE_INTERVAL_MS = 60_000
export const DEFAULT_USAGE_THRESHOLD_PERCENT = 95
export const DEFAULT_USAGE_TIMEOUT_MS = 5_000
export const MAX_USAGE_COOLDOWN_MS = 32 * 24 * 60 * 60_000
const USAGE_METERS = ['rolling', 'weekly', 'monthly']

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function positiveInt(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function resolveUsageProbe(raw) {
  if (raw === undefined || raw === null || raw === false) return undefined
  if (raw !== true && (typeof raw !== 'object' || Array.isArray(raw))) return undefined
  const source = raw === true ? {} : raw
  if (source.enabled === false) return undefined
  const threshold = typeof source.thresholdPercent === 'number'
    && Number.isFinite(source.thresholdPercent)
    && source.thresholdPercent > 0
    && source.thresholdPercent <= 100
    ? source.thresholdPercent
    : DEFAULT_USAGE_THRESHOLD_PERCENT
  return {
    url: nonEmptyString(source.url) ?? DEFAULT_USAGE_URL,
    intervalMs: positiveInt(source.intervalMs) ?? DEFAULT_USAGE_INTERVAL_MS,
    thresholdPercent: threshold,
    timeoutMs: positiveInt(source.timeoutMs) ?? DEFAULT_USAGE_TIMEOUT_MS,
  }
}

/**
 * Normalize the official Go usage payload:
 *   { usage: { rolling|weekly|monthly: { percent, status, resetsAt } } }
 * Returns undefined when the payload carries no usable meter.
 */
export function parseUsageMeters(body) {
  const usage = body !== null && typeof body === 'object' ? body.usage : undefined
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return undefined
  const meters = {}
  for (const name of USAGE_METERS) {
    const raw = usage[name]
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const percent = Number(raw.percent)
    if (!Number.isFinite(percent)) continue
    const resetRaw = raw.resetsAt
    const resetsAt = typeof resetRaw === 'number' ? resetRaw : Date.parse(String(resetRaw ?? ''))
    meters[name] = {
      percent,
      status: typeof raw.status === 'string' ? raw.status : undefined,
      resetsAt: Number.isFinite(resetsAt) ? resetsAt : undefined,
    }
  }
  return Object.keys(meters).length > 0 ? meters : undefined
}

/** Normalize configured account rows (`string` or `{id, apiKeyEnv}`), dropping invalid/duplicate ids. */
export function normalizeAccounts(raw) {
  if (!Array.isArray(raw)) return []
  const accounts = []
  const seen = new Set()
  for (const item of raw) {
    let id
    let apiKeyEnv
    if (typeof item === 'string') {
      apiKeyEnv = nonEmptyString(item)
      id = apiKeyEnv
    } else if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      apiKeyEnv = nonEmptyString(item.apiKeyEnv)
      id = nonEmptyString(item.id) ?? apiKeyEnv
    }
    if (apiKeyEnv === undefined || id === undefined || seen.has(id)) continue
    seen.add(id)
    accounts.push({ id, apiKeyEnv })
  }
  return accounts
}

/**
 * Resolve the optional `pool` config block. An absent/disabled pool or one with
 * no usable accounts returns undefined (legacy behavior, no auth interception).
 */
export function resolvePoolConfig(config) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) return undefined
  if (config.enabled === false) return undefined
  const accounts = normalizeAccounts(config.accounts)
  if (accounts.length === 0) return undefined
  const providers = Array.isArray(config.providers)
    ? config.providers.map((value) => String(value)).filter((value) => value.length > 0)
    : []
  return {
    providers: new Set(providers.length > 0 ? providers : DEFAULT_POOL_PROVIDERS),
    strategy: config.strategy === 'fill-first' ? 'fill-first' : 'round-robin',
    accounts,
    rateLimitCooldownMs: positiveInt(config.rateLimitCooldownMs) ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS,
    quotaCooldownMs: positiveInt(config.quotaCooldownMs) ?? DEFAULT_QUOTA_COOLDOWN_MS,
    authCooldownMs: positiveInt(config.authCooldownMs) ?? DEFAULT_AUTH_COOLDOWN_MS,
    stickySessions: config.stickySessions !== false,
    usageProbe: resolveUsageProbe(config.usageProbe),
  }
}

/**
 * Create the in-memory OpenCode Go account pool.
 *
 * @param {object} rawConfig - the plugin's `pool` config block.
 * @param {{getSecret: (ref: string) => Promise<string|undefined>, fetchImpl?: typeof fetch, now?: () => number, logger?: {warn?: Function, info?: Function}}} [deps]
 */
export function createOpenCodeGoPool(rawConfig, deps = {}) {
  const config = resolvePoolConfig(rawConfig)
  if (config === undefined) return undefined
  const getSecret = typeof deps.getSecret === 'function' ? deps.getSecret : async () => undefined
  const fetchImpl = typeof deps.fetchImpl === 'function'
    ? deps.fetchImpl
    : (...args) => globalThis.fetch(...args)
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const warn = (message) => {
    try { deps.logger?.warn?.(message) } catch { /* diagnostics never fail a request */ }
  }
  const states = config.accounts.map((account, index) => ({
    ...account,
    index,
    cooldownUntil: 0,
    cooldownCode: undefined,
    keyHash: undefined,
    attempts: 0,
    successes: 0,
    failures: 0,
    lastUsedAt: undefined,
    lastFailureCode: undefined,
    usage: undefined,
    usageAt: undefined,
    usageErrorAt: undefined,
    usagePromise: undefined,
    usageController: undefined,
    keyPromise: undefined,
  }))
  const affinity = new Map()
  let roundRobinPointer = 0
  let acquireTail = Promise.resolve()
  let stopAutoRefresh

  const cooling = (state) => state.cooldownUntil > now()

  const rememberAffinity = (sessionKey, index) => {
    if (sessionKey === undefined) return
    if (affinity.has(sessionKey)) affinity.delete(sessionKey)
    affinity.set(sessionKey, index)
    while (affinity.size > MAX_POOL_SESSIONS) {
      const oldest = affinity.keys().next().value
      if (oldest === undefined) break
      affinity.delete(oldest)
    }
  }

  /**
   * Resolve the current secret and fingerprint it. A rotated secret is a new
   * health epoch: old cooldowns (e.g. a revoked 401 key) no longer apply.
   */
  const keyFor = (state) => {
    // Share one in-flight resolution between concurrent requests. The cleared
    // promise lets the very next request resolve again, so a rotated key still
    // reaches the next call without a restart.
    if (state.keyPromise !== undefined) return state.keyPromise
    const request = (async () => {
      let secret
      try {
        secret = await getSecret(state.apiKeyEnv)
      } catch (error) {
        warn(`[opencode-go-pool] account "${state.id}" credential resolution failed: ${error?.message ?? String(error)}`)
        return undefined
      }
      if (typeof secret !== 'string' || secret.length === 0) {
        if (state.keyHash !== undefined) {
          state.keyHash = undefined
          state.cooldownUntil = 0
          state.cooldownCode = undefined
          state.usage = undefined
          state.usageAt = undefined
          state.usageErrorAt = undefined
          state.usageController?.abort()
          state.usageController = undefined
          state.usagePromise = undefined
          warn(`[opencode-go-pool] account "${state.id}" credential is no longer available; health reset`)
        }
        return undefined
      }
      const hash = createHash('sha256').update(secret).digest('hex')
      if (state.keyHash !== hash) {
        if (state.keyHash !== undefined) {
          state.cooldownUntil = 0
          state.cooldownCode = undefined
          state.usage = undefined
          state.usageAt = undefined
          state.usageErrorAt = undefined
          state.usageController?.abort()
          state.usageController = undefined
          state.usagePromise = undefined
          warn(`[opencode-go-pool] account "${state.id}" credential rotated; health reset`)
        }
        state.keyHash = hash
      }
      return secret
    })()
    state.keyPromise = request
    const clear = () => {
      if (state.keyPromise === request) state.keyPromise = undefined
    }
    request.then(clear, clear)
    return request
  }

  const usageFresh = (state) => {
    const at = Math.max(state.usageAt ?? -Infinity, state.usageErrorAt ?? -Infinity)
    return Number.isFinite(at) && now() - at < config.usageProbe.intervalMs
  }

  /**
   * Apply the proactive usage guard: each breached meter cools the account
   * until its own reset; if several windows are breached, wait for the latest.
   * Status `rate-limited` counts even when its percent is under the threshold.
   */
  const applyUsageGuard = (state, meters) => {
    const breached = []
    for (const name of USAGE_METERS) {
      const meter = meters[name]
      if (meter === undefined) continue
      if (meter.status === 'rate-limited' || meter.percent >= config.usageProbe.thresholdPercent) {
        breached.push([name, meter])
      }
    }
    if (breached.length === 0) {
      if (state.cooldownCode === 'USAGE_THRESHOLD' || state.cooldownCode === 'USAGE_LIMITED') {
        state.cooldownUntil = 0
        state.cooldownCode = undefined
      }
      return
    }
    const current = now()
    let until = current
    for (const [, meter] of breached) {
      if (meter.resetsAt !== undefined && meter.resetsAt > current) until = Math.max(until, meter.resetsAt)
    }
    if (until <= current) until = current + config.rateLimitCooldownMs
    until = Math.min(until, current + MAX_USAGE_COOLDOWN_MS)
    const limited = breached.some(([, meter]) => meter.status === 'rate-limited')
    const code = limited ? 'USAGE_LIMITED' : 'USAGE_THRESHOLD'
    if (until > state.cooldownUntil) {
      state.cooldownUntil = until
      state.cooldownCode = code
      const detail = breached
        .map(([name, meter]) => `${name}=${meter.percent}%${meter.status ? `/${meter.status}` : ''}`)
        .join(', ')
      warn(
        `[opencode-go-pool] account "${state.id}" ${code} (${detail}); cooling until ${new Date(until).toISOString()}`,
      )
    }
  }

  /**
   * Query the official Go usage endpoint and update the cached meters. The
   * promise is installed before the first await so concurrent callers (the
   * background refresher, admin refresh and a model request) share one probe
   * instead of issuing duplicates. A probe that overlaps a credential
   * rotation is discarded rather than blaming the new key for the old key's
   * reading.
   */
  const refreshUsage = (state) => {
    if (state.usagePromise !== undefined) return state.usagePromise
    const request = (async () => {
      let secret
      try {
        secret = await keyFor(state)
      } catch (error) {
        warn(`[opencode-go-pool] account "${state.id}" usage probe could not resolve its credential: ${error?.message ?? String(error)}`)
        return undefined
      }
      if (secret === undefined) return undefined
      const epoch = state.keyHash
      const controller = new AbortController()
      state.usageController = controller
      const timer = setTimeout(() => controller.abort(), config.usageProbe.timeoutMs)
      try {
        const response = await fetchImpl(config.usageProbe.url, {
          method: 'GET',
          headers: { accept: 'application/json', authorization: `Bearer ${secret}` },
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const meters = parseUsageMeters(await response.json())
        if (meters === undefined) throw new Error('usage response carried no meters')
        if (state.keyHash !== epoch) return undefined
        state.usage = meters
        state.usageAt = now()
        state.usageErrorAt = undefined
        applyUsageGuard(state, meters)
        return meters
      } catch (error) {
        if (state.keyHash !== epoch) return undefined
        state.usageErrorAt = now()
        const reason = error?.name === 'AbortError'
          ? `timed out after ${config.usageProbe.timeoutMs}ms`
          : error?.message ?? String(error)
        warn(`[opencode-go-pool] account "${state.id}" usage probe failed: ${reason}`)
        return undefined
      } finally {
        clearTimeout(timer)
        if (state.usageController === controller) state.usageController = undefined
      }
    })()
    state.usagePromise = request
    const clear = () => {
      if (state.usagePromise === request) state.usagePromise = undefined
    }
    request.then(clear, clear)
    return request
  }

  /**
   * Start any needed usage probes and return only the cold-start promises a
   * selection must wait for. A stale reading with prior history is refreshed
   * in the background; a probe already in flight is shared, not duplicated.
   */
  const revalidateUsage = () => {
    if (config.usageProbe === undefined) return undefined
    let pending
    for (const state of states) {
      if (usageFresh(state)) continue
      if (state.usage === undefined && state.usageErrorAt === undefined) {
        if (pending === undefined) pending = []
        pending.push(refreshUsage(state))
      } else {
        void refreshUsage(state)
      }
    }
    return pending === undefined ? undefined : Promise.all(pending)
  }

  const pool = {
    handles(provider) {
      return config.providers.has(String(provider))
    },

    get size() {
      return states.length
    },

    get strategy() {
      return config.strategy
    },

    /**
     * Pick the next usable account, skipping cooling / credential-less accounts
     * and any index already tried for this request. Round-robin keeps a
     * conversation on one account once assigned; fail-first always prefers the
     * earliest configured healthy account.
     */
    async acquire(sessionKey, exclude = new Set()) {
      const sticky = config.strategy === 'round-robin' && config.stickySessions
      // Hot path for a conversation already pinned to a healthy account:
      // credential resolution and counters do not need the global rotation
      // queue, because this selection does not move the round-robin pointer.
      // It still re-checks health and affinity after the async resolution.
      if (sticky && sessionKey !== undefined && exclude.size === 0) {
        const mappedIndex = affinity.get(sessionKey)
        if (mappedIndex !== undefined) {
          const candidate = states[mappedIndex]
          if (candidate !== undefined && !cooling(candidate)) {
            const pending = revalidateUsage()
            if (pending === undefined) {
              const key = await keyFor(candidate)
              const coldAfter = config.usageProbe !== undefined
                && candidate.usage === undefined && candidate.usageErrorAt === undefined
              if (key !== undefined && !cooling(candidate) && !coldAfter
                && affinity.get(sessionKey) === mappedIndex) {
                candidate.attempts += 1
                candidate.lastUsedAt = now()
                rememberAffinity(sessionKey, mappedIndex)
                return { index: candidate.index, id: candidate.id, apiKeyEnv: candidate.apiKeyEnv, key }
              }
            }
          }
        }
      }
      const run = acquireTail.then(async () => {
        if (states.length === 0) return undefined
        // Only the very first reading blocks a request, so a freshly added
        // account can be guarded immediately. After that, stale readings are
        // served from cache while one background probe refreshes them.
        const pending = revalidateUsage()
        if (pending !== undefined) await pending
        const mapped = sticky && sessionKey !== undefined
          ? affinity.get(sessionKey)
          : undefined
        const start = mapped ?? (config.strategy === 'round-robin' ? roundRobinPointer : 0)
        for (let offset = 0; offset < states.length; offset += 1) {
          const state = states[(start + offset) % states.length]
          if (exclude.has(state.index)) continue
          const key = await keyFor(state)
          if (key === undefined || cooling(state)) continue
          state.attempts += 1
          state.lastUsedAt = now()
          if (config.strategy === 'round-robin') {
            if (sticky && sessionKey !== undefined) rememberAffinity(sessionKey, state.index)
            if (mapped !== state.index) roundRobinPointer = (state.index + 1) % states.length
          }
          return { index: state.index, id: state.id, apiKeyEnv: state.apiKeyEnv, key }
        }
        return undefined
      })
      acquireTail = run.then(() => undefined, () => undefined)
      return run
    },

    /**
     * Refresh credential availability and (when enabled and stale or forced)
     * cached usage meters for every account. Used by maintenance commands;
     * traffic calls `acquire`, which refreshes only stale accounts.
     */
    async refresh(force = false) {
      await Promise.all(states.map(async (state) => {
        if (config.usageProbe === undefined) {
          await keyFor(state)
          return
        }
        // Reconcile the credential first even when an old probe is still in
        // flight: a rotation aborts that probe and clears its promise before
        // refreshUsage starts the probe for the new key.
        if (force || !usageFresh(state)) {
          const secret = await keyFor(state)
          if (secret === undefined) return
          // The background probe may have finished while keyFor awaited.
          if (force || !usageFresh(state)) await refreshUsage(state)
          return
        }
        const secret = await keyFor(state)
        if (secret !== undefined && !usageFresh(state)) await refreshUsage(state)
      }))
      return pool.snapshot()
    },

    /**
     * Keep the usage cache fresh without tying probes to model requests: warm
     * immediately and refresh every interval in the background. The timer is
     * unref'd and disposed with the plugin fiber, so it neither holds the
     * process open nor survives an unload. A profile without usageProbe gets
     * a no-op disposer and never starts a timer.
     */
    startAutoRefresh() {
      if (config.usageProbe === undefined) return () => {}
      if (stopAutoRefresh !== undefined) return stopAutoRefresh
      let stopped = false
      const interval = Math.min(config.usageProbe.intervalMs, 2_147_483_647)
      const timer = setInterval(() => {
        if (stopped) return
        void pool.refresh(true)
      }, interval)
      timer.unref?.()
      const stop = () => {
        if (stopped) return
        stopped = true
        clearInterval(timer)
        if (stopAutoRefresh === stop) stopAutoRefresh = undefined
      }
      stopAutoRefresh = stop
      // Warm the cache now; a request that races this probe shares its promise
      // instead of sending a second usage request.
      void pool.refresh(true)
      return stop
    },

    /** Stop background work owned by this pool (plugin unload / HMR). */
    dispose() {
      stopAutoRefresh?.()
      stopAutoRefresh = undefined
    },

    /** Record an account-scoped failure (HTTP 401/402/403/429 or SSE error). */
    markFailure(index, code, retryAfterMs) {
      const state = states[index]
      if (state === undefined) return false
      const fallback = code === 'RATE_LIMIT'
        ? config.rateLimitCooldownMs
        : code === 'QUOTA'
          ? config.quotaCooldownMs
          : code === 'AUTH'
            ? config.authCooldownMs
            : undefined
      if (fallback === undefined) return false
      const retry = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : undefined
      const cooldown = Math.min(
        Math.max(retry ?? fallback, MIN_ACCOUNT_COOLDOWN_MS),
        MAX_ACCOUNT_COOLDOWN_MS,
      )
      const until = now() + cooldown
      state.failures += 1
      state.lastFailureCode = code
      if (until > state.cooldownUntil) {
        state.cooldownUntil = until
        state.cooldownCode = code
        warn(
          `[opencode-go-pool] account "${state.id}" answered ${code}; cooling for ${Math.round(cooldown / 1000)}s`,
        )
      }
      return true
    },

    markSuccess(index) {
      const state = states[index]
      if (state === undefined) return
      state.successes += 1
    },

    /** True when at least one account is in a cooldown window right now. */
    hasCoolingAccount() {
      return states.some((state) => cooling(state))
    },

    /** Milliseconds until the earliest cooling account recovers, if any. */
    earliestRecoveryMs() {
      let earliest
      const current = now()
      for (const state of states) {
        if (state.cooldownUntil <= current) continue
        const remaining = state.cooldownUntil - current
        if (earliest === undefined || remaining < earliest) earliest = remaining
      }
      return earliest
    },

    /** Secret-free diagnostics snapshot for maintenance and tests. */
    snapshot() {
      const current = now()
      return {
        strategy: config.strategy,
        stickySessions: config.stickySessions,
        providers: [...config.providers],
        usageProbe: config.usageProbe === undefined ? undefined : { ...config.usageProbe },
        accounts: states.map((state) => ({
          id: state.id,
          apiKeyEnv: state.apiKeyEnv,
          configured: state.keyHash !== undefined,
          cooling: state.cooldownUntil > current,
          cooldownUntil: state.cooldownUntil > current ? state.cooldownUntil : undefined,
          cooldownCode: state.cooldownUntil > current ? state.cooldownCode : undefined,
          attempts: state.attempts,
          successes: state.successes,
          failures: state.failures,
          lastUsedAt: state.lastUsedAt,
          lastFailureCode: state.lastFailureCode,
          usage: state.usage === undefined
            ? undefined
            : Object.fromEntries(Object.entries(state.usage).map(([name, meter]) => [name, { ...meter }])),
          usageCheckedAt: state.usageAt,
          usageErrorAt: state.usageErrorAt,
        })),
      }
    },
  }
  return pool
}

/**
 * Retry one fetch against the pool's healthy accounts.
 *
 * Only pre-stream, account-scoped HTTP failures rotate the key. A model/plan
 * refusal that is really about the model (MODEL_UNSUPPORTED) or a bad request is
 * returned as-is, without cooling an innocent account. If no pooled credential
 * can be used at all, the original request falls through unchanged so the
 * provider's own normal error path stays in charge.
 *
 * @param {typeof fetch} original
 * @param {object} pool
 * @param {RequestInfo|URL} input
 * @param {RequestInit|undefined} init
 * @param {Headers} baseHeaders - request headers, including any injected session header
 * @param {{sessionKey?: string, onAccount?: (account: object) => void, onAccountFailure?: () => void}} bridge
 */
export async function fetchWithPool(original, pool, input, init, baseHeaders, bridge = {}) {
  const receiver = bridge.receiver ?? globalThis
  const tried = new Set()
  let attempts = 0
  let lastFailure

  const replayable = !(init !== undefined && init !== null && init.body !== undefined
    && typeof init.body !== 'string' && typeof init.body.getReader === 'function')
  const requestInput = typeof Request !== 'undefined' && input instanceof Request
    && (init === undefined || init === null || init.body === undefined)

  for (;;) {
    const account = await pool.acquire(bridge.sessionKey, tried)
    if (account === undefined) break
    tried.add(account.index)
    attempts += 1
    bridge.onAccount?.(account)
    const headers = new Headers(baseHeaders)
    headers.set('authorization', `Bearer ${account.key}`)
    const attemptInit = { ...(init ?? {}), headers }
    let attemptInput = input
    if (requestInput) {
      try {
        attemptInput = input.clone()
      } catch {
        break
      }
    }
    let response
    try {
      response = await original.call(receiver, attemptInput, attemptInit)
    } catch (error) {
      throw error
    }
    if (response.status !== 401 && response.status !== 402 && response.status !== 403 && response.status !== 429) {
      pool.markSuccess(account.index)
      return response
    }
    let bodyText = ''
    try { bodyText = await response.text() } catch { /* empty/aborted body */ }
    const failure = failureForHttpStatus(response.status, bodyText)
    const accountScoped = failure.code === 'AUTH' || failure.code === 'RATE_LIMIT' || failure.code === 'QUOTA'
    if (!accountScoped) {
      pool.markSuccess(account.index)
      return rebuildResponse(response, bodyText)
    }
    pool.markFailure(account.index, failure.code, parseRetryAfterMs(response.headers.get('retry-after')))
    bridge.onAccountFailure?.()
    lastFailure = { response, bodyText }
    if (!replayable) break
  }

  if (attempts === 0) {
    if (pool.hasCoolingAccount()) {
      const retryAfterMs = pool.earliestRecoveryMs() ?? MIN_ACCOUNT_COOLDOWN_MS
      const retryAfterSec = Math.max(1, Math.ceil(retryAfterMs / 1000))
      return new Response(JSON.stringify({
        error: {
          message: `opencode-go pool: all accounts are cooling down; next available in ${retryAfterSec}s`,
          type: 'opencode_go_pool_exhausted',
        },
      }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': String(retryAfterSec) },
      })
    }
    return original.call(receiver, input, { ...(init ?? {}), headers: baseHeaders })
  }
  if (lastFailure !== undefined) return rebuildResponse(lastFailure.response, lastFailure.bodyText)
  // Every candidate was skipped after a non-replayable first attempt; the loop
  // only reaches this point when the response body was already consumed.
  return original.call(receiver, input, { ...(init ?? {}), headers: baseHeaders })
}

function rebuildResponse(response, bodyText) {
  try {
    return new Response(bodyText, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  } catch {
    return response
  }
}
