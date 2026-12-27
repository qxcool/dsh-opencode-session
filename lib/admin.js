// Browser-facing administration API for the OpenCode Go account pool.
//
// The Web client is a separate Cordis plugin (client.js) and this package is
// plain ESM JavaScript without the Typert build pipeline, so the management
// page talks to the Host through same-origin, loopback-fenced HTTP routes
// under `/api/dsh-opencode-session`. Routes exist only while this plugin and
// its optional `webServer` service are mounted.
//
// Nothing here ever returns a resolved secret: accounts expose credential
// metadata from `credentials.describe()` (configured / source / masked
// preview) and the pool's secret-free `snapshot()`. Key writes go straight
// to DSH's credential store and are never stored in plugin configuration.

import {
  DEFAULT_AUTH_COOLDOWN_MS,
  DEFAULT_POOL_PROVIDERS,
  DEFAULT_QUOTA_COOLDOWN_MS,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  DEFAULT_USAGE_INTERVAL_MS,
  DEFAULT_USAGE_THRESHOLD_PERCENT,
  DEFAULT_USAGE_TIMEOUT_MS,
  DEFAULT_USAGE_URL,
  normalizeAccounts,
} from './pool.js'

export const ADMIN_API_PREFIX = '/api/dsh-opencode-session'

const MAX_BODY_BYTES = 32 * 1024
const MAX_CREDENTIAL_CHARS = 8192
const CREDENTIAL_REF = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const ACCOUNT_ID = /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,31}$/u
const VISIBLE_KEY = /^[\x21-\x7E]+$/
const MIN_COOLDOWN_MS = 60_000
const MAX_COOLDOWN_MS = 24 * 60 * 60_000
const MIN_PROBE_INTERVAL_MS = 5_000
const MAX_PROBE_INTERVAL_MS = 24 * 60 * 60_000
const MIN_PROBE_TIMEOUT_MS = 500
const MAX_PROBE_TIMEOUT_MS = 60_000

/** One rejected management request; the route layer maps it to a JSON error. */
export class AdminError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.name = 'AdminError'
    this.code = code
    this.status = status
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function safeInt(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function cloneConfig(value) {
  if (Array.isArray(value)) return value.map(cloneConfig)
  if (isPlainObject(value)) {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) out[key] = cloneConfig(item)
    }
    return out
  }
  return value
}

function accountIdOf(entry) {
  if (typeof entry === 'string') return nonEmptyString(entry)
  if (!isPlainObject(entry)) return undefined
  return nonEmptyString(entry.id) ?? nonEmptyString(entry.apiKeyEnv)
}

/**
 * Run work outside HMR's reload transaction. A profile write from inside the
 * HMR transaction is rejected as nested; the tracker is not public API, so
 * feature-detect and fall back to calling directly.
 */
export function outsideHmrContext(ctx, fn) {
  const hmr = typeof ctx?.get === 'function' ? ctx.get('hmr') : undefined
  const executing = hmr?.executing
  return typeof executing?.exit === 'function' ? executing.exit(fn) : fn()
}

function validateAccountId(value) {
  const id = typeof value === 'string' ? value.trim() : ''
  if (id.length === 0 || !ACCOUNT_ID.test(id)) {
    throw new AdminError('INVALID_ACCOUNT_ID', 'Account id must be 1-32 letters, digits, dots, underscores or hyphens.')
  }
  return id
}

function validateCredentialRef(value) {
  const ref = typeof value === 'string' ? value.trim() : ''
  if (!CREDENTIAL_REF.test(ref)) {
    throw new AdminError('INVALID_CREDENTIAL_REF', 'Credential reference must be a shell-style variable name.')
  }
  return ref
}

function validateCredentialValue(value) {
  if (typeof value !== 'string') {
    throw new AdminError('INVALID_CREDENTIAL_VALUE', 'The API key must be a non-empty string.')
  }
  const secret = value.trim()
  if (secret.length === 0 || secret.length > MAX_CREDENTIAL_CHARS || !VISIBLE_KEY.test(secret)) {
    throw new AdminError('INVALID_CREDENTIAL_VALUE', 'The API key is empty or contains characters that cannot be sent in an HTTP header.')
  }
  return secret
}

function requireIntegerInRange(value, min, max, code) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new AdminError(code, `Value must be an integer between ${min} and ${max}.`)
  }
  return value
}

