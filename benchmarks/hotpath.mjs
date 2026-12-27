// Model-request hot-path benchmark for the OpenCode Go account pool.
//
// Measures only the plugin's own account-selection latency (not upstream
// generation). Run against the current pool:
//   node benchmarks/hotpath.mjs
// or against another module URL / path for comparison:
//   node benchmarks/hotpath.mjs ./lib/pool.baseline.tmp.mjs

import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

const target = process.argv[2] ?? path.join(import.meta.dirname, '..', 'lib', 'pool.js')
const moduleUrl = target.startsWith('file:') ? target : pathToFileURL(path.resolve(target)).href
const { createOpenCodeGoPool } = await import(moduleUrl)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const ACCOUNTS = ['MAIN', 'BACKUP']
const SECRETS = { MAIN: 'key-main', BACKUP: 'key-backup' }

function usageResponse(now = Date.now()) {
  return new Response(JSON.stringify({
    usage: {
      rolling: { status: 'ok', percent: 10, resetsAt: new Date(now + 3_600_000).toISOString() },
      weekly: { status: 'ok', percent: 20, resetsAt: new Date(now + 172_800_000).toISOString() },
      monthly: { status: 'ok', percent: 12, resetsAt: new Date(now + 86_400_000).toISOString() },
    },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

function makePool({ delayMs = 0, fail = false, clockRef }) {
  const fetchImpl = async (_url, init) => {
    await sleep(delayMs)
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
    if (fail) return new Response('unavailable', { status: 503 })
    return usageResponse()
  }
  return createOpenCodeGoPool({
    strategy: 'round-robin',
    stickySessions: true,
    accounts: ACCOUNTS,
    usageProbe: {
      url: 'https://usage.invalid/zen/go/v1/usage',
      intervalMs: 60_000,
      thresholdPercent: 95,
      timeoutMs: 5000,
    },
  }, {
    getSecret: async (ref) => SECRETS[ref],
    fetchImpl,
    now: () => clockRef.value,
  })
}

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
  const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length
  return { median, mean, min: sorted[0], max: sorted.at(-1) }
}

function format(ms) {
  if (ms < 0.001) return `${(ms * 1_000_000).toFixed(0)} ns`
  if (ms < 1) return `${(ms * 1000).toFixed(1)} µs`
  return `${ms.toFixed(2)} ms`
}

async function measureStaleSuccess(delayMs, samples = 5) {
  const values = []
  for (let i = 0; i < samples; i += 1) {
    const clockRef = { value: 10_000_000 }
    const pool = makePool({ delayMs, clockRef })
    await pool.acquire('warmup')
    clockRef.value += 60_001
    const start = performance.now()
    await pool.acquire(`stale-${i}`)
    values.push(performance.now() - start)
    // Let an asynchronous background refresh settle before the next sample.
    await sleep(delayMs + 25)
    pool.dispose?.()
  }
  return stats(values)
}

async function measureStaleFailure(delayMs, samples = 3) {
  const values = []
  for (let i = 0; i < samples; i += 1) {
    const clockRef = { value: 20_000_000 }
    const pool = makePool({ delayMs, fail: true, clockRef })
    await pool.acquire('warmup')
    clockRef.value += 60_001
    const start = performance.now()
    await pool.acquire(`stale-fail-${i}`)
    values.push(performance.now() - start)
    await sleep(delayMs + 25)
    pool.dispose?.()
  }
  return stats(values)
}

async function measureBurst(delayMs, concurrency = 32, samples = 3) {
  const values = []
  for (let i = 0; i < samples; i += 1) {
    const clockRef = { value: 30_000_000 }
    const pool = makePool({ delayMs, clockRef })
    await pool.acquire('warmup')
    clockRef.value += 60_001
    const start = performance.now()
    const picked = await Promise.all(Array.from({ length: concurrency }, (_, index) => pool.acquire(`burst-${i}-${index}`)))
    values.push(performance.now() - start)
    if (picked.some((account) => account === undefined)) throw new Error('burst lost an account')
    await sleep(delayMs + 25)
    pool.dispose?.()
  }
  return stats(values)
}

async function measureFreshThroughput(iterations = 20_000) {
  const clockRef = { value: 40_000_000 }
  const pool = makePool({ delayMs: 1, clockRef })
  await pool.acquire('warmup')
  const start = performance.now()
  for (let i = 0; i < iterations; i += 1) {
    await pool.acquire(`fresh-${i}`)
  }
  const elapsed = performance.now() - start
  pool.dispose?.()
  return { totalMs: elapsed, perAcquireMs: elapsed / iterations }
}

async function measureFreshConcurrency({ sameSession, concurrency = 128, samples = 5 }) {
  const values = []
  for (let i = 0; i < samples; i += 1) {
    const clockRef = { value: 50_000_000 }
    const pool = makePool({ delayMs: 1, clockRef })
    const shared = `shared-${i}`
    await pool.acquire(sameSession ? shared : `warmup-${i}`)
    const start = performance.now()
    const picked = await Promise.all(Array.from({ length: concurrency }, (_, index) => pool.acquire(sameSession ? shared : `fresh-${i}-${index}`)))
    values.push(performance.now() - start)
    if (picked.some((account) => account === undefined)) throw new Error('concurrent fresh acquire lost an account')
    if (sameSession && new Set(picked.map((account) => account.id)).size !== 1) throw new Error('sticky session moved during concurrent requests')
    pool.dispose?.()
  }
  return stats(values)
}

const results = {
  staleSuccess200ms: await measureStaleSuccess(200),
  staleFailure200ms: await measureStaleFailure(200),
  burst32With200msProbe: await measureBurst(200),
  freshCache: await measureFreshThroughput(),
  freshConcurrentSameSession: await measureFreshConcurrency({ sameSession: true }),
  freshConcurrentNewSessions: await measureFreshConcurrency({ sameSession: false }),
}

console.log(`module: ${moduleUrl}`)
console.log(`stale success, 200 ms usage probe : median ${format(results.staleSuccess200ms.median)}  mean ${format(results.staleSuccess200ms.mean)}`)
console.log(`stale failure, 200 ms usage probe : median ${format(results.staleFailure200ms.median)}  mean ${format(results.staleFailure200ms.mean)}`)
console.log(`32 concurrent requests, 200 ms probe: median ${format(results.burst32With200msProbe.median)}  mean ${format(results.burst32With200msProbe.mean)}`)
console.log(`fresh cache, per acquire           : ${format(results.freshCache.perAcquireMs)} (${results.freshCache.totalMs.toFixed(1)} ms / 20000)`)
console.log(`128 concurrent, same sticky session: median ${format(results.freshConcurrentSameSession.median)}  mean ${format(results.freshConcurrentSameSession.mean)}`)
console.log(`128 concurrent, new sessions       : median ${format(results.freshConcurrentNewSessions.median)}  mean ${format(results.freshConcurrentNewSessions.mean)}`)
if (process.env.BENCH_JSON === '1') console.log(JSON.stringify(results))
