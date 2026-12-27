// dsh-opencode-session
//
// Host plugin with two capabilities:
//
// 1. `x-opencode-session` header injection for model calls routed to an
//    OpenCode / OpenCode Go provider profile (the original behavior).
// 2. A built-in LLM provider route ("opencode-free") that advertises and streams
//    OpenCode's free models, so the model selector offers them without the user
//    editing their profile.
//
// ## Capability 1: header injection
//
// OpenCode's relay pins every request that shares the same `x-opencode-session`
// value to the same upstream backend, which keeps its prompt cache warm across
// the turns of one conversation. The value only has to be opaque and stable per
// conversation, so by default we reuse the DSH session id that already travels
// with each model call (the same identity the official DeepSeek adapter sends as
// `x-deepseek-harness-session-id`).
//
// How it works:
//   1. Listen on the `llm/stream` waterfall. Calls whose `options.provider`
//      names a configured OpenCode route and which carry a `sessionId` are
//      driven through an AsyncLocalStorage store holding the header value.
//   2. `globalThis.fetch` is patched once. While a store is active the patch
//      merges `x-opencode-session: <value>` into the outgoing request headers
//      (unless the request already carries the header).
//   3. Both registrations are fiber-scoped ctx effects, so plugin stop /
//      update / unload restores the original fetch and removes the listener.
//
// Requests that are NOT routed to an OpenCode provider, or that carry no
// session id (some auxiliary hand-built calls), pass through untouched.
//
// ## Capability 2: built-in free-model provider
//
// `apply` also registers a duck-typed `LlmAdapter` (see lib/adapter.js) under a
// dedicated route. The adapter sets the OpenCode headers itself on every request
// it makes, and resolves the API key through the credentials service on every
// request so a rotated credential reaches the next call without a restart.

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { appendFile } from 'node:fs/promises'
import { outsideHmrContext, registerAdminRoutes } from './admin.js'
import { createOpenCodeFreeAdapter } from './adapter.js'
import { resolveModelSyncConfig, syncOpenCodeModels } from './models.js'
import { createOpenCodeGoPool, fetchWithPool } from './pool.js'
import { formatPoolStatus } from './status.js'

export const name = 'opencode-go-session-header'

// Activate only after the abstract `llm` service exists, so the waterfall
// event we listen on is already registered by its provider, and the provider
// registry exists by the time apply() runs.
export const inject = ['llm']

const SESSION_HEADER = 'x-opencode-session'

// Provider routes OpenCode(Go) requests are served under. The wire-protocol
// split serves these under four route keys (settings.yaml): the pi-ai catalog
// ids plus the split-out completions/anthropic routes. A route naming an
// installed pi-ai catalog provider keeps that provider's id as its route key,
// so all four catalog ids are covered; users who route OpenCode through a
// custom provider key add it through config.
const DEFAULT_PROVIDERS = ['opencode', 'opencode-go', 'opencode-go-responses', 'opencode-go-anthropic']

// Defaults for the built-in free-model provider.
const DEFAULT_FREE_ROUTE = 'opencode-free'
const DEFAULT_FREE_DISPLAY_NAME = 'OpenCode Free'
const DEFAULT_FREE_BASE_URL = 'https://opencode.ai/inference/go/v1'
const DEFAULT_FREE_API_KEY_ENV = 'OPENCODE_GO_API_KEY'

function stringOr(value, fallback) {
  return typeof value === 'string' && value.length > 0 ? value : fallback
}