function rawSettings(rawConfig) {
  const rawPool = isPlainObject(rawConfig?.pool) ? rawConfig.pool : undefined
  const probeRaw = rawPool?.usageProbe
  const probe = {
    enabled: false,
    url: DEFAULT_USAGE_URL,
    intervalMs: DEFAULT_USAGE_INTERVAL_MS,
    thresholdPercent: DEFAULT_USAGE_THRESHOLD_PERCENT,
    timeoutMs: DEFAULT_USAGE_TIMEOUT_MS,
  }
  if (probeRaw === true) {
    probe.enabled = true
  } else if (isPlainObject(probeRaw)) {
    probe.enabled = probeRaw.enabled !== false
    const url = nonEmptyString(probeRaw.url)
    if (url !== undefined) probe.url = url
    probe.intervalMs = safeInt(probeRaw.intervalMs, probe.intervalMs)
    if (typeof probeRaw.thresholdPercent === 'number' && Number.isFinite(probeRaw.thresholdPercent)
      && probeRaw.thresholdPercent > 0 && probeRaw.thresholdPercent <= 100) {
      probe.thresholdPercent = probeRaw.thresholdPercent
    }
    probe.timeoutMs = safeInt(probeRaw.timeoutMs, probe.timeoutMs)
  }
  return {
    poolConfigured: rawPool !== undefined,
    poolEnabled: rawPool !== undefined && rawPool.enabled !== false,
    strategy: rawPool?.strategy === 'fill-first' ? 'fill-first' : 'round-robin',
    stickySessions: rawPool?.stickySessions !== false,
    providers: Array.isArray(rawPool?.providers)
      ? rawPool.providers.map((value) => String(value)).filter((value) => value.length > 0)
      : [...DEFAULT_POOL_PROVIDERS],
    cooldowns: {
      rateLimitCooldownMs: safeInt(rawPool?.rateLimitCooldownMs, DEFAULT_RATE_LIMIT_COOLDOWN_MS),
      quotaCooldownMs: safeInt(rawPool?.quotaCooldownMs, DEFAULT_QUOTA_COOLDOWN_MS),
      authCooldownMs: safeInt(rawPool?.authCooldownMs, DEFAULT_AUTH_COOLDOWN_MS),
    },
    usageProbe: probe,
    accounts: normalizeAccounts(rawPool?.accounts),
  }
}

async function describeCredential(credentials, ref, env) {
  if (credentials !== undefined && credentials !== null && typeof credentials.describe === 'function') {
    try {
      const info = await credentials.describe(ref)
      return {
        configured: info?.configured === true,
        source: typeof info?.source === 'string' ? info.source : undefined,
        writable: info?.writable === true,
        ...(typeof info?.masked === 'string' && info.masked.length > 0 ? { masked: info.masked } : {}),
      }
    } catch (error) {
      return {
        configured: false,
        writable: false,
        error: error?.message ?? String(error),
      }
    }
  }
  const fromEnv = env?.[ref]
  const configured = typeof fromEnv === 'string' && fromEnv.length > 0
  return {
    configured,
    source: configured ? 'env' : undefined,
    writable: false,
  }
}

function credentialServiceUsable(credentials) {
  return credentials !== undefined && credentials !== null
    && typeof credentials.set === 'function' && typeof credentials.unset === 'function'
}

function credentialWriteError(error) {
  if (error?.code === 'FILE_LOCK_TIMEOUT') {
    return new AdminError(
      'CREDENTIAL_STORE_BUSY',
      'The DSH credential store is busy: another writer holds its lock. Retry shortly; if it keeps failing, a leftover credential lock from an interrupted process may need to be removed.',
      503,
    )
  }
  return new AdminError('CREDENTIAL_WRITE_FAILED', error?.message ?? String(error), 500)
}

