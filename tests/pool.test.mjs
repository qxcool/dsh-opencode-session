// Local behavioral tests for the OpenCode Go account pool.
//
// Covers config normalization, sticky round-robin / fill-first selection,
// per-account cooldowns, credential rotation, HTTP failover through the real
// plugin fetch bridge, SSE error reporting, model-refusal pass-through and
// missing-credential fallback. No real network access: one local node:http
// server plays the upstream gateway.

import assert from 'node:assert/strict'
import http from 'node:http'
import {
  createOpenCodeGoPool,
  fetchWithPool,
  parseUsageMeters,
  resolvePoolConfig,
  DEFAULT_AUTH_COOLDOWN_MS,
  DEFAULT_QUOTA_COOLDOWN_MS,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  DEFAULT_USAGE_INTERVAL_MS,
  DEFAULT_USAGE_THRESHOLD_PERCENT,
  DEFAULT_USAGE_URL,
  MIN_ACCOUNT_COOLDOWN_MS,
} from '../lib/pool.js'
import { formatPoolStatus } from '../lib/status.js'
import plugin from '../lib/index.js'

const failures = []
async function check(name, fn) {
  try {
    await fn()
    console.log(`ok - ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.error(`FAIL - ${name}\n    ${error?.message ?? error}`)
  }
}

// ── local upstream ──────────────────────────────────────────────────────────

const requests = []
let handler = (_request, res) => sendJson(res, 500, { error: { message: 'no handler installed' } })

function sendJson(res, status, payload, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(payload))
}

const server = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (chunk) => { raw += chunk })
  req.on('end', () => {
    const request = { method: req.method, url: req.url, headers: req.headers, raw }
    requests.push(request)
    try {
      handler(request, res)
    } catch (error) {
      sendJson(res, 500, { error: { message: String(error?.message ?? error) } })
    }
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const url = `http://127.0.0.1:${server.address().port}`

function fakeCtx(secrets = {}, { withCommands = false } = {}) {
  const listeners = new Map()
  const adapters = []
  const commandDefs = []
  const llm = {
    registerAdapter(routes, adapter) {
      adapters.push({ routes: [...routes], adapter })
      return () => {}
    },
  }
  const ctx = {
    cleanups: [],
    adapters,
    commandDefs,
    llm,
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) {
      const cleanup = fn()
      ctx.cleanups.push(cleanup)
      return () => cleanup?.()
    },
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(listener)
      return () => {
        const list = listeners.get(name) ?? []
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      }
    },
    get(name) {
      if (name === 'credentials') {
        return {
          async resolve(ref) {
            const value = secrets[ref]
            return value === undefined ? undefined : { value }
          },
        }
      }
      if (name === 'commands' && withCommands) {
        return {
          register(definition) {
            commandDefs.push(definition)
            return () => {}
          },
        }
      }
      return undefined
    },
    listeners,
    dispose() {
      for (const cleanup of ctx.cleanups) {
        try { cleanup?.() } catch { /* test cleanup */ }
      }
      ctx.cleanups.length = 0
    },
    listener() {
      return listeners.get('llm/stream')[0]
    },
  }
  return ctx
}

function poolConfig(overrides = {}) {
  return {
    providers: ['opencode-go'],
    accounts: [
      { id: 'main', apiKeyEnv: 'OPENCODE_GO_API_KEY' },
      { id: 'backup', apiKeyEnv: 'OPENCODE_GO_API_KEY_2' },
    ],
    ...overrides,
  }
}

function applyPool(secrets, poolOverrides = {}) {
  const ctx = fakeCtx(secrets)
  plugin.apply(ctx, {
    providers: ['opencode-go'],
    enabled: false,
    pool: poolConfig(poolOverrides),
  })
  return ctx
}

async function drain(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

/** A minimal downstream model stream that performs one fetch and reports it. */
function modelStream({ headers = {}, body = '{"model":"test","messages":[]}' } = {}) {
  return async function* () {
    const response = await fetch(`${url}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer placeholder-provider-key',
        'content-type': 'application/json',
        ...headers,
      },
      body,
    })
    const text = await response.text()
    yield {
      type: 'response',
      status: response.status,
      retryAfter: response.headers.get('retry-after'),
      text,
    }
  }
}

try {
  // ── config normalization ────────────────────────────────────────────────

  await check('pool config accepts shorthand/objects and ignores disabled or empty pools', () => {
    assert.equal(resolvePoolConfig(undefined), undefined)
    assert.equal(resolvePoolConfig({ enabled: false, accounts: ['A'] }), undefined)
    assert.equal(resolvePoolConfig({ accounts: [] }), undefined)
    const resolved = resolvePoolConfig({
      accounts: ['A', { id: 'second', apiKeyEnv: 'B' }, 'A', { id: 'bad' }, { id: 'bad2', apiKeyEnv: '' }],
    })
    assert.deepEqual(resolved.accounts, [
      { id: 'A', apiKeyEnv: 'A' },
      { id: 'second', apiKeyEnv: 'B' },
    ])
    assert.deepEqual([...resolved.providers], ['opencode-go'])
    assert.equal(resolved.strategy, 'round-robin')
    assert.equal(resolved.rateLimitCooldownMs, DEFAULT_RATE_LIMIT_COOLDOWN_MS)
    assert.equal(resolved.quotaCooldownMs, DEFAULT_QUOTA_COOLDOWN_MS)
    assert.equal(resolved.authCooldownMs, DEFAULT_AUTH_COOLDOWN_MS)
    assert.equal(resolved.stickySessions, true)
    assert.equal(resolved.usageProbe, undefined)
    const custom = resolvePoolConfig({
      providers: ['opencode-go', 'opencode-go-responses'],
      strategy: 'fill-first',
      accounts: ['A'],
      rateLimitCooldownMs: 1234,
      quotaCooldownMs: 2345,
      authCooldownMs: 3456,
      stickySessions: false,
      usageProbe: { intervalMs: 4321, thresholdPercent: 80 },
    })
    assert.deepEqual([...custom.providers], ['opencode-go', 'opencode-go-responses'])
    assert.equal(custom.strategy, 'fill-first')
    assert.equal(custom.rateLimitCooldownMs, 1234)
    assert.equal(custom.quotaCooldownMs, 2345)
    assert.equal(custom.authCooldownMs, 3456)
    assert.equal(custom.stickySessions, false)
    assert.deepEqual(custom.usageProbe, {
      url: DEFAULT_USAGE_URL,
      intervalMs: 4321,
      thresholdPercent: 80,
      timeoutMs: 5000,
    })
    const defaultProbe = resolvePoolConfig({ accounts: ['A'], usageProbe: true })
    assert.deepEqual(defaultProbe.usageProbe, {
      url: DEFAULT_USAGE_URL,
      intervalMs: DEFAULT_USAGE_INTERVAL_MS,
      thresholdPercent: DEFAULT_USAGE_THRESHOLD_PERCENT,
      timeoutMs: 5000,
    })
    assert.equal(resolvePoolConfig({ accounts: ['A'], usageProbe: { enabled: false } }).usageProbe, undefined)
    assert.equal(resolvePoolConfig({ accounts: ['A'], usageProbe: { thresholdPercent: 0 } }).usageProbe.thresholdPercent, DEFAULT_USAGE_THRESHOLD_PERCENT)
  })

  // ── selection / affinity ────────────────────────────────────────────────

  await check('round-robin spreads new sessions and keeps each session on one account', async () => {
    const secrets = { MAIN: 'key-main', BACKUP: 'key-backup' }
    const pool = createOpenCodeGoPool({ accounts: ['MAIN', 'BACKUP'] }, {
      getSecret: async (ref) => secrets[ref],
    })
    const first = await pool.acquire('session-a')
    const again = await pool.acquire('session-a')
    const second = await pool.acquire('session-b')
    const third = await pool.acquire('session-c')
    const noSession = await pool.acquire(undefined)
    assert.deepEqual([first.id, again.id, second.id, third.id, noSession.id], [
      'MAIN', 'MAIN', 'BACKUP', 'MAIN', 'BACKUP',
    ])
    assert.equal(first.key, 'key-main')
    assert.equal(second.key, 'key-backup')
    const snapshot = pool.snapshot()
    assert.equal(snapshot.accounts[0].attempts, 3)
    assert.equal(snapshot.accounts[1].attempts, 2)
    assert.ok(!JSON.stringify(snapshot).includes('key-main'))
    assert.ok(!JSON.stringify(snapshot).includes('key-backup'))
  })

  await check('fill-first prefers the first healthy account, not round-robin', async () => {
    const pool = createOpenCodeGoPool({
      strategy: 'fill-first',
      accounts: ['MAIN', 'BACKUP'],
    }, { getSecret: async (ref) => ({ MAIN: 'k1', BACKUP: 'k2' })[ref] })
    assert.equal((await pool.acquire('one')).id, 'MAIN')
    assert.equal((await pool.acquire('two')).id, 'MAIN')
    assert.equal((await pool.acquire('three')).id, 'MAIN')
  })

  await check('concurrent new sessions still alternate accounts', async () => {
    const secrets = { MAIN: 'k1', BACKUP: 'k2' }
    const pool = createOpenCodeGoPool({ accounts: ['MAIN', 'BACKUP'] }, {
      getSecret: async (ref) => {
        await Promise.resolve()
        return secrets[ref]
      },
    })
    const picked = await Promise.all(['a', 'b', 'c', 'd'].map((key) => pool.acquire(key)))
    assert.deepEqual(picked.map((account) => account.id), ['MAIN', 'BACKUP', 'MAIN', 'BACKUP'])
  })

  await check('concurrent requests for one sticky session share a single credential resolution', async () => {
    const secrets = { MAIN: 'k1', BACKUP: 'k2' }
    let resolutions = 0
    const pool = createOpenCodeGoPool({ accounts: ['MAIN', 'BACKUP'] }, {
      getSecret: async (ref) => {
        resolutions += 1
        await Promise.resolve()
        return secrets[ref]
      },
    })
    assert.equal((await pool.acquire('shared-session')).id, 'MAIN')
    const afterWarm = resolutions
    const picked = await Promise.all(Array.from({ length: 64 }, () => pool.acquire('shared-session')))
    assert.ok(picked.every((account) => account && account.id === 'MAIN'))
    assert.equal(resolutions - afterWarm, 1, 'the mapped hot path must single-flight credential resolution')
    assert.equal(pool.snapshot().accounts[0].attempts, 65)
    assert.equal(pool.snapshot().accounts[1].attempts, 0)
  })

  await check('stickySessions: false rotates every request even within one session', async () => {
    const secrets = { MAIN: 'k1', BACKUP: 'k2' }
    const pool = createOpenCodeGoPool({
      accounts: ['MAIN', 'BACKUP'],
      stickySessions: false,
    }, { getSecret: async (ref) => secrets[ref] })
    const picked = [
      await pool.acquire('same-session'),
      await pool.acquire('same-session'),
      await pool.acquire('same-session'),
      await pool.acquire('same-session'),
    ]
    assert.deepEqual(picked.map((account) => account.id), ['MAIN', 'BACKUP', 'MAIN', 'BACKUP'])
    assert.equal(pool.snapshot().stickySessions, false)
  })

  await check('missing credentials are skipped without cooling the account', async () => {
    const secrets = { BACKUP: 'k2' }
    const pool = createOpenCodeGoPool({
      strategy: 'fill-first',
      accounts: ['MAIN', 'BACKUP'],
    }, { getSecret: async (ref) => secrets[ref] })
    const picked = await pool.acquire('s')
    assert.equal(picked.id, 'BACKUP')
    assert.equal(pool.snapshot().accounts[0].cooling, false)
    assert.equal(pool.snapshot().accounts[0].attempts, 0)
  })

  // ── cooldowns / maintenance ─────────────────────────────────────────────

  await check('rate-limit cooldown fails over and expires on time', async () => {
    let clock = 1_000_000
    const secrets = { MAIN: 'k1', BACKUP: 'k2' }
    const pool = createOpenCodeGoPool({
      strategy: 'fill-first',
      accounts: ['MAIN', 'BACKUP'],
      rateLimitCooldownMs: 120_000,
    }, { getSecret: async (ref) => secrets[ref], now: () => clock })
    assert.equal((await pool.acquire('s1')).id, 'MAIN')
    assert.equal(pool.markFailure(0, 'RATE_LIMIT'), true)
    assert.equal((await pool.acquire('s1')).id, 'BACKUP')
    const snapshot = pool.snapshot().accounts[0]
    assert.equal(snapshot.cooling, true)
    assert.equal(snapshot.cooldownCode, 'RATE_LIMIT')
    assert.equal(snapshot.cooldownUntil, clock + 120_000)
    clock += 119_999
    assert.equal((await pool.acquire('s2')).id, 'BACKUP')
    clock += 1
    assert.equal((await pool.acquire('s2')).id, 'MAIN')
    assert.equal(pool.snapshot().accounts[0].cooling, false)
  })

  await check('quota and auth fallbacks, retry-after and clamping are honored', async () => {
    let clock = 2_000_000
    const secrets = { MAIN: 'k1', BACKUP: 'k2' }
    const pool = createOpenCodeGoPool({
      strategy: 'fill-first',
      accounts: ['MAIN', 'BACKUP'],
      rateLimitCooldownMs: 120_000,
      quotaCooldownMs: 300_000,
      authCooldownMs: 600_000,
    }, { getSecret: async (ref) => secrets[ref], now: () => clock })

    assert.equal(pool.markFailure(0, 'RATE_LIMIT', 500), true)
    assert.equal(pool.snapshot().accounts[0].cooldownUntil, clock + MIN_ACCOUNT_COOLDOWN_MS)
    assert.equal(pool.snapshot().accounts[0].cooldownCode, 'RATE_LIMIT')

    assert.equal(pool.markFailure(1, 'QUOTA'), true)
    assert.equal(pool.snapshot().accounts[1].cooldownUntil, clock + 300_000)
    assert.equal(pool.snapshot().accounts[1].cooldownCode, 'QUOTA')

    clock += 300_000
    assert.equal(pool.markFailure(1, 'AUTH'), true)
    assert.equal(pool.snapshot().accounts[1].cooldownUntil, clock + 600_000)
    assert.equal(pool.snapshot().accounts[1].cooldownCode, 'AUTH')
    assert.equal(pool.snapshot().accounts[1].failures, 2)
    assert.equal(pool.markFailure(0, 'SERVER'), false)
    assert.equal(pool.hasCoolingAccount(), true)
    assert.ok(pool.earliestRecoveryMs() > 0)
  })

  await check('rotating a credential clears its old cooldown immediately', async () => {
    let clock = 3_000_000
    const secrets = { MAIN: 'old-key', BACKUP: 'k2' }
    const pool = createOpenCodeGoPool({
      strategy: 'fill-first',
      accounts: ['MAIN', 'BACKUP'],
    }, { getSecret: async (ref) => secrets[ref], now: () => clock })
    assert.equal(pool.markFailure(0, 'AUTH'), true)
    assert.equal((await pool.acquire('s')).id, 'BACKUP')
    secrets.MAIN = 'new-key'
    const picked = await pool.acquire('s')
    assert.equal(picked.id, 'MAIN')
    assert.equal(picked.key, 'new-key')
    assert.equal(pool.snapshot().accounts[0].cooling, false)
    assert.equal(pool.hasCoolingAccount(), false)
  })

  await check('usage meters parse and proactively cool accounts until the relevant reset', async () => {
    let clock = 5_000_000
    let mainMonthly = 96
    let calls = 0
    const secrets = { MAIN: 'key-main', BACKUP: 'key-backup' }
    const usageResponse = (percent) => new Response(JSON.stringify({
      usage: {
        rolling: { status: 'ok', percent: 10, resetsAt: new Date(clock + 3_600_000).toISOString() },
        weekly: { status: 'ok', percent: 40, resetsAt: new Date(clock + 172_800_000).toISOString() },
        monthly: { status: 'ok', percent, resetsAt: new Date(clock + 86_400_000).toISOString() },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
    const fetchImpl = async (requestURL, init) => {
      calls += 1
      assert.equal(requestURL, 'https://usage.test/zen/go/v1/usage')
      if (init.headers.authorization === 'Bearer key-main') return usageResponse(mainMonthly)
      return usageResponse(12)
    }
    const pool = createOpenCodeGoPool({
      strategy: 'fill-first',
      accounts: ['MAIN', 'BACKUP'],
      usageProbe: {
        url: 'https://usage.test/zen/go/v1/usage',
        intervalMs: 60_000,
        thresholdPercent: 90,
      },
    }, { getSecret: async (ref) => secrets[ref], fetchImpl, now: () => clock })

    const first = await pool.acquire('usage-session')
    assert.equal(first.id, 'BACKUP')
    assert.equal(calls, 2)
    let snap = pool.snapshot()
    assert.equal(snap.accounts[0].cooling, true)
    assert.equal(snap.accounts[0].cooldownCode, 'USAGE_THRESHOLD')
    assert.equal(snap.accounts[0].cooldownUntil, clock + 86_400_000)
    assert.equal(snap.accounts[0].usage.monthly.percent, 96)
    assert.equal(snap.accounts[1].cooling, false)
    assert.equal(snap.accounts[1].usage.monthly.percent, 12)
    assert.equal(snap.usageProbe.thresholdPercent, 90)

    // Within the poll interval the cached usage is reused and main stays cooling.
    clock += 30_000
    assert.equal((await pool.acquire('usage-session-2')).id, 'BACKUP')
    assert.equal(calls, 2)

    // At the next interval main reports a lower usage again: guard releases it.
    mainMonthly = 12
    clock += 30_001
    // Stale-while-revalidate: the expired reading still protects this request
    // (main is cooled by its cached 96%), without blocking for the probe.
    assert.equal((await pool.acquire('usage-session-3')).id, 'BACKUP')
    // refresh() joins the background probe kicked off above and applies it.
    await pool.refresh()
    assert.equal(calls, 4)
    snap = pool.snapshot()
    assert.equal(snap.accounts[0].cooling, false)
    assert.equal(snap.accounts[0].cooldownCode, undefined)
    assert.equal(snap.accounts[0].usage.monthly.percent, 12)
    assert.equal((await pool.acquire('usage-session-4')).id, 'MAIN')
    assert.equal(calls, 4)
  })

  await check('usage status rate-limited and multiple breached meters use the latest reset', async () => {
    const clock = 7_000_000
    const fetchImpl = async () => new Response(JSON.stringify({
      usage: {
        rolling: { status: 'rate-limited', percent: 10, resetsAt: new Date(clock + 3_600_000).toISOString() },
        weekly: { status: 'ok', percent: 30, resetsAt: new Date(clock + 172_800_000).toISOString() },
        monthly: { status: 'ok', percent: 95, resetsAt: new Date(clock + 86_400_000).toISOString() },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
    const pool = createOpenCodeGoPool({
      accounts: ['MAIN'],
      usageProbe: { intervalMs: 60_000, thresholdPercent: 90 },
    }, { getSecret: async () => 'k1', fetchImpl, now: () => clock })
    assert.equal(await pool.acquire('s'), undefined)
    const account = pool.snapshot().accounts[0]
    assert.equal(account.cooling, true)
    assert.equal(account.cooldownCode, 'USAGE_LIMITED')
    assert.equal(account.cooldownUntil, clock + 86_400_000)
    assert.deepEqual(parseUsageMeters({ usage: { rolling: { status: 'ok', percent: 1, resetsAt: 123 } } }), {
      rolling: { percent: 1, status: 'ok', resetsAt: 123 },
    })
    assert.equal(parseUsageMeters({ nope: true }), undefined)
  })

  await check('a failed usage probe never blocks traffic and backs off for one interval', async () => {
    let clock = 9_000_000
    let calls = 0
    const secrets = { MAIN: 'k1', BACKUP: 'k2' }
    const fetchImpl = async () => {
      calls += 1
      return new Response('unavailable', { status: 503 })
    }
    const pool = createOpenCodeGoPool({
      strategy: 'fill-first',
      accounts: ['MAIN', 'BACKUP'],
      usageProbe: { enabled: true, intervalMs: 60_000, thresholdPercent: 90 },
    }, { getSecret: async (ref) => secrets[ref], fetchImpl, now: () => clock })
    assert.equal((await pool.acquire('s1')).id, 'MAIN')
    assert.equal(calls, 2)
    clock += 10_000
    assert.equal((await pool.acquire('s2')).id, 'MAIN')
    assert.equal(calls, 2)
    clock += 50_001
    assert.equal((await pool.acquire('s3')).id, 'MAIN')
    await pool.refresh()
    assert.equal(calls, 4)
  })

  await check('stale usage is served immediately while a slow background refresh is in flight', async () => {
    let clock = 11_000_000
    let phase = 1
    let calls = 0
    let releaseProbe
    let signalProbeStarted
    const gate = new Promise((resolve) => { releaseProbe = resolve })
    const started = new Promise((resolve) => { signalProbeStarted = resolve })
    const response = (mainPercent) => new Response(JSON.stringify({
      usage: {
        rolling: { status: 'ok', percent: 10, resetsAt: new Date(clock + 3_600_000).toISOString() },
        weekly: { status: 'ok', percent: 20, resetsAt: new Date(clock + 172_800_000).toISOString() },
        monthly: { status: 'ok', percent: mainPercent, resetsAt: new Date(clock + 86_400_000).toISOString() },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
    const fetchImpl = async (_url, init) => {
      calls += 1
      if (phase === 1) return response(init.headers.authorization === 'Bearer key-main' ? 96 : 12)
      signalProbeStarted()
      await gate
      return response(12)
    }
    const pool = createOpenCodeGoPool({
      strategy: 'fill-first',
      accounts: ['MAIN', 'BACKUP'],
      usageProbe: { url: 'https://usage.test/zen/go/v1/usage', intervalMs: 60_000, thresholdPercent: 90 },
    }, {
      getSecret: async (ref) => ({ MAIN: 'key-main', BACKUP: 'key-backup' })[ref],
      fetchImpl,
      now: () => clock,
    })
    try {
      // Cold start probes once and learns that MAIN is over the threshold.
      assert.equal((await pool.acquire('warm')).id, 'BACKUP')
      assert.equal(calls, 2)
      phase = 2
      clock += 60_001

      // The expired reading still protects this request, but the request must
      // not wait for the gated background probe to finish.
      let timedOut = false
      const timeout = new Promise((resolve) => {
        setTimeout(() => { timedOut = true; resolve(undefined) }, 100)
      })
      const acquired = await Promise.race([pool.acquire('stale-request'), timeout])
      if (timedOut) releaseProbe()
      assert.equal(timedOut, false, 'a request waited for the stale usage probe')
      assert.equal(acquired.id, 'BACKUP')
      await Promise.race([
        started,
        new Promise((_, reject) => { setTimeout(() => reject(new Error('background probe never started')), 100) }),
      ])
      assert.equal(pool.snapshot().accounts[0].cooling, true)

      releaseProbe()
      await pool.refresh()
      const snap = pool.snapshot()
      assert.equal(calls, 4, 'the background probe is shared, never duplicated')
      assert.equal(snap.accounts[0].usage.monthly.percent, 12)
      assert.equal(snap.accounts[0].cooling, false)
      assert.equal((await pool.acquire('after-refresh')).id, 'MAIN')
    } finally {
      releaseProbe()
      pool.dispose()
    }
  })

  await check('startAutoRefresh warms, refreshes on its interval, and dispose stops the timer', async () => {
    const clock = 13_000_000
    let calls = 0
    const fetchImpl = async () => {
      calls += 1
      return new Response(JSON.stringify({
        usage: {
          rolling: { status: 'ok', percent: 5, resetsAt: new Date(clock + 3_600_000).toISOString() },
          weekly: { status: 'ok', percent: 15, resetsAt: new Date(clock + 172_800_000).toISOString() },
          monthly: { status: 'ok', percent: 25, resetsAt: new Date(clock + 86_400_000).toISOString() },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const pool = createOpenCodeGoPool({
      accounts: ['MAIN', 'BACKUP'],
      usageProbe: { enabled: true, intervalMs: 25, thresholdPercent: 90 },
    }, {
      getSecret: async (ref) => ({ MAIN: 'key-main', BACKUP: 'key-backup' })[ref],
      fetchImpl,
      now: () => clock,
    })
    const waitUntil = async (predicate, label) => {
      const deadline = Date.now() + 1000
      while (!predicate()) {
        if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    }
    const stop = pool.startAutoRefresh()
    assert.equal(pool.startAutoRefresh(), stop, 'a second start reuses the active timer')
    await waitUntil(() => calls >= 2, 'initial usage warm-up')
    assert.equal(pool.snapshot().accounts[0].usage.monthly.percent, 25)
    await waitUntil(() => calls >= 4, 'periodic usage refresh')
    stop()
    const stoppedAt = calls
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(calls, stoppedAt, 'dispose must stop further probes')
    pool.dispose()
  })

  await check('a credential rotation during a usage probe cancels the old probe and cannot poison the new key', async () => {
    const clock = 15_000_000
    const secrets = { MAIN: 'key-old' }
    let calls = 0
    const fetchImpl = async (_url, init) => {
      calls += 1
      if (init.headers.authorization === 'Bearer key-old') {
        return new Promise((_resolve, reject) => {
          const abort = () => reject(new DOMException('aborted', 'AbortError'))
          if (init.signal.aborted) abort()
          else init.signal.addEventListener('abort', abort, { once: true })
        })
      }
      return new Response(JSON.stringify({
        usage: { monthly: { status: 'ok', percent: 50, resetsAt: new Date(clock + 86_400_000).toISOString() } },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const pool = createOpenCodeGoPool({
      accounts: ['MAIN'],
      usageProbe: { enabled: true, intervalMs: 60_000, thresholdPercent: 90 },
    }, {
      getSecret: async (ref) => secrets[ref],
      fetchImpl,
      now: () => clock,
    })
    const waiting = pool.acquire('old-request')
    // Let the old-key probe start and register as the in-flight promise.
    await new Promise((resolve) => setTimeout(resolve, 0))
    secrets.MAIN = 'key-new'
    await pool.refresh()
    const snap = pool.snapshot()
    assert.equal(snap.accounts[0].usage.monthly.percent, 50)
    assert.equal(snap.accounts[0].usageErrorAt, undefined)
    const picked = await waiting
    assert.equal(picked.id, 'MAIN')
    assert.equal(picked.key, 'key-new')
    assert.equal(calls, 2, 'one cancelled old-key probe and one new-key probe')
  })

  await check('fetchWithPool only retries pre-stream account failures with a replayable body', async () => {
    const calls = []
    const pool = {
      async acquire(_sessionKey, exclude) {
        if (exclude.has(0)) return undefined
        return { index: 0, id: 'main', key: 'rotated-key' }
      },
      markFailure() { return true },
      markSuccess() {},
      hasCoolingAccount() { return false },
      earliestRecoveryMs() { return undefined },
    }
    const original = async (_input, init) => {
      calls.push(init.headers.get('authorization'))
      return new Response(JSON.stringify({ error: { message: 'quota exhausted' } }), {
        status: 402,
        headers: { 'content-type': 'application/json' },
      })
    }
    const response = await fetchWithPool(
      original,
      pool,
      'http://example.invalid/chat/completions',
      { method: 'POST', headers: { authorization: 'Bearer provider-key' }, body: '{"stream":true}' },
      new Headers({ authorization: 'Bearer provider-key' }),
    )
    assert.equal(response.status, 402)
    assert.deepEqual(calls, ['Bearer rotated-key'])
    assert.match(await response.text(), /quota exhausted/)
  })

  // ── plugin fetch bridge ────────────────────────────────────────────────

  await check('plugin failover swaps the key, injects the session header, and sticks to the replacement', async () => {
    const secrets = { OPENCODE_GO_API_KEY: 'key-main', OPENCODE_GO_API_KEY_2: 'key-backup' }
    handler = (request, res) => {
      if (request.headers.authorization === 'Bearer key-main') {
        sendJson(res, 429, { error: { message: 'Too many requests' } }, { 'retry-after': '120' })
        return
      }
      if (request.headers.authorization === 'Bearer key-backup') {
        sendJson(res, 200, { ok: true, auth: request.headers.authorization })
        return
      }
      sendJson(res, 401, { error: { message: 'unexpected auth' } })
    }
    const ctx = applyPool(secrets)
    const listener = ctx.listener()
    const baseline = requests.length

    const chunks = await drain(listener(
      { provider: 'opencode-go', model: 'm', sessionId: 'session-pool-1' },
      modelStream({ body: '{"model":"m","stream":true}' }),
    ))
    assert.equal(chunks[0].status, 200)
    assert.match(chunks[0].text, /key-backup/)
    const firstWave = requests.slice(baseline)
    assert.deepEqual(firstWave.map((request) => request.headers.authorization), [
      'Bearer key-main', 'Bearer key-backup',
    ])
    assert.deepEqual(firstWave.map((request) => request.headers['x-opencode-session']), [
      'session-pool-1', 'session-pool-1',
    ])
    assert.deepEqual(firstWave.map((request) => request.raw), [
      '{"model":"m","stream":true}', '{"model":"m","stream":true}',
    ])

    const beforeSecond = requests.length
    const second = await drain(listener(
      { provider: 'opencode-go', model: 'm', sessionId: 'session-pool-1' },
      modelStream(),
    ))
    assert.equal(second[0].status, 200)
    const secondWave = requests.slice(beforeSecond)
    assert.deepEqual(secondWave.map((request) => request.headers.authorization), ['Bearer key-backup'])

    const beforePreset = requests.length
    await drain(listener(
      { provider: 'opencode-go', model: 'm', sessionId: 'session-pool-2' },
      modelStream({ headers: { 'x-opencode-session': 'preset-value' } }),
    ))
    const presetWave = requests.slice(beforePreset)
    assert.equal(presetWave.length, 1)
    assert.equal(presetWave[0].headers['x-opencode-session'], 'preset-value')
    assert.equal(presetWave[0].headers.authorization, 'Bearer key-backup')
    ctx.dispose()
  })

  await check('plugin usage probe skips an over-threshold account before sending the chat request', async () => {
    const secrets = { OPENCODE_GO_API_KEY: 'key-main', OPENCODE_GO_API_KEY_2: 'key-backup' }
    handler = (request, res) => {
      if (request.url === '/zen/go/v1/usage') {
        const isMain = request.headers.authorization === 'Bearer key-main'
        const now = Date.now()
        sendJson(res, 200, {
          usage: {
            rolling: { status: 'ok', percent: 10, resetsAt: new Date(now + 3_600_000).toISOString() },
            weekly: { status: 'ok', percent: 20, resetsAt: new Date(now + 172_800_000).toISOString() },
            monthly: {
              status: 'ok',
              percent: isMain ? 99 : 12,
              resetsAt: new Date(now + 86_400_000).toISOString(),
            },
          },
        })
        return
      }
      sendJson(res, 200, { ok: true, auth: request.headers.authorization })
    }
    const ctx = applyPool(secrets, {
      strategy: 'fill-first',
      usageProbe: {
        enabled: true,
        url: `${url}/zen/go/v1/usage`,
        intervalMs: 60_000,
        thresholdPercent: 90,
      },
    })
    const baseline = requests.length
    const chunks = await drain(ctx.listener()(
      { provider: 'opencode-go', model: 'm', sessionId: 'session-usage-probe' },
      modelStream(),
    ))
    assert.equal(chunks[0].status, 200)
    assert.match(chunks[0].text, /key-backup/)
    const wave = requests.slice(baseline)
    const probes = wave.filter((request) => request.url === '/zen/go/v1/usage')
    const chats = wave.filter((request) => request.url === '/chat/completions')
    assert.equal(probes.length, 2)
    assert.deepEqual(
      [...new Set(probes.map((request) => request.headers.authorization))].sort(),
      ['Bearer key-backup', 'Bearer key-main'],
    )
    assert.equal(chats.length, 1)
    assert.equal(chats[0].headers.authorization, 'Bearer key-backup')
    assert.equal(chats[0].headers['x-opencode-session'], 'session-usage-probe')
    ctx.dispose()
  })

  await check('a fully cooling pool returns local 429 without calling upstream', async () => {
    const secrets = { OPENCODE_GO_API_KEY: 'key-main', OPENCODE_GO_API_KEY_2: 'key-backup' }
    handler = (_request, res) => {
      sendJson(res, 429, { error: { message: 'Too many requests' } }, { 'retry-after': '60' })
    }
    const ctx = applyPool(secrets)
    const listener = ctx.listener()
    const baseline = requests.length

    const first = await drain(listener(
      { provider: 'opencode-go', model: 'm', sessionId: 'session-cool-1' },
      modelStream(),
    ))
    assert.equal(first[0].status, 429)
    assert.equal(requests.length - baseline, 2)

    const second = await drain(listener(
      { provider: 'opencode-go', model: 'm', sessionId: 'session-cool-2' },
      modelStream(),
    ))
    assert.equal(second[0].status, 429)
    assert.equal(requests.length - baseline, 2)
    assert.ok(Number(second[0].retryAfter) > 0)
    const error = JSON.parse(second[0].text).error
    assert.equal(error.type, 'opencode_go_pool_exhausted')
    assert.match(error.message, /all accounts are cooling down/)
    ctx.dispose()
  })

  await check('a model refusal is returned as-is and does not cool or rotate the account', async () => {
    const secrets = { OPENCODE_GO_API_KEY: 'key-main', OPENCODE_GO_API_KEY_2: 'key-backup' }
    handler = (request, res) => {
      assert.equal(request.headers.authorization, 'Bearer key-main')
      sendJson(res, 403, { error: { message: 'This model is not included in your plan' } })
    }
    const ctx = applyPool(secrets, { strategy: 'fill-first' })
    const listener = ctx.listener()
    const baseline = requests.length
    for (const sessionId of ['refusal-1', 'refusal-2']) {
      const chunks = await drain(listener(
        { provider: 'opencode-go', model: 'm', sessionId },
        modelStream(),
      ))
      assert.equal(chunks[0].status, 403)
      assert.match(chunks[0].text, /not included in your plan/)
    }
    assert.equal(requests.length - baseline, 2)
    ctx.dispose()
  })

  await check('missing pool credentials fall back to the provider request untouched', async () => {
    const savedOne = process.env.OPENCODE_GO_API_KEY
    const savedTwo = process.env.OPENCODE_GO_API_KEY_2
    delete process.env.OPENCODE_GO_API_KEY
    delete process.env.OPENCODE_GO_API_KEY_2
    try {
      handler = (request, res) => sendJson(res, 200, { ok: true, auth: request.headers.authorization })
      const ctx = applyPool({})
      const baseline = requests.length
      const chunks = await drain(ctx.listener()(
        { provider: 'opencode-go', model: 'm', sessionId: 'session-no-key' },
        modelStream(),
      ))
      assert.equal(chunks[0].status, 200)
      const wave = requests.slice(baseline)
      assert.equal(wave.length, 1)
      assert.equal(wave[0].headers.authorization, 'Bearer placeholder-provider-key')
      assert.equal(wave[0].headers['x-opencode-session'], 'session-no-key')
      ctx.dispose()
    } finally {
      if (savedOne !== undefined) process.env.OPENCODE_GO_API_KEY = savedOne
      if (savedTwo !== undefined) process.env.OPENCODE_GO_API_KEY_2 = savedTwo
    }
  })

  await check('an in-band SSE error finish cools the account used for that request', async () => {
    const secrets = { OPENCODE_GO_API_KEY: 'key-main', OPENCODE_GO_API_KEY_2: 'key-backup' }
    handler = (request, res) => {
      if (request.headers.authorization === 'Bearer key-main') {
        sendJson(res, 200, { error: { code: 'GoUsageLimitError', message: 'quota exhausted' } })
        return
      }
      sendJson(res, 200, { ok: true, auth: request.headers.authorization })
    }
    const ctx = applyPool(secrets, { strategy: 'fill-first' })
    const listener = ctx.listener()
    const baseline = requests.length

    const inBandStream = async function* () {
      const response = await fetch(`${url}/chat/completions`, {
        method: 'POST',
        headers: { authorization: 'Bearer placeholder', 'content-type': 'application/json' },
        body: '{}',
      })
      const text = await response.text()
      if (text.includes('GoUsageLimitError')) {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'quota', code: 'QUOTA' } } }
      } else {
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    const first = await drain(listener(
      { provider: 'opencode-go', model: 'm', sessionId: 'session-inband-1' },
      inBandStream,
    ))
    assert.equal(first[0].reason.kind, 'error')
    assert.deepEqual(requests.slice(baseline).map((request) => request.headers.authorization), ['Bearer key-main'])

    const second = await drain(listener(
      { provider: 'opencode-go', model: 'm', sessionId: 'session-inband-2' },
      inBandStream,
    ))
    assert.equal(second[0].reason.kind, 'stop')
    assert.deepEqual(requests.slice(baseline).map((request) => request.headers.authorization), [
      'Bearer key-main', 'Bearer key-backup',
    ])
    ctx.dispose()
  })

  // ── built-in free lane + pool maintenance ───────────────────────────────

  function sendSse(res) {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end([
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'pong' } }] })}`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}`,
      'data: [DONE]',
      '',
    ].join('\n\n'))
  }

  function freeStreamOptions(sessionId) {
    return {
      provider: 'opencode-free',
      model: 'longcat-2.5-free',
      sessionId,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
    }
  }

  await check('free Go lane draws from the pool, fails over, and reports /opencode-pool status', async () => {
    const secrets = { OPENCODE_GO_API_KEY: 'key-main', OPENCODE_GO_API_KEY_2: 'key-backup' }
    handler = (request, res) => {
      if (request.url !== '/chat/completions') {
        sendJson(res, 500, { error: { message: `unexpected ${request.url}` } })
        return
      }
      if (request.headers.authorization === 'Bearer key-main') {
        sendJson(res, 429, { error: { message: 'Too many requests' } }, { 'retry-after': '120' })
        return
      }
      if (request.headers.authorization === 'Bearer key-backup') {
        sendSse(res)
        return
      }
      sendJson(res, 401, { error: { message: 'unexpected auth' } })
    }
    const ctx = fakeCtx(secrets, { withCommands: true })
    plugin.apply(ctx, {
      enabled: true,
      baseURL: url,
      modelsDevURL: false,
      providers: [],
      pool: {
        providers: ['opencode-free'],
        strategy: 'fill-first',
        accounts: [
          { id: 'main', apiKeyEnv: 'OPENCODE_GO_API_KEY' },
          { id: 'backup', apiKeyEnv: 'OPENCODE_GO_API_KEY_2' },
        ],
      },
    })
    assert.equal(ctx.adapters.length, 1)
    assert.deepEqual(ctx.adapters[0].routes, ['opencode-free'])
    const baseline = requests.length
    const chunks = await drain(ctx.adapters[0].adapter.stream(freeStreamOptions('free-pool-session')))
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.equal(finish.reason.kind, 'stop')
    assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'pong'))
    const wave = requests.slice(baseline)
    assert.deepEqual(wave.map((request) => request.url), ['/chat/completions', '/chat/completions'])
    assert.deepEqual(wave.map((request) => request.headers.authorization), [
      'Bearer key-main', 'Bearer key-backup',
    ])
    assert.ok(wave.every((request) => request.headers['x-opencode-session'] === 'free-pool-session'))
    assert.equal(wave[0].raw, wave[1].raw)

    assert.equal(ctx.commandDefs.length, 1)
    const command = ctx.commandDefs[0]
    assert.equal(command.name, 'opencode-pool')
    const result = await command.handler({ rawInput: '' })
    assert.equal(result.kind, 'success')
    assert.match(result.text, /OpenCode Go 账号池/)
    assert.match(result.text, /main \(OPENCODE_GO_API_KEY\) · 冷却中：RATE_LIMIT/)
    assert.match(result.text, /backup \(OPENCODE_GO_API_KEY_2\) · 可用/)
    assert.match(result.text, /请求 1 · 成功 1 · 失败 0/)
    assert.ok(!result.text.includes('key-main') && !result.text.includes('key-backup'))
    const bad = await command.handler({ rawInput: 'bogus' })
    assert.equal(bad.kind, 'error')
    assert.match(bad.text, /\/opencode-pool \[refresh\]/)
    ctx.dispose()
  })

  await check('free Go lane respects a usage-probed cooling account before sending', async () => {
    const secrets = { OPENCODE_GO_API_KEY: 'key-main', OPENCODE_GO_API_KEY_2: 'key-backup' }
    handler = (request, res) => {
      if (request.url === '/zen/go/v1/usage') {
        const isMain = request.headers.authorization === 'Bearer key-main'
        const now = Date.now()
        sendJson(res, 200, {
          usage: {
            rolling: { status: 'ok', percent: 10, resetsAt: new Date(now + 3_600_000).toISOString() },
            weekly: { status: 'ok', percent: 20, resetsAt: new Date(now + 172_800_000).toISOString() },
            monthly: {
              status: 'ok',
              percent: isMain ? 97 : 12,
              resetsAt: new Date(now + 86_400_000).toISOString(),
            },
          },
        })
        return
      }
      if (request.url === '/chat/completions') {
        assert.equal(request.headers.authorization, 'Bearer key-backup')
        sendSse(res)
        return
      }
      sendJson(res, 500, { error: { message: `unexpected ${request.url}` } })
    }
    const ctx = fakeCtx(secrets)
    plugin.apply(ctx, {
      enabled: true,
      baseURL: url,
      modelsDevURL: false,
      providers: [],
      pool: {
        providers: ['opencode-free'],
        strategy: 'fill-first',
        usageProbe: {
          enabled: true,
          url: `${url}/zen/go/v1/usage`,
          intervalMs: 60_000,
          thresholdPercent: 90,
        },
        accounts: [
          { id: 'main', apiKeyEnv: 'OPENCODE_GO_API_KEY' },
          { id: 'backup', apiKeyEnv: 'OPENCODE_GO_API_KEY_2' },
        ],
      },
    })
    const baseline = requests.length
    const chunks = await drain(ctx.adapters[0].adapter.stream(freeStreamOptions('free-usage-session')))
    assert.equal(chunks.find((chunk) => chunk.type === 'finish').reason.kind, 'stop')
    const wave = requests.slice(baseline)
    const probes = wave.filter((request) => request.url === '/zen/go/v1/usage')
    const chats = wave.filter((request) => request.url === '/chat/completions')
    assert.equal(probes.length, 2)
    assert.deepEqual(
      [...new Set(probes.map((request) => request.headers.authorization))].sort(),
      ['Bearer key-backup', 'Bearer key-main'],
    )
    assert.equal(chats.length, 1)
    assert.equal(chats[0].headers.authorization, 'Bearer key-backup')
    assert.equal(chats[0].headers['x-opencode-session'], 'free-usage-session')
    ctx.dispose()
  })

  await check('anonymous free lane ignores pool.providers and never rotates pooled keys', async () => {
    const secrets = { OPENCODE_GO_API_KEY: 'key-main', OPENCODE_GO_API_KEY_2: 'key-backup' }
    handler = (request, res) => {
      if (request.url !== '/chat/completions') {
        sendJson(res, 500, { error: { message: `unexpected ${request.url}` } })
        return
      }
      if (request.headers.authorization === 'Bearer key-main') {
        sendJson(res, 429, { error: { message: 'rate limited' } }, { 'retry-after': '120' })
        return
      }
      if (request.headers.authorization === 'Bearer key-backup') {
        sendSse(res)
        return
      }
      sendJson(res, 401, { error: { message: 'unexpected auth' } })
    }
    const ctx = fakeCtx(secrets)
    plugin.apply(ctx, {
      enabled: true,
      baseURL: url,
      modelsDevURL: false,
      anonymous: true,
      apiKeyEnv: 'OPENCODE_GO_API_KEY',
      providers: [],
      pool: {
        providers: ['opencode-free'],
        strategy: 'fill-first',
        accounts: [
          { id: 'main', apiKeyEnv: 'OPENCODE_GO_API_KEY' },
          { id: 'backup', apiKeyEnv: 'OPENCODE_GO_API_KEY_2' },
        ],
      },
    })
    const baseline = requests.length
    const chunks = await drain(ctx.adapters[0].adapter.stream(freeStreamOptions('anon-session')))
    assert.equal(chunks.find((chunk) => chunk.type === 'finish').reason.failure.code, 'RATE_LIMIT')
    const wave = requests.slice(baseline)
    assert.equal(wave.length, 1)
    assert.equal(wave[0].headers.authorization, 'Bearer key-main')
    ctx.dispose()
  })

  await check('a free-limit 429 falls back to a mapped Go model and cools the anonymous lane', async () => {
    const secrets = { OPENCODE_GO_API_KEY: 'key-main', OPENCODE_GO_API_KEY_2: 'key-backup' }
    const freeLimitBody = {
      type: 'error',
      error: {
        type: 'FreeUsageLimitError',
        message: 'Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going.',
      },
    }
    handler = (request, res) => {
      if (request.url === '/zen/chat/completions') {
        sendJson(res, 429, freeLimitBody, { 'retry-after': '120' })
        return
      }
      if (request.url === '/go/chat/completions') {
        sendSse(res)
        return
      }
      if (request.url === '/zen/models') {
        sendJson(res, 200, {
          data: [
            { id: 'deepseek-v4.1-flash-free' },
            { id: 'mimo-v2.6-flash-free' },
            { id: 'nemotron-3.5-free' },
          ],
        })
        return
      }
      sendJson(res, 404, { error: { message: `unexpected ${request.url}` } })
    }
    const ctx = fakeCtx(secrets)
    plugin.apply(ctx, {
      enabled: true,
      providers: [],
      channels: [{
        route: 'opencode-zen-free',
        displayName: 'OpenCode Zen Free',
        baseURL: `${url}/zen`,
        fallbackBaseURL: `${url}/go`,
        fallbackModels: {
          'deepseek-v4.1-flash-free': 'deepseek-v4.1-flash',
          'mimo-v2.6-flash-free': 'mimo-v2.6-flash',
        },
        anonymous: true,
        apiKeyEnv: 'OPENCODE_GO_API_KEY',
        modelsDevURL: false,
      }],
      pool: {
        providers: ['opencode-go'],
        accounts: [
          { id: 'main', apiKeyEnv: 'OPENCODE_GO_API_KEY' },
          { id: 'backup', apiKeyEnv: 'OPENCODE_GO_API_KEY_2' },
        ],
      },
    })
    const adapter = ctx.adapters[0].adapter
    const baseline = requests.length
    const model = 'deepseek-v4.1-flash-free'
    const first = await drain(adapter.stream({ ...freeStreamOptions('free-fallback-session'), model }))
    assert.equal(first.find((chunk) => chunk.type === 'finish').reason.kind, 'stop')
    const firstWave = requests.slice(baseline)
    assert.deepEqual(firstWave.map((request) => request.url), ['/zen/chat/completions', '/go/chat/completions'])
    assert.deepEqual(firstWave.map((request) => request.headers.authorization), [
      'Bearer key-main', 'Bearer key-main',
    ])
    assert.match(firstWave[0].headers['x-opencode-session'], /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
    assert.equal(firstWave[1].headers['x-opencode-session'], 'free-fallback-session')
    assert.equal(JSON.parse(firstWave[1].raw).model, 'deepseek-v4.1-flash')
    assert.equal(JSON.parse(firstWave[0].raw).model, model)

    // While the lane is cooling, the mapped model skips the exhausted free lane.
    const secondBaseline = requests.length
    const second = await drain(adapter.stream({
      ...freeStreamOptions('free-fallback-session-2'),
      model,
    }))
    assert.equal(second.find((chunk) => chunk.type === 'finish').reason.kind, 'stop')
    assert.deepEqual(requests.slice(secondBaseline).map((request) => request.url), ['/go/chat/completions'])

    // An unmapped free model is refused locally instead of hitting the wall.
    const thirdBaseline = requests.length
    const third = await drain(adapter.stream({
      ...freeStreamOptions('free-fallback-session-3'),
      model: 'nemotron-3.5-free',
    }))
    const thirdFailure = third.find((chunk) => chunk.type === 'finish').reason.failure
    assert.equal(thirdFailure.code, 'RATE_LIMIT')
    assert.match(thirdFailure.message, /free lane is cooling down/)
    assert.ok(thirdFailure.providerRetryAfterMs > 0)
    assert.equal(requests.length, thirdBaseline)

    const models = await adapter.listModels('opencode-zen-free')
    assert.deepEqual(models.map((entry) => entry.id), ['deepseek-v4.1-flash-free', 'mimo-v2.6-flash-free'])
    ctx.dispose()
  })

  await check('pool refresh reports configured/usage state and resets on a removed credential', async () => {
    let clock = 11_000_000
    let fail = false
    const secrets = { MAIN: 'k1' }
    const fetchImpl = async () => {
      if (fail) throw new Error('offline')
      return new Response(JSON.stringify({
        usage: {
          monthly: { status: 'ok', percent: 42, resetsAt: new Date(clock + 86_400_000).toISOString() },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const pool = createOpenCodeGoPool({
      accounts: ['MAIN'],
      usageProbe: { intervalMs: 60_000 },
    }, { getSecret: async (ref) => secrets[ref], fetchImpl, now: () => clock })

    let snap = await pool.refresh()
    assert.equal(snap.accounts[0].configured, true)
    assert.equal(snap.accounts[0].usage.monthly.percent, 42)
    assert.equal(snap.accounts[0].usageErrorAt, undefined)

    fail = true
    clock += 61_000
    snap = await pool.refresh(true)
    assert.equal(snap.accounts[0].usageErrorAt, clock)
    assert.equal(snap.accounts[0].usage.monthly.percent, 42)

    fail = false
    delete secrets.MAIN
    clock += 1_000
    snap = await pool.refresh()
    assert.equal(snap.accounts[0].configured, false)
    assert.equal(snap.accounts[0].usage, undefined)
    assert.equal(snap.accounts[0].usageCheckedAt, undefined)
    assert.equal(snap.accounts[0].cooling, false)
  })

  await check('pool status formatter renders quota windows, cooldowns, missing keys, and no secrets', () => {
    const now = 12_000_000
    const snapshot = {
      strategy: 'round-robin',
      stickySessions: false,
      usageProbe: { url: 'https://usage.test', intervalMs: 60_000, thresholdPercent: 95, timeoutMs: 5000 },
      accounts: [
        {
          id: 'main',
          apiKeyEnv: 'OPENCODE_GO_API_KEY',
          configured: true,
          cooling: true,
          cooldownUntil: now + 86_400_000,
          cooldownCode: 'USAGE_THRESHOLD',
          attempts: 3,
          successes: 2,
          failures: 1,
          lastFailureCode: 'RATE_LIMIT',
          usage: {
            rolling: { status: 'ok', percent: 10, resetsAt: now + 3_600_000 },
            weekly: { status: 'ok', percent: 40, resetsAt: now + 172_800_000 },
            monthly: { status: 'rate-limited', percent: 96, resetsAt: now + 86_400_000 },
          },
          usageCheckedAt: now,
        },
        {
          id: 'backup',
          apiKeyEnv: 'OPENCODE_GO_API_KEY_2',
          configured: false,
          cooling: false,
          attempts: 0,
          successes: 0,
          failures: 0,
        },
      ],
    }
    const text = formatPoolStatus(snapshot, { now, timeZone: 'UTC' })
    assert.match(text, /round-robin（每次请求轮换）/)
    assert.match(text, /每 60s，阈值 95%/)
    assert.match(text, /main \(OPENCODE_GO_API_KEY\) · 冷却中：USAGE_THRESHOLD/)
    assert.match(text, /5h 滚动 10%/)
    assert.match(text, /月 96%\/rate-limited/)
    assert.match(text, /请求 3 · 成功 2 · 失败 1（最近 RATE_LIMIT）/)
    assert.match(text, /backup \(OPENCODE_GO_API_KEY_2\) · 密钥未配置（跳过）/)
    assert.match(text, /共 2 个账号：0 可用 · 1 冷却中 · 1 未配置/)
    assert.ok(!text.includes('sk-') && !text.includes('Bearer'))
  })
} finally {
  await new Promise((resolve) => server.close(resolve))
}

if (failures.length > 0) {
  console.error(`\n${failures.length} pool test(s) failed`)
  process.exitCode = 1
} else {
  console.log('\nall pool tests passed')
}