/** A positive safe integer, or undefined so the adapter keeps its own default. */
function positiveIntOr(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/** Normalize an extra request-header map: string/number values only, no logging. */
function headersOr(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out = {}
  for (const [name, raw] of Object.entries(value)) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue
    out[name] = String(raw)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Normalize a free-model-to-Go-plan-model fallback map. */
function modelMapOr(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out = {}
  for (const [from, to] of Object.entries(value)) {
    const target = typeof to === 'string' ? to.trim() : ''
    if (from.length > 0 && target.length > 0) out[from] = target
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function resolveConfig(config = {}) {
  const providers = Array.isArray(config.providers) && config.providers.length > 0
    ? config.providers.map((value) => String(value))
    : [...DEFAULT_PROVIDERS]
  // session-id: reuse the DSH session id (stable across turns AND restarts,
  // unique per conversation). uuid: derive a process-stable random uuid per
  // DSH session id (opaque, but resets when the process restarts).
  const mode = config.mode === 'uuid' ? 'uuid' : 'session-id'
  const debug = config.debug === true
  const debugFile = typeof config.debugFile === 'string' && config.debugFile.length > 0
    ? config.debugFile
    : undefined
  return { providers: new Set(providers), mode, debug, debugFile }
}

/**
 * Resolve the built-in free-model provider configuration.
 *
 * `enabled` defaults to true so installing the bundle is enough to get the
 * route. Every endpoint/credential setting is optional and validated here, so a
 * malformed value falls back to its default instead of failing plugin load.
 *
 * The Go and Zen free lanes are different channels with different catalogs, so
 * the config accepts a `channels` array: each entry overrides the shared keys,
 * and the whole array replaces the single-route form. Without it, one channel
 * is built from the top-level keys (the historical behavior).
 */
function resolveFreeChannels(config = {}) {
  const shared = {
    enabled: config.enabled !== false,
    route: stringOr(config.route, DEFAULT_FREE_ROUTE),
    displayName: stringOr(config.displayName, DEFAULT_FREE_DISPLAY_NAME),
    baseURL: stringOr(config.baseURL, DEFAULT_FREE_BASE_URL),
    apiKeyEnv: stringOr(config.apiKeyEnv, DEFAULT_FREE_API_KEY_ENV),
    anonymous: config.anonymous === true,
    includeAll: config.includeAll === true,
    models: Array.isArray(config.models) ? config.models : undefined,
    // Community metadata document (models.dev): free decision by price,
    // capacities, modalities, thinking ladders. `false` disables the fetch.
    modelsDevURL: config.modelsDevURL === false ? false : stringOr(config.modelsDevURL, undefined),
    // Ids to keep out of the advertised catalog (region-locked or account-gated
    // models the endpoint still lists).
    excludeModels: Array.isArray(config.excludeModels) ? config.excludeModels.map(String) : undefined,
    // Optional escape hatches; defaults preserve the verified wire shape.
    toolGate: config.toolGate !== false,
    // Availability-aware advertising: a model that just answered 429/402/a plan
    // refusal leaves the selector until its cooldown window ends.
    hideUnavailable: config.hideUnavailable !== false,
    rateLimitCooldownMs: positiveIntOr(config.rateLimitCooldownMs),
    // Extra request headers (merged last): account session token, observability
    // header, or a different client identity. `0`/false disables the idle timeout.
    headers: headersOr(config.headers),
    streamIdleTimeoutMs: config.streamIdleTimeoutMs === false
      ? 0
      : positiveIntOr(config.streamIdleTimeoutMs),
    sessionIdMode: config.sessionIdMode,
    userAgent: typeof config.userAgent === 'string' ? config.userAgent : undefined,
    fallbackModels: modelMapOr(config.fallbackModels),
    fallbackBaseURL: stringOr(config.fallbackBaseURL, undefined),
  }
  const rawChannels = Array.isArray(config.channels) && config.channels.length > 0
    ? config.channels
    : [undefined]
  return rawChannels.map((channel, index) => {
    if (channel === null || channel === undefined) {
      return { ...shared, modelsDevProviderKeys: undefined }
    }
    if (typeof channel !== 'object') return { ...shared, modelsDevProviderKeys: undefined }
    const override = (key) => (channel[key] === undefined ? shared[key] : channel[key])
    return {
      enabled: override('enabled'),
      route: stringOr(channel.route, `${DEFAULT_FREE_ROUTE}-${index + 1}`),
      displayName: stringOr(channel.displayName, index === 0 ? shared.displayName : `${shared.displayName} ${index + 1}`),
      baseURL: stringOr(channel.baseURL, shared.baseURL),
      apiKeyEnv: override('apiKeyEnv'),
      anonymous: channel.anonymous === undefined ? shared.anonymous : channel.anonymous === true,
      includeAll: channel.includeAll === undefined ? shared.includeAll : channel.includeAll === true,
      models: Array.isArray(channel.models) ? channel.models : shared.models,
      modelsDevURL: channel.modelsDevURL === false
        ? false
        : stringOr(channel.modelsDevURL, shared.modelsDevURL),
      excludeModels: Array.isArray(channel.excludeModels)
        ? channel.excludeModels.map(String)
        : shared.excludeModels,
      // Metadata sections this channel reads, most specific first. A Zen-only
      // channel wants ['opencode'] rather than the Go-first default.
      modelsDevProviderKeys: Array.isArray(channel.modelsDevProviderKeys)
        ? channel.modelsDevProviderKeys.map(String)
        : undefined,
      toolGate: channel.toolGate === undefined ? shared.toolGate : channel.toolGate !== false,
      hideUnavailable: channel.hideUnavailable === undefined
        ? shared.hideUnavailable
        : channel.hideUnavailable !== false,
      rateLimitCooldownMs: channel.rateLimitCooldownMs === undefined
        ? shared.rateLimitCooldownMs
        : positiveIntOr(channel.rateLimitCooldownMs),
      headers: headersOr(channel.headers) ?? shared.headers,
      streamIdleTimeoutMs: channel.streamIdleTimeoutMs === undefined
        ? shared.streamIdleTimeoutMs
        : channel.streamIdleTimeoutMs === false
          ? 0
          : positiveIntOr(channel.streamIdleTimeoutMs),
      sessionIdMode: override('sessionIdMode'),
      userAgent: typeof channel.userAgent === 'string' ? channel.userAgent : shared.userAgent,
      fallbackModels: channel.fallbackModels === undefined
        ? shared.fallbackModels
        : modelMapOr(channel.fallbackModels),
      fallbackBaseURL: stringOr(channel.fallbackBaseURL, shared.fallbackBaseURL),
    }
  })
}

/** Fire-and-forget append of one debug record; failures only log a warning. */
function recordDebug(ctx, file, entry) {
  appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8').catch((error) => {
    ctx.logger.warn('[opencode-go-session-header] debugFile write failed: %s', error?.message ?? String(error))
  })
}

/** Derive the opaque header value for one DSH session id. */
export function headerValueFor(sessionId, mode, table) {
  const raw = String(sessionId)
  if (raw.length === 0) return undefined
  if (mode !== 'uuid') return raw
  let value = table.get(raw)
  if (value === undefined) {
    value = randomUUID()
    table.set(raw, value)
  }
  return value
}

/**
 * Wrap a downstream async iterable so every pull executes inside an
 * AsyncLocalStorage store. Async generators and the promises they create
 * inherit the store as long as the generator body is driven from a pull made
 * inside `als.run`, which is exactly what this wrapper does per `next()`.
 */
export function withStore(iterable, store, als, observe) {
  const iterator = typeof iterable[Symbol.asyncIterator] === 'function'
    ? iterable[Symbol.asyncIterator]()
    : iterable
  // Capture the store context once and reuse a bound pull. This avoids one
  // extra async-function Promise plus an ALS.run wrapper on every streamed
  // chunk while keeping every downstream pull inside the same store.
  const boundNext = typeof AsyncLocalStorage.bind === 'function'
    ? als.run(store, () => AsyncLocalStorage.bind(iterator.next.bind(iterator)))
    : undefined
  return {
    [Symbol.asyncIterator]() {
      return this
    },
    next() {
      let pending
      try {
        pending = boundNext !== undefined ? boundNext() : als.run(store, () => iterator.next())
      } catch (error) {
        return Promise.reject(error)
      }
      return pending.then((result) => {
        if (!result.done && typeof observe === 'function') {
          try { observe(result.value) } catch { /* observers never fail a stream */ }
        }
        return result
      })
    },
    async return(value) {
      if (typeof iterator.return === 'function') {
        try {
          return await iterator.return(value)
        } catch {
          // The downstream stream may already be torn down; treat as done.
        }
      }
      return { done: true, value }
    },
    async throw(error) {
      if (typeof iterator.throw === 'function') {
        return als.run(store, () => iterator.throw(error))
      }
      throw error
    },
  }
}

/** True when the outgoing request already carries the session header. */
function hasSessionHeader(input, init) {
  const source = init?.headers
    ?? (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined)
  if (source === undefined) return false
  try {
    return new Headers(source).has(SESSION_HEADER)
  } catch {
    return false
  }
}

/**
 * Build a patched fetch that injects the header while a store is active.
 * Header precedence mirrors native fetch: when `init.headers` is present it
 * wins; otherwise a Request's own headers are the base.
 */
export function patchFetch(original, als, pool) {
  return function patchedFetch(input, init) {
    const state = als.getStore()
    if (state === undefined) return original.apply(this, arguments)
    const wantsPool = state.pool === true && pool !== undefined
    if (!wantsPool) {
      if (state.value === undefined || hasSessionHeader(input, init)) {
        return original.apply(this, arguments)
      }
      const headers = new Headers(
        init?.headers
          ?? (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined),
      )
      headers.set(SESSION_HEADER, state.value)
      return original.call(this, input, { ...init, headers })
    }
    const headers = new Headers(
      init?.headers
        ?? (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined),
    )
    if (state.value !== undefined && !headers.has(SESSION_HEADER)) {
      headers.set(SESSION_HEADER, state.value)
    }
    return fetchWithPool(original, pool, input, init, headers, {
      sessionKey: state.sessionKey,
      receiver: this,
      onAccount(account) {
        state.account = account
        state.accountFailureMarked = false
      },
      onAccountFailure() {
        state.accountFailureMarked = true
      },
    })
  }
}

/**
 * Bridge the mounted attachment service for the adapter's image input path.
 * Returns undefined when the profile has no attachment service; the adapter then
 * rejects image requests explicitly instead of silently dropping them.
 */
function makeReadImage(ctx) {
  let attachments
  try {
    attachments = typeof ctx.get === 'function' ? ctx.get('attachments') : undefined
  } catch {
    attachments = undefined
  }
  if (attachments === undefined || attachments === null || typeof attachments.readImage !== 'function') {
    return undefined
  }
  return async (ref) => {
    const stored = await attachments.readImage(ref)
    if (stored === undefined || stored === null || stored.data === undefined) return undefined
    const mediaType = stored.ref?.mediaType ?? ref?.mediaType
    return { data: stored.data, mediaType }
  }
}

/**
 * Resolve one credential reference on every request: credentials service
 * (hot rotation) -> process environment.
 */
async function resolveCredential(ctx, ref) {
  try {
    const credentials = typeof ctx.get === 'function' ? ctx.get('credentials') : undefined
    if (credentials !== undefined && credentials !== null && typeof credentials.resolve === 'function') {
      const resolved = await credentials.resolve(ref)
      const value = typeof resolved === 'string' ? resolved : resolved?.value
      if (typeof value === 'string' && value.length > 0) return value
    }
  } catch (error) {
    ctx.logger.warn(
      '[opencode-go-session-header] credential resolution via the credentials service failed: %s',
      error?.message ?? String(error),
    )
  }
  const fromEnv = process.env[ref]
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  return undefined
}

/**
 * Resolve the provider API key on every request:
 * credentials service (hot rotation) -> process environment -> anonymous `public`.
 */
function makeApiKeyResolver(ctx, freeConfig) {
  return async () => {
    if (freeConfig.apiKeyEnv !== undefined) {
      const value = await resolveCredential(ctx, freeConfig.apiKeyEnv)
      if (value !== undefined) return value
    }
    if (freeConfig.anonymous) return 'public'
    return undefined
  }
}

/** True when a registration failure is the recoverable "route already taken" conflict. */
function isDuplicateAdapterError(error) {
  const code = error?.code ?? error?.failure?.code
  return code === 'DUPLICATE_ADAPTER'
}

/**
 * Register one built-in free-model provider route.
 *
 * Registration failures (including a route already owned by another adapter) are
 * reported and skipped: injecting the session header must keep working even when
 * the provider route is unavailable.
 */
function registerFreeProvider(ctx, freeConfig, pool) {
  if (!freeConfig.enabled) {
    ctx.logger.info(
      '[opencode-go-session-header] built-in free-model provider "%s" disabled',
      freeConfig.route,
    )
    return
  }
  const llm = ctx.llm
  if (llm === undefined || llm === null || typeof llm.registerAdapter !== 'function') {
    ctx.logger.warn(
      '[opencode-go-session-header] llm service is unavailable; skipping the built-in free-model provider "%s"',
      freeConfig.route,
    )
    return
  }

  const adapter = createOpenCodeFreeAdapter({
    provider: freeConfig.route,
    displayName: freeConfig.displayName,
    baseURL: freeConfig.baseURL,
    anonymous: freeConfig.anonymous,
    includeAll: freeConfig.includeAll,
    models: freeConfig.models,
    modelsDevURL: freeConfig.modelsDevURL,
    modelsDevProviderKeys: freeConfig.modelsDevProviderKeys,
    excludeModels: freeConfig.excludeModels,
    toolGate: freeConfig.toolGate,
    hideUnavailable: freeConfig.hideUnavailable,
    rateLimitCooldownMs: freeConfig.rateLimitCooldownMs,
    headers: freeConfig.headers,
    streamIdleTimeoutMs: freeConfig.streamIdleTimeoutMs,
    sessionIdMode: freeConfig.sessionIdMode,
    userAgent: freeConfig.userAgent,
    getApiKey: makeApiKeyResolver(ctx, freeConfig),
    getFallbackApiKey: freeConfig.apiKeyEnv === undefined
      ? undefined
      : () => resolveCredential(ctx, freeConfig.apiKeyEnv),
    fallbackModels: freeConfig.fallbackModels,
    fallbackBaseURL: freeConfig.fallbackBaseURL,
    fallbackPool: pool,
    pool: pool !== undefined && freeConfig.anonymous !== true && pool.handles(freeConfig.route)
      ? pool
      : undefined,
    readImage: makeReadImage(ctx),
    logger: ctx.logger,
  })

  ctx.effect(() => {
    let registration
    try {
      registration = llm.registerAdapter([freeConfig.route], adapter)
    } catch (error) {
      if (isDuplicateAdapterError(error)) {
        ctx.logger.warn(
          '[opencode-go-session-header] provider route "%s" is already registered; '
          + 'skipping the built-in free-model provider',
          freeConfig.route,
        )
      } else {
        ctx.logger.warn(
          '[opencode-go-session-header] built-in free-model provider "%s" could not be registered: %s',
          freeConfig.route,
          error?.message ?? String(error),
        )
      }
      return () => {}
    }
    ctx.logger.info(
      '[opencode-go-session-header] registered free-model provider "%s" (%s) at %s',
      freeConfig.route,
      freeConfig.displayName,
      freeConfig.baseURL,
    )
    // Refresh the upstream catalog in the background so a long-running DSH
    // process does not serve a stale free-model list to the selector.
    const warmTimer = setInterval(() => {
      adapter.listModels(freeConfig.route).catch((error) => {
        ctx.logger.warn(
          '[opencode-go-session-header] background catalog refresh for "%s" failed: %s',
          freeConfig.route,
          error?.message ?? String(error),
        )
      })
    }, 5 * 60_000)
    warmTimer.unref?.()
    return () => {
      clearInterval(warmTimer)
      try {
        registration?.()
      } catch (error) {
        ctx.logger.warn(
          '[opencode-go-session-header] releasing the free-model provider failed: %s',
          error?.message ?? String(error),
        )
      }
    }
  }, 'opencode-go-session-header.free-provider')
}

/**
 * Register the human `/opencode-pool` status command. It is optional and kept
 * outside the plugin's `inject` list so a profile without the command service
 * still gets model traffic. Output contains only account ids, credential refs
 * and quota facts, never key material.
 */
function registerPoolCommand(ctx, pool) {
  if (pool === undefined) return
  const commands = typeof ctx.get === 'function' ? ctx.get('commands') : undefined
  if (commands === undefined || commands === null || typeof commands.register !== 'function') return
  ctx.effect(() => commands.register({
    name: 'opencode-pool',
    description: '查看 OpenCode Go 账号池的密钥状态、冷却和滚动/周/月用量',
    input: { hint: '[refresh]' },
    async handler({ rawInput = '' } = {}) {
      const argument = String(rawInput).trim().toLowerCase()
      if (argument !== '' && argument !== 'refresh' && argument !== '--refresh' && argument !== '-r') {
        return { kind: 'error', text: '用法：/opencode-pool [refresh]' }
      }
      try {
        await pool.refresh(argument !== '')
        return { kind: 'success', text: formatPoolStatus(pool.snapshot()) }
      } catch (error) {
        return { kind: 'error', text: `读取 OpenCode 账号池状态失败：${error?.message ?? String(error)}` }
      }
    },
  }), 'opencode-go-session-header.pool-command')
}

export function apply(ctx, config) {
  const { providers, mode, debug, debugFile } = resolveConfig(config)
  // Each channel registers its own route; an empty/undefined `channels` keeps
  // the single-route behavior the config always had.
  const freeChannels = resolveFreeChannels(config)
  const als = new AsyncLocalStorage()
  const uuidBySession = new Map()
  const originalFetch = globalThis.fetch
  const pool = createOpenCodeGoPool(config?.pool, {
    getSecret: (ref) => resolveCredential(ctx, ref),
    ...(typeof originalFetch === 'function' ? { fetchImpl: (...args) => originalFetch(...args) } : {}),
    logger: ctx.logger,
  })
  if (pool !== undefined) {
    const summary = pool.snapshot()
    ctx.logger.info(
      '[opencode-go-pool] active for providers [%s]: %d account(s), strategy %s, stickySessions %s, usageProbe %s',
      summary.providers.join(', '),
      summary.accounts.length,
      summary.strategy,
      summary.stickySessions,
      summary.usageProbe === undefined ? 'off' : 'on',
    )
    // Warm and refresh usage on a timer so the model-request hot path never
    // waits for the usage endpoint. The effect stops the timer on unload/HMR.
    ctx.effect(() => pool.startAutoRefresh(), 'opencode-go-session-header.pool-auto-refresh')
  }
  const modelSyncConfig = resolveModelSyncConfig(config?.modelSync)
  if (modelSyncConfig !== undefined) {
    if (typeof originalFetch !== 'function') {
      ctx.logger.warn('[opencode-go-session-header] model sync skipped: globalThis.fetch is unavailable')
    } else {
      ctx.effect(() => {
        let stopped = false
        let timer
        const run = async () => {
          if (stopped) return
          try {
            const result = await outsideHmrContext(ctx, () => syncOpenCodeModels({
              modelSync: config?.modelSync,
              configEditor: typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined,
              fetchImpl: (...args) => originalFetch(...args),
              getSecret: (ref) => resolveCredential(ctx, ref),
              logger: ctx.logger,
            }))
            if (result.status === 'unchanged') {
              ctx.logger.info(
                '[opencode-go-session-header] model sync: %d OpenCode Go model(s) already up to date',
                result.count,
              )
            }
          } catch (error) {
            ctx.logger.warn(
              '[opencode-go-session-header] model sync failed: %s',
              error?.message ?? String(error),
            )
          }
          if (stopped) return
          timer = setTimeout(run, modelSyncConfig.intervalMs)
          timer.unref?.()
        }
        timer = setTimeout(run, 1_500)
        timer.unref?.()
        return () => {
          stopped = true
          clearTimeout(timer)
        }
      }, 'opencode-go-session-header.model-sync')
    }
  }
  // Built-in free routes own their credential choice: the Go lane uses the
  // pool inside the adapter, while the anonymous Zen lane must never be pooled.
  const builtinFreeRoutes = new Set(
    freeChannels.filter((channel) => channel.enabled).map((channel) => channel.route),
  )

  if (typeof originalFetch !== 'function') {
    ctx.logger.warn('[opencode-go-session-header] globalThis.fetch is unavailable; cannot inject x-opencode-session')
  } else {
    const patched = patchFetch(originalFetch, als, pool)

    ctx.effect(() => {
      globalThis.fetch = patched
      ctx.logger.info(
        '[opencode-go-session-header] active for providers [%s] with mode %s',
        [...providers].join(', '),
        mode,
      )
      return () => {
        if (globalThis.fetch === patched) globalThis.fetch = originalFetch
      }
    }, 'opencode-go-session-header.fetch-patch')
  }

  ctx.on('llm/stream', (options, next) => {
    if (options === undefined || options === null || typeof options !== 'object') return next()
    const provider = String(options.provider)
    const injectHeader = providers.has(provider)
    // Built-in free routes that draw from the pool do so inside their adapter:
    // its request is already authenticated for the chosen account, so the fetch
    // bridge must not select a second account for it.
    const usePool = pool !== undefined && pool.handles(provider) && !builtinFreeRoutes.has(provider)
    if (!injectHeader && !usePool) return next()
    const sessionId = options.sessionId
    const value = injectHeader && sessionId !== undefined && sessionId !== null
      ? headerValueFor(sessionId, mode, uuidBySession)
      : undefined
    if (value === undefined && !usePool) return next()

    // Reaching the adapter is the only way the actual HTTP request happens;
    // `next()` returns the downstream (lazy) stream. Call it exactly once,
    // then drive its iterator from inside the store.
    let downstream
    try {
      downstream = next()
    } catch (error) {
      // Let the caller handle an adapter dispatch failure as it normally would.
      throw error
    }
    if (downstream === undefined || downstream === null) return downstream
    if (typeof downstream[Symbol.asyncIterator] !== 'function') return downstream

    if (value !== undefined && (debug || debugFile !== undefined)) {
      const entry = {
        ts: new Date().toISOString(),
        provider: options.provider,
        model: options.model,
        session: String(sessionId),
        header: SESSION_HEADER,
        value,
      }
      if (debugFile !== undefined) recordDebug(ctx, debugFile, entry)
      if (debug) {
        ctx.logger.info(
          '[opencode-go-session-header] streaming provider "%s" with %s=%s',
          options.provider,
          SESSION_HEADER,
          value,
        )
      }
    }
    const rawSession = sessionId === undefined || sessionId === null ? '' : String(sessionId)
    const state = {
      value,
      pool: usePool,
      sessionKey: rawSession.length > 0 ? rawSession : undefined,
      account: undefined,
      accountFailureMarked: false,
    }
    const observe = usePool
      ? (chunk) => {
          if (chunk === null || typeof chunk !== 'object' || chunk.type !== 'finish') return
          const reason = chunk.reason
          if (reason?.kind !== 'error' || state.account === undefined || state.accountFailureMarked) return
          const failure = reason.failure
          const code = failure?.code
          if (code !== 'RATE_LIMIT' && code !== 'QUOTA' && code !== 'AUTH') return
          if (pool.markFailure(state.account.index, code, failure?.providerRetryAfterMs)) {
            state.accountFailureMarked = true
          }
        }
      : undefined
    return withStore(downstream, state, als, observe)
  }, { prepend: true })

  for (const freeConfig of freeChannels) {
    registerFreeProvider(ctx, freeConfig, pool)
  }
  registerPoolCommand(ctx, pool)
  // Optional management UI API: mounted only when this profile serves the Web
  // client; headless profiles keep running without it.
  registerAdminRoutes(ctx, { pool, config: config ?? {} })
}

export default { name, inject, apply }