function applyPoolSettings(current, input) {
  if (!isPlainObject(input)) {
    throw new AdminError('INVALID_SETTINGS', 'Settings payload is required.')
  }
  if (typeof input.poolEnabled !== 'boolean') {
    throw new AdminError('INVALID_SETTINGS', 'poolEnabled must be a boolean.')
  }
  if (input.strategy !== 'round-robin' && input.strategy !== 'fill-first') {
    throw new AdminError('INVALID_SETTINGS', 'strategy must be round-robin or fill-first.')
  }
  if (typeof input.stickySessions !== 'boolean') {
    throw new AdminError('INVALID_SETTINGS', 'stickySessions must be a boolean.')
  }
  if (!isPlainObject(input.usageProbe) || typeof input.usageProbe.enabled !== 'boolean') {
    throw new AdminError('INVALID_SETTINGS', 'usageProbe settings are required.')
  }
  const probeInput = input.usageProbe
  const probeIntervalMs = requireIntegerInRange(
    probeInput.intervalMs, MIN_PROBE_INTERVAL_MS, MAX_PROBE_INTERVAL_MS, 'INVALID_PROBE_INTERVAL',
  )
  const probeThreshold = probeInput.thresholdPercent
  if (!Number.isSafeInteger(probeThreshold) || probeThreshold < 1 || probeThreshold > 100) {
    throw new AdminError('INVALID_PROBE_THRESHOLD', 'thresholdPercent must be an integer between 1 and 100.')
  }
  const probeTimeoutMs = requireIntegerInRange(
    probeInput.timeoutMs, MIN_PROBE_TIMEOUT_MS, MAX_PROBE_TIMEOUT_MS, 'INVALID_PROBE_TIMEOUT',
  )
  if (!isPlainObject(input.cooldowns)) {
    throw new AdminError('INVALID_SETTINGS', 'Cooldown settings are required.')
  }
  const rateLimitCooldownMs = requireIntegerInRange(
    input.cooldowns.rateLimitCooldownMs, MIN_COOLDOWN_MS, MAX_COOLDOWN_MS, 'INVALID_COOLDOWN',
  )
  const quotaCooldownMs = requireIntegerInRange(
    input.cooldowns.quotaCooldownMs, MIN_COOLDOWN_MS, MAX_COOLDOWN_MS, 'INVALID_COOLDOWN',
  )
  const authCooldownMs = requireIntegerInRange(
    input.cooldowns.authCooldownMs, MIN_COOLDOWN_MS, MAX_COOLDOWN_MS, 'INVALID_COOLDOWN',
  )

  const pool = isPlainObject(current.pool) ? cloneConfig(current.pool) : {}
  const existingProbe = isPlainObject(pool.usageProbe) ? pool.usageProbe : {}
  const nextPool = {
    ...pool,
    enabled: input.poolEnabled,
    strategy: input.strategy,
    stickySessions: input.stickySessions,
    usageProbe: {
      ...existingProbe,
      enabled: probeInput.enabled,
      url: nonEmptyString(existingProbe.url) ?? DEFAULT_USAGE_URL,
      intervalMs: probeIntervalMs,
      thresholdPercent: probeThreshold,
      timeoutMs: probeTimeoutMs,
    },
    rateLimitCooldownMs,
    quotaCooldownMs,
    authCooldownMs,
  }
  if (!Array.isArray(nextPool.accounts)) nextPool.accounts = []
  if (!Array.isArray(nextPool.providers) || nextPool.providers.length === 0) {
    nextPool.providers = [...DEFAULT_POOL_PROVIDERS]
  }
  current.pool = nextPool
  return current
}

function applyAddAccount(current, input) {
  const id = validateAccountId(input.id)
  const apiKeyEnv = validateCredentialRef(input.apiKeyEnv)
  if (isPlainObject(current.pool)) {
    current.pool = cloneConfig(current.pool)
  } else {
    current.pool = {
      enabled: true,
      providers: [...DEFAULT_POOL_PROVIDERS],
      accounts: [],
    }
  }
  const pool = current.pool
  if (!Array.isArray(pool.accounts)) pool.accounts = []
  const existing = normalizeAccounts(pool.accounts)
  if (existing.some((account) => account.id === id)) {
    throw new AdminError('ACCOUNT_ID_EXISTS', `Account "${id}" already exists.`, 409)
  }
  if (existing.some((account) => account.apiKeyEnv === apiKeyEnv)) {
    throw new AdminError('CREDENTIAL_REF_EXISTS', `Credential reference "${apiKeyEnv}" is already assigned to another account.`, 409)
  }
  pool.accounts.push({ id, apiKeyEnv })
  if (!Array.isArray(pool.providers) || pool.providers.length === 0) {
    pool.providers = [...DEFAULT_POOL_PROVIDERS]
  }
  return current
}

function applyRemoveAccount(current, input) {
  const id = validateAccountId(input.id)
  if (!isPlainObject(current.pool)) {
    throw new AdminError('ACCOUNT_NOT_FOUND', `Account "${id}" was not found.`, 404)
  }
  const pool = cloneConfig(current.pool)
  const rawAccounts = Array.isArray(pool.accounts) ? pool.accounts : []
  const target = normalizeAccounts(rawAccounts).find((account) => account.id === id)
  if (target === undefined) {
    throw new AdminError('ACCOUNT_NOT_FOUND', `Account "${id}" was not found.`, 404)
  }
  pool.accounts = rawAccounts.filter((entry) => accountIdOf(entry) !== id)
  current.pool = pool
  return {
    config: current,
    removed: target,
    remainingReferences: new Set(normalizeAccounts(pool.accounts).map((account) => account.apiKeyEnv)),
  }
}

/**
 * Build the management operations over injected services. Kept free of HTTP
 * so the same operations can be unit-tested with in-memory fakes.
 *
 * @param {object} deps
 * @param {() => object|undefined} deps.getPool - active pool, when configured
 * @param {() => object} deps.getConfig - raw plugin config of this activation
 * @param {() => object|undefined} deps.getCredentials - DSH credentials service
 * @param {() => object|undefined} [deps.getEditor] - DSH config editor
 * @param {object} [deps.entry] - this row's Loader entry
 * @param {(fn: () => Promise<any>) => Promise<any>} [deps.outsideHmr] - HMR escape
 * @param {object} [deps.env] - environment fallback when no credentials service exists
 * @param {() => number} [deps.now] - clock
 * @param {{warn?: Function}} [deps.logger] - logger (never given key material)
 */
export function createAdminService(deps) {
  const env = deps.env ?? process.env
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const logWarning = (message) => {
    try { deps.logger?.warn?.(message) } catch { /* diagnostics never fail a request */ }
  }

  function canEditConfig() {
    const editor = typeof deps.getEditor === 'function' ? deps.getEditor() : undefined
    return Boolean(deps.entry && editor !== undefined && editor !== null && typeof editor.edit === 'function')
  }

  async function applyConfigEdit(mutator) {
    const editor = typeof deps.getEditor === 'function' ? deps.getEditor() : undefined
    if (!deps.entry || editor === undefined || editor === null || typeof editor.edit !== 'function') {
      throw new AdminError('CONFIG_UNAVAILABLE', 'Configuration cannot be saved in this profile.', 409)
    }
    const run = () => editor.edit(deps.entry, (current) => mutator(cloneConfig(current ?? {})))
    try {
      await (typeof deps.outsideHmr === 'function' ? deps.outsideHmr(run) : run())
    } catch (error) {
      if (error instanceof AdminError) throw error
      throw new AdminError('CONFIG_SAVE_FAILED', error?.message ?? String(error), 409)
    }
  }

  async function overview(options = {}) {
    const pool = deps.getPool()
    const refresh = options.refresh === true
    let refreshError
    if (pool !== undefined && options.skipRefresh !== true) {
      try {
        await pool.refresh(refresh)
      } catch (error) {
        refreshError = error?.message ?? String(error)
        logWarning(`[opencode-go-pool-admin] pool refresh failed: ${refreshError}`)
      }
    }
    const raw = rawSettings(deps.getConfig())
    const credentials = typeof deps.getCredentials === 'function' ? deps.getCredentials() : undefined
    const infos = new Map()
    for (const account of raw.accounts) {
      if (infos.has(account.apiKeyEnv)) continue
      infos.set(account.apiKeyEnv, await describeCredential(credentials, account.apiKeyEnv, env))
    }
    const snapshot = pool?.snapshot()
    const snapshotAccounts = new Map((snapshot?.accounts ?? []).map((account) => [account.id, account]))
    const accounts = raw.accounts.map((account) => {
      const snap = snapshotAccounts.get(account.id)
      const credential = infos.get(account.apiKeyEnv) ?? { configured: false, writable: false }
      const configured = credential.error === undefined
        ? credential.configured === true
        : snap?.configured === true
      const item = {
        id: account.id,
        apiKeyEnv: account.apiKeyEnv,
        configured,
        credential,
        cooling: snap?.cooling === true,
        attempts: Number.isFinite(snap?.attempts) ? snap.attempts : 0,
        successes: Number.isFinite(snap?.successes) ? snap.successes : 0,
        failures: Number.isFinite(snap?.failures) ? snap.failures : 0,
      }
      for (const key of ['cooldownUntil', 'cooldownCode', 'lastUsedAt', 'lastFailureCode', 'usage', 'usageCheckedAt', 'usageErrorAt']) {
        if (snap?.[key] !== undefined) item[key] = snap[key]
      }
      return item
    })
    const result = {
      now: now(),
      pool: {
        active: pool !== undefined,
        enabled: raw.poolEnabled,
        configured: raw.poolConfigured,
        strategy: raw.strategy,
        stickySessions: raw.stickySessions,
        providers: raw.providers,
        usageProbe: pool !== undefined && snapshot?.usageProbe !== undefined ? snapshot.usageProbe : undefined,
      },
      settings: {
        poolEnabled: raw.poolEnabled,
        strategy: raw.strategy,
        stickySessions: raw.stickySessions,
        usageProbe: raw.usageProbe,
        cooldowns: raw.cooldowns,
      },
      accounts,
      capabilities: {
        canEditConfig: canEditConfig(),
        canManageCredentials: credentialServiceUsable(credentials),
      },
    }
    if (refreshError !== undefined) result.refreshError = refreshError
    return result
  }

  async function refresh() {
    const pool = deps.getPool()
    if (pool === undefined) {
      throw new AdminError('POOL_INACTIVE', 'The account pool is not active.', 409)
    }
    return overview({ refresh: true })
  }

  async function changeCredential(body) {
    if (!isPlainObject(body)) throw new AdminError('INVALID_REQUEST', 'Request body is required.')
    const action = body.action === 'set' || body.action === 'unset' ? body.action : undefined
    if (action === undefined) throw new AdminError('INVALID_ACTION', 'action must be set or unset.')
    const ref = validateCredentialRef(body.apiKeyEnv ?? body.ref)
    const raw = rawSettings(deps.getConfig())
    if (!raw.accounts.some((account) => account.apiKeyEnv === ref)) {
      throw new AdminError('UNKNOWN_CREDENTIAL_REF', 'That credential reference is not assigned to a configured pool account.', 404)
    }
    const credentials = typeof deps.getCredentials === 'function' ? deps.getCredentials() : undefined
    if (!credentialServiceUsable(credentials)) {
      throw new AdminError('CREDENTIALS_UNAVAILABLE', 'The credential store does not support writes in this profile.', 503)
    }
    if (action === 'set') {
      const value = validateCredentialValue(body.value)
      try {
        await credentials.set(ref, value)
      } catch (error) {
        throw credentialWriteError(error)
      }
    } else {
      try {
        await credentials.unset(ref)
      } catch (error) {
        throw credentialWriteError(error)
      }
    }
    return overview()
  }

  return {
    overview,
    refresh,
    changeCredential,

    async saveSettings(body) {
      const input = body?.settings
      await applyConfigEdit((current) => applyPoolSettings(current, input))
      return { ok: true, reloaded: true }
    },

    async addAccount(body) {
      let added
      await applyConfigEdit((current) => {
        const next = applyAddAccount(current, body ?? {})
        const accounts = normalizeAccounts(next.pool.accounts)
        added = accounts[accounts.length - 1]
        return next
      })
      return { ok: true, reloaded: true, account: added }
    },

    async removeAccount(body) {
      if (!isPlainObject(body)) throw new AdminError('INVALID_REQUEST', 'Request body is required.')
      const clearCredential = body.clearCredential === true
      let credentials
      if (clearCredential) {
        credentials = typeof deps.getCredentials === 'function' ? deps.getCredentials() : undefined
        if (!credentialServiceUsable(credentials)) {
          throw new AdminError('CREDENTIALS_UNAVAILABLE', 'The credential store does not support writes in this profile.', 503)
        }
      }
      let removed
      let remainingReferences
      await applyConfigEdit((current) => {
        const outcome = applyRemoveAccount(current, body)
        removed = outcome.removed
        remainingReferences = outcome.remainingReferences
        return outcome.config
      })
      const result = { ok: true, reloaded: true, removed }
      if (clearCredential && removed !== undefined && !remainingReferences.has(removed.apiKeyEnv)) {
        try {
          await credentials.unset(removed.apiKeyEnv)
          result.credentialCleared = true
        } catch (error) {
          result.credentialCleared = false
          result.warning = {
            code: error?.code === 'FILE_LOCK_TIMEOUT' ? 'CREDENTIAL_STORE_BUSY' : 'CREDENTIAL_CLEAR_FAILED',
            message: error?.code === 'FILE_LOCK_TIMEOUT'
              ? 'The DSH credential store is busy: another writer holds its lock. Retry clearing the credential shortly.'
              : (error?.message ?? String(error)),
          }
        }
      }
      return result
    },
  }
}

/** IPv4 127/8 predicate. */
function isIPv4Loopback(value) {
  const parts = value.split('.')
  return parts.length === 4 && parts[0] === '127'
    && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false
  const normalized = address.toLowerCase()
  if (normalized === '::1') return true
  if (normalized.startsWith('::ffff:')) return isIPv4Loopback(normalized.slice('::ffff:'.length))
  return isIPv4Loopback(normalized)
}

function isLoopbackHostname(hostname) {
  return hostname === 'localhost' || hostname === '[::1]' || isIPv4Loopback(hostname)
}

/**
 * Request-level trust fence: loopback socket, loopback Host header, and
 * browser same-origin markers. X-Forwarded-For is never trusted.
 */
export function isLoopbackRequest(request) {
  if (!isLoopbackAddress(request?.socket?.remoteAddress)) return false
  const host = request.headers?.host
  if (typeof host !== 'string') return false
  let hostUrl
  try {
    hostUrl = new URL('http://' + host)
  } catch {
    return false
  }
  if (!isLoopbackHostname(hostUrl.hostname)) return false
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = request.headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      throw new AdminError('BODY_TOO_LARGE', 'Request body is too large.', 413)
    }
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!isPlainObject(parsed)) throw new Error('not an object')
    return parsed
  } catch {
    throw new AdminError('INVALID_JSON', 'Request body is not a JSON object.')
  }
}

function methodAndLoopback(req, res, method) {
  if (!isLoopbackRequest(req)) {
    sendJson(res, 403, { ok: false, code: 'FORBIDDEN', message: 'This management API only accepts same-origin requests from this machine.' })
    return false
  }
  if (method !== undefined && req.method !== method) {
    sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed.' })
    return false
  }
  return true
}

function routeFor(service, path, method, handler, logger) {
  return {
    kind: 'exact',
    path: `${ADMIN_API_PREFIX}/${path}`,
    handler: async (req, res) => {
      if (!methodAndLoopback(req, res, method)) return
      try {
        const payload = await handler(req, res)
        sendJson(res, 200, { ok: true, ...payload })
      } catch (error) {
        if (error instanceof AdminError) {
          sendJson(res, error.status, { ok: false, code: error.code, message: error.message })
          return
        }
        try { logger?.warn?.(`[opencode-go-pool-admin] request failed: ${error?.message ?? String(error)}`) } catch { /* ignore */ }
        sendJson(res, 500, { ok: false, code: 'INTERNAL_ERROR', message: 'Internal error.' })
      }
    },
  }
}

/**
 * Mount the management API on the optional Host web server. `ctx.inject`
 * waits for `webServer` instead of sampling it once during apply(): on a cold
 * boot the carrier may mount after this plugin, and without that wait the
 * browser panel would get 404s even though the plugin itself is active.
 * Returns the service when the carrier was already present, otherwise
 * undefined; the optional injection callback still mounts it once ready.
 */
export function registerAdminRoutes(ctx, { pool, config }) {
  if (typeof ctx.inject !== 'function') return undefined
  let service
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.webServer
      ?? (typeof webCtx.get === 'function' ? webCtx.get('webServer') : undefined)
    if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') return
    service = createAdminService({
      getPool: () => pool,
      getConfig: () => config,
      getCredentials: () => (typeof ctx.get === 'function' ? ctx.get('credentials') : undefined),
      getEditor: () => (typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined),
      entry: ctx.fiber?.entry,
      outsideHmr: (fn) => outsideHmrContext(ctx, fn),
      logger: ctx.logger,
    })
    const routes = [
      routeFor(service, 'overview', 'GET', () => service.overview(), ctx.logger),
      routeFor(service, 'refresh', 'POST', () => service.refresh(), ctx.logger),
      routeFor(service, 'credential', 'POST', async (req) => service.changeCredential(await readJsonBody(req)), ctx.logger),
      routeFor(service, 'config', 'POST', async (req) => {
        const body = await readJsonBody(req)
        if (body.action === 'save-settings') return service.saveSettings(body)
        if (body.action === 'add-account') return service.addAccount(body)
        if (body.action === 'remove-account') return service.removeAccount(body)
        throw new AdminError('INVALID_ACTION', 'Unknown configuration action.')
      }, ctx.logger),
    ]
    webCtx.effect(() => {
      const disposers = []
      for (const route of routes) {
        try {
          disposers.push(webServer.register(route))
        } catch (error) {
          ctx.logger.warn('[opencode-go-pool-admin] route %s could not be registered: %s', route.path, error?.message ?? String(error))
        }
      }
      return () => {
        for (const dispose of disposers.reverse()) {
          try { dispose() } catch (error) {
            ctx.logger.warn('[opencode-go-pool-admin] route disposal failed: %s', error?.message ?? String(error))
          }
        }
      }
    }, 'opencode-go-session-header.admin-routes')
  })
  return service
}
