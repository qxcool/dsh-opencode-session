// Tests for the management API backing the plugin page: account/key
// maintenance, pool settings, secret-free overviews, and loopback routes.
// No real network or credential store is touched.

import assert from 'node:assert/strict'
import http from 'node:http'
import {
  AdminError,
  ADMIN_API_PREFIX,
  createAdminService,
  isLoopbackRequest,
  registerAdminRoutes,
} from '../lib/admin.js'

const failures = []
async function check(name, fn) {
  try {
    await fn()
    console.log(`ok - ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.error(`FAIL - ${name}\n    ${error?.stack ?? error}`)
  }
}

const NOW = Date.parse('2026-12-27T03:00:00.000Z')
const MAIN_SECRET = 'sk-main-secret-value-1111'
const BACKUP_SECRET = 'sk-backup-secret-value-2222'

function baseConfig() {
  return {
    providers: ['opencode', 'opencode-go', 'opencode-go-responses', 'opencode-go-anthropic'],
    mode: 'session-id',
    debug: false,
    enabled: true,
    route: 'opencode-free',
    displayName: 'OpenCode Free',
    baseURL: 'https://opencode.ai/inference/go/v1',
    apiKeyEnv: 'OPENCODE_GO_API_KEY',
    anonymous: false,
    includeAll: false,
    headers: { 'x-team': 'platform' },
    channels: [
      { route: 'opencode-free', apiKeyEnv: 'OPENCODE_GO_API_KEY' },
      { route: 'opencode-zen-free', anonymous: true },
    ],
    pool: {
      enabled: true,
      providers: ['opencode-go', 'opencode-go-responses', 'opencode-go-anthropic', 'opencode-free'],
      strategy: 'round-robin',
      stickySessions: false,
      usageProbe: {
        enabled: true,
        url: 'https://opencode.ai/zen/go/v1/usage',
        intervalMs: 60000,
        thresholdPercent: 95,
        timeoutMs: 5000,
      },
      accounts: [
        { id: 'main', apiKeyEnv: 'OPENCODE_GO_API_KEY' },
        { id: 'backup', apiKeyEnv: 'OPENCODE_GO_API_KEY_2' },
      ],
      rateLimitCooldownMs: 600000,
      quotaCooldownMs: 1800000,
      authCooldownMs: 86400000,
    },
  }
}

function mainSnapshot() {
  return {
    strategy: 'round-robin',
    stickySessions: false,
    providers: ['opencode-go', 'opencode-go-responses', 'opencode-go-anthropic', 'opencode-free'],
    usageProbe: {
      url: 'https://opencode.ai/zen/go/v1/usage',
      intervalMs: 60000,
      thresholdPercent: 95,
      timeoutMs: 5000,
    },
    accounts: [
      {
        id: 'main',
        apiKeyEnv: 'OPENCODE_GO_API_KEY',
        configured: true,
        cooling: true,
        cooldownUntil: NOW + 120000,
        cooldownCode: 'RATE_LIMIT',
        attempts: 7,
        successes: 6,
        failures: 1,
        lastUsedAt: NOW - 5000,
        lastFailureCode: 'RATE_LIMIT',
        usage: {
          rolling: { percent: 42, status: 'ok', resetsAt: NOW + 3600000 },
          weekly: { percent: 60, status: 'ok', resetsAt: NOW + 86400000 },
          monthly: { percent: 96, status: 'rate-limited', resetsAt: NOW + 172800000 },
        },
        usageCheckedAt: NOW - 1000,
        usageErrorAt: undefined,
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
}

function fakePoolController() {
  const pool = {
    refreshCalls: [],
    snapshotValue: mainSnapshot(),
    async refresh(force) {
      this.refreshCalls.push(force)
    },
    snapshot() {
      return this.snapshotValue
    },
  }
  return pool
}

function fakeCredentials(initial = {}, { failSet = false, failUnset = false } = {}) {
  const store = new Map()
  for (const [ref, value] of Object.entries(initial)) store.set(ref, value)
  const calls = []
  return {
    store,
    calls,
    async describe(ref) {
      calls.push(['describe', ref])
      if (!store.has(ref)) return { configured: false, writable: true }
      const value = store.get(ref)
      return { configured: true, source: 'file', writable: true, masked: `${value.slice(0, 3)}…${value.slice(-4)}` }
    },
    async set(ref, value) {
      calls.push(['set', ref])
      if (failSet) throw new Error('disk full')
      store.set(ref, value)
    },
    async unset(ref) {
      calls.push(['unset', ref])
      if (failUnset) throw new Error('permission denied')
      store.delete(ref)
    },
  }
}

function makeHarness(options = {}) {
  const hasPool = Object.prototype.hasOwnProperty.call(options, 'pool')
  const hasCredentials = Object.prototype.hasOwnProperty.call(options, 'credentials')
  const state = {
    config: options.config ?? baseConfig(),
    pool: hasPool ? options.pool : fakePoolController(),
    credentials: hasCredentials ? options.credentials : fakeCredentials({ OPENCODE_GO_API_KEY: MAIN_SECRET }),
    events: [],
    edits: [],
    failEdit: options.failEdit ?? false,
    editor: undefined,
    entry: options.entry === undefined ? { id: 'opencode-go-session-header' } : options.entry,
  }
  if (options.noEditor !== true) {
    state.editor = {
      async edit(entry, change) {
        state.events.push('edit')
        if (state.failEdit) throw new Error('row is overridden by a higher layer')
        const current = structuredClone(state.config)
        const next = change(current)
        state.edits.push({ entry, next })
        state.config = next
      },
    }
  }
  const service = createAdminService({
    getPool: () => state.pool,
    getConfig: () => state.config,
    getCredentials: () => state.credentials,
    getEditor: () => state.editor,
    entry: state.entry,
    env: options.env ?? {},
    now: () => NOW,
    logger: { warn: () => {} },
  })
  return { service, state }
}

function validSettings() {
  return {
    poolEnabled: false,
    strategy: 'fill-first',
    stickySessions: true,
    usageProbe: { enabled: false, intervalMs: 120000, thresholdPercent: 80, timeoutMs: 3000 },
    cooldowns: { rateLimitCooldownMs: 120000, quotaCooldownMs: 600000, authCooldownMs: 7200000 },
  }
}

async function expectAdminError(promise, code, status) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof AdminError)
    assert.equal(error.code, code)
    if (status !== undefined) assert.equal(error.status, status)
    return true
  })
}

// ── overview ────────────────────────────────────────────────────────────────

await check('overview reports secret-free account, cooldown, request and usage facts', async () => {
  const { service, state } = makeHarness()
  const overview = await service.overview()
  const serialized = JSON.stringify(overview)
  assert.equal(serialized.includes(MAIN_SECRET), false)
  assert.equal(serialized.includes(BACKUP_SECRET), false)
  assert.deepEqual(state.pool.refreshCalls, [false])
  assert.equal(overview.now, NOW)
  assert.equal(overview.pool.active, true)
  assert.equal(overview.pool.enabled, true)
  assert.equal(overview.capabilities.canEditConfig, true)
  assert.equal(overview.capabilities.canManageCredentials, true)
  assert.equal(overview.accounts.length, 2)
  const [main, backup] = overview.accounts
  assert.equal(main.id, 'main')
  assert.equal(main.configured, true)
  assert.equal(main.cooling, true)
  assert.equal(main.cooldownCode, 'RATE_LIMIT')
  assert.equal(main.cooldownUntil, NOW + 120000)
  assert.equal(main.attempts, 7)
  assert.equal(main.successes, 6)
  assert.equal(main.failures, 1)
  assert.equal(main.usage.weekly.percent, 60)
  assert.equal(main.usage.monthly.status, 'rate-limited')
  assert.equal(main.credential.source, 'file')
  assert.equal(main.credential.configured, true)
  assert.equal(main.credential.masked, 'sk-…1111')
  assert.equal(backup.configured, false)
  assert.equal(backup.credential.configured, false)
  assert.equal(backup.attempts, 0)
  assert.equal(overview.settings.poolEnabled, true)
  assert.equal(overview.settings.usageProbe.intervalMs, 60000)
  assert.equal(overview.settings.cooldowns.authCooldownMs, 86400000)
})

await check('overview falls back to environment presence when no credentials service is mounted', async () => {
  const env = { OPENCODE_GO_API_KEY: MAIN_SECRET }
  const { service } = makeHarness({ credentials: undefined, env })
  const overview = await service.overview()
  const main = overview.accounts.find((account) => account.id === 'main')
  assert.equal(main.configured, true)
  assert.equal(main.credential.source, 'env')
  assert.equal(main.credential.writable, false)
  assert.equal(overview.capabilities.canManageCredentials, false)
  assert.equal(JSON.stringify(overview).includes(MAIN_SECRET), false)
})

await check('overview reflects disabled pools and missing configuration without losing accounts', async () => {
  const config = baseConfig()
  config.pool.enabled = false
  const { service, state } = makeHarness({ config, pool: undefined })
  const overview = await service.overview()
  assert.equal(overview.pool.active, false)
  assert.equal(overview.pool.enabled, false)
  assert.equal(overview.settings.poolEnabled, false)
  assert.equal(overview.accounts.length, 2)
  assert.equal(overview.accounts[0].configured, true)
  assert.equal(overview.accounts[0].attempts, 0)
  await expectAdminError(service.refresh(), 'POOL_INACTIVE', 409)
  assert.equal(state.pool, undefined)
})

await check('refresh forces a usage probe and keeps secrets out of the response', async () => {
  const { service, state } = makeHarness()
  const overview = await service.refresh()
  assert.deepEqual(state.pool.refreshCalls, [true])
  assert.equal(overview.accounts[0].usage.monthly.percent, 96)
  assert.equal(JSON.stringify(overview).includes(MAIN_SECRET), false)
})

// ── credentials ─────────────────────────────────────────────────────────────

await check('setting the second key stores it in the credential service and returns a refreshed secret-free overview', async () => {
  const { service, state } = makeHarness()
  const overview = await service.changeCredential({
    action: 'set',
    apiKeyEnv: 'OPENCODE_GO_API_KEY_2',
    value: `  ${BACKUP_SECRET}  `,
  })
  assert.equal(state.credentials.store.get('OPENCODE_GO_API_KEY_2'), BACKUP_SECRET)
  assert.deepEqual(state.credentials.calls.filter(([name]) => name === 'set'), [['set', 'OPENCODE_GO_API_KEY_2']])
  assert.deepEqual(state.pool.refreshCalls, [false])
  const serialized = JSON.stringify(overview)
  assert.equal(serialized.includes(BACKUP_SECRET), false)
  assert.equal(serialized.includes(MAIN_SECRET), false)
  const backup = overview.accounts.find((account) => account.id === 'backup')
  assert.equal(backup.configured, true)
  assert.equal(backup.credential.source, 'file')
  assert.equal(backup.credential.masked, 'sk-…2222')
  assert.equal(state.config.pool.accounts[1].apiKeyEnv, 'OPENCODE_GO_API_KEY_2')
  assert.equal(Object.values(state.config).includes(BACKUP_SECRET), false)
})

await check('unsetting a credential removes the stored key and leaves the value out of every response', async () => {
  const { service, state } = makeHarness()
  await service.changeCredential({ action: 'set', ref: 'OPENCODE_GO_API_KEY_2', value: BACKUP_SECRET })
  const overview = await service.changeCredential({ action: 'unset', apiKeyEnv: 'OPENCODE_GO_API_KEY_2' })
  assert.equal(state.credentials.store.has('OPENCODE_GO_API_KEY_2'), false)
  const backup = overview.accounts.find((account) => account.id === 'backup')
  assert.equal(backup.configured, false)
  assert.equal(JSON.stringify(overview).includes(BACKUP_SECRET), false)
})

await check('credential writes reject unknown refs, invalid values and absent services without echoing the value', async () => {
  const { service, state } = makeHarness()
  await expectAdminError(
    service.changeCredential({ action: 'set', apiKeyEnv: 'SOME_OTHER_KEY', value: BACKUP_SECRET }),
    'UNKNOWN_CREDENTIAL_REF', 404,
  )
  await expectAdminError(
    service.changeCredential({ action: 'delete', apiKeyEnv: 'OPENCODE_GO_API_KEY_2' }),
    'INVALID_ACTION', 400,
  )
  for (const value of ['', '   ', 'sk-with space', 'sk-with\nnewline', 'sk-with\u0000null']) {
    await expectAdminError(
      service.changeCredential({ action: 'set', apiKeyEnv: 'OPENCODE_GO_API_KEY_2', value }),
      'INVALID_CREDENTIAL_VALUE', 400,
    )
  }
  assert.equal(state.credentials.calls.some(([name]) => name === 'set'), false)
  const noCredentials = makeHarness({ credentials: undefined })
  await expectAdminError(
    noCredentials.service.changeCredential({ action: 'set', apiKeyEnv: 'OPENCODE_GO_API_KEY_2', value: BACKUP_SECRET }),
    'CREDENTIALS_UNAVAILABLE', 503,
  )
})

await check('a credential store write failure surfaces as a failed request while the old key stays resolved', async () => {
  const credentials = fakeCredentials({ OPENCODE_GO_API_KEY: MAIN_SECRET }, { failSet: true })
  const { service } = makeHarness({ credentials })
  await expectAdminError(
    service.changeCredential({ action: 'set', apiKeyEnv: 'OPENCODE_GO_API_KEY_2', value: BACKUP_SECRET }),
    'CREDENTIAL_WRITE_FAILED', 500,
  )
  assert.equal(credentials.store.has('OPENCODE_GO_API_KEY_2'), false)

  const busyCredentials = fakeCredentials({ OPENCODE_GO_API_KEY: MAIN_SECRET })
  busyCredentials.set = async () => {
    const error = new Error('atomic-write: timed out waiting for the writer lock')
    error.code = 'FILE_LOCK_TIMEOUT'
    throw error
  }
  const busy = makeHarness({ credentials: busyCredentials })
  await expectAdminError(
    busy.service.changeCredential({ action: 'set', apiKeyEnv: 'OPENCODE_GO_API_KEY_2', value: BACKUP_SECRET }),
    'CREDENTIAL_STORE_BUSY', 503,
  )
})

// ── settings ────────────────────────────────────────────────────────────────

await check('saveSettings updates only pool settings and preserves every unrelated config field', async () => {
  const { service, state } = makeHarness()
  const before = structuredClone(state.config)
  const payload = validSettings()
  const result = await service.saveSettings({ settings: payload })
  assert.deepEqual(result, { ok: true, reloaded: true })
  assert.equal(state.edits.length, 1)
  assert.equal(state.edits[0].entry, state.entry)
  const saved = state.config
  for (const key of ['providers', 'mode', 'debug', 'enabled', 'route', 'displayName', 'baseURL', 'apiKeyEnv', 'anonymous', 'includeAll', 'headers', 'channels']) {
    assert.deepEqual(saved[key], before[key], `${key} should be preserved`)
  }
  assert.deepEqual(saved.pool.accounts, before.pool.accounts)
  assert.deepEqual(saved.pool.providers, before.pool.providers)
  assert.equal(saved.pool.enabled, false)
  assert.equal(saved.pool.strategy, 'fill-first')
  assert.equal(saved.pool.stickySessions, true)
  assert.equal(saved.pool.usageProbe.enabled, false)
  assert.equal(saved.pool.usageProbe.url, 'https://opencode.ai/zen/go/v1/usage')
  assert.equal(saved.pool.usageProbe.intervalMs, 120000)
  assert.equal(saved.pool.usageProbe.thresholdPercent, 80)
  assert.equal(saved.pool.usageProbe.timeoutMs, 3000)
  assert.equal(saved.pool.rateLimitCooldownMs, 120000)
  assert.equal(saved.pool.quotaCooldownMs, 600000)
  assert.equal(saved.pool.authCooldownMs, 7200000)
  const overview = await service.overview()
  assert.equal(overview.settings.strategy, 'fill-first')
  assert.equal(overview.settings.usageProbe.enabled, false)
})

await check('saveSettings creates a pool block with defaults when the plugin had none', async () => {
  const config = baseConfig()
  delete config.pool
  const { service, state } = makeHarness({ config, pool: undefined })
  await service.saveSettings({
    settings: {
      poolEnabled: true,
      strategy: 'round-robin',
      stickySessions: true,
      usageProbe: { enabled: true, intervalMs: 60000, thresholdPercent: 95, timeoutMs: 5000 },
      cooldowns: { rateLimitCooldownMs: 600000, quotaCooldownMs: 1800000, authCooldownMs: 86400000 },
    },
  })
  assert.equal(state.config.pool.enabled, true)
  assert.equal(state.config.pool.usageProbe.url, 'https://opencode.ai/zen/go/v1/usage')
  assert.deepEqual(state.config.pool.accounts, [])
  assert.deepEqual(state.config.pool.providers, ['opencode-go'])
})

await check('saveSettings rejects out-of-range values and read-only profiles before editing', async () => {
  const cases = [
    [(s) => { s.usageProbe.thresholdPercent = 0 }, 'INVALID_PROBE_THRESHOLD'],
    [(s) => { s.usageProbe.thresholdPercent = 101 }, 'INVALID_PROBE_THRESHOLD'],
    [(s) => { s.usageProbe.thresholdPercent = 95.5 }, 'INVALID_PROBE_THRESHOLD'],
    [(s) => { s.usageProbe.intervalMs = 4999 }, 'INVALID_PROBE_INTERVAL'],
    [(s) => { s.usageProbe.timeoutMs = 100 }, 'INVALID_PROBE_TIMEOUT'],
    [(s) => { s.cooldowns.rateLimitCooldownMs = 59999 }, 'INVALID_COOLDOWN'],
    [(s) => { s.cooldowns.authCooldownMs = 86400001 }, 'INVALID_COOLDOWN'],
    [(s) => { s.strategy = 'random' }, 'INVALID_SETTINGS'],
    [(s) => { s.poolEnabled = 'yes' }, 'INVALID_SETTINGS'],
  ]
  for (const [mutate, code] of cases) {
    const { service, state } = makeHarness()
    const settings = validSettings()
    mutate(settings)
    await expectAdminError(service.saveSettings({ settings }), code, 400)
    assert.equal(state.edits.length, 0, `${code} must not edit config`)
  }
  const noEditor = makeHarness({ noEditor: true })
  await expectAdminError(noEditor.service.saveSettings({ settings: validSettings() }), 'CONFIG_UNAVAILABLE', 409)
  const failing = makeHarness({ failEdit: true })
  await expectAdminError(failing.service.saveSettings({ settings: validSettings() }), 'CONFIG_SAVE_FAILED', 409)
})

// ── add / remove accounts ───────────────────────────────────────────────────

await check('addAccount appends a credential reference without storing any key material', async () => {
  const { service, state } = makeHarness()
  const result = await service.addAccount({ id: 'third', apiKeyEnv: 'OPENCODE_GO_API_KEY_3' })
  assert.deepEqual(result, {
    ok: true,
    reloaded: true,
    account: { id: 'third', apiKeyEnv: 'OPENCODE_GO_API_KEY_3' },
  })
  assert.deepEqual(state.config.pool.accounts.map((account) => account.id), ['main', 'backup', 'third'])
  assert.equal(state.edits.length, 1)
  assert.equal(JSON.stringify(state.config).includes('sk-'), false)
  assert.equal(state.events.includes('set'), false)
})

await check('addAccount validates ids and refs and rejects duplicates', async () => {
  const { service, state } = makeHarness()
  await expectAdminError(service.addAccount({ id: 'main', apiKeyEnv: 'NEW_REF' }), 'ACCOUNT_ID_EXISTS', 409)
  await expectAdminError(service.addAccount({ id: 'other', apiKeyEnv: 'OPENCODE_GO_API_KEY' }), 'CREDENTIAL_REF_EXISTS', 409)
  await expectAdminError(service.addAccount({ id: 'has space', apiKeyEnv: 'NEW_REF' }), 'INVALID_ACCOUNT_ID', 400)
  await expectAdminError(service.addAccount({ id: '', apiKeyEnv: 'NEW_REF' }), 'INVALID_ACCOUNT_ID', 400)
  await expectAdminError(service.addAccount({ id: 'other', apiKeyEnv: '1BAD' }), 'INVALID_CREDENTIAL_REF', 400)
  await expectAdminError(service.addAccount({ id: 'other', apiKeyEnv: 'bad-ref' }), 'INVALID_CREDENTIAL_REF', 400)
  assert.equal(state.edits.length, 0)
})

await check('addAccount initializes an absent pool block and allows shorthand accounts', async () => {
  const config = baseConfig()
  delete config.pool
  const { service, state } = makeHarness({ config, pool: undefined })
  const result = await service.addAccount({ id: 'main', apiKeyEnv: 'OPENCODE_GO_API_KEY' })
  assert.equal(result.ok, true)
  assert.equal(state.config.pool.enabled, true)
  assert.deepEqual(state.config.pool.accounts, [{ id: 'main', apiKeyEnv: 'OPENCODE_GO_API_KEY' }])
  assert.deepEqual(state.config.pool.providers, ['opencode-go'])

  const shorthand = baseConfig()
  shorthand.pool.accounts = ['OPENCODE_GO_API_KEY']
  const second = makeHarness({ config: shorthand })
  await second.service.addAccount({ id: 'second', apiKeyEnv: 'OPENCODE_GO_API_KEY_2' })
  assert.equal(second.state.config.pool.accounts.length, 2)
  assert.deepEqual(second.state.config.pool.accounts, ['OPENCODE_GO_API_KEY', { id: 'second', apiKeyEnv: 'OPENCODE_GO_API_KEY_2' }])
  await expectAdminError(
    second.service.addAccount({ id: 'dup', apiKeyEnv: 'OPENCODE_GO_API_KEY' }),
    'CREDENTIAL_REF_EXISTS', 409,
  )
})

await check('removeAccount with clearCredential removes config first, then clears the stored secret', async () => {
  const { service, state } = makeHarness()
  await service.changeCredential({ action: 'set', apiKeyEnv: 'OPENCODE_GO_API_KEY_2', value: BACKUP_SECRET })
  const originalUnset = state.credentials.unset.bind(state.credentials)
  state.credentials.unset = async (ref) => {
    state.events.push('unset')
    return originalUnset(ref)
  }
  state.events.length = 0
  const result = await service.removeAccount({ id: 'backup', clearCredential: true })
  assert.deepEqual(result, {
    ok: true,
    reloaded: true,
    removed: { id: 'backup', apiKeyEnv: 'OPENCODE_GO_API_KEY_2' },
    credentialCleared: true,
  })
  assert.deepEqual(state.events, ['edit', 'unset'])
  assert.deepEqual(state.config.pool.accounts.map((account) => account.id), ['main'])
  assert.equal(state.credentials.store.has('OPENCODE_GO_API_KEY_2'), false)
  assert.equal(state.credentials.store.has('OPENCODE_GO_API_KEY'), true)
})

await check('removeAccount keeps the stored credential by default and supports shorthand rows', async () => {
  const config = baseConfig()
  config.pool.accounts = ['OPENCODE_GO_API_KEY', { id: 'backup', apiKeyEnv: 'OPENCODE_GO_API_KEY_2' }]
  const { service, state } = makeHarness({ config })
  await service.changeCredential({ action: 'set', apiKeyEnv: 'OPENCODE_GO_API_KEY_2', value: BACKUP_SECRET })
  const result = await service.removeAccount({ id: 'backup' })
  assert.equal(result.credentialCleared, undefined)
  assert.equal(state.credentials.store.get('OPENCODE_GO_API_KEY_2'), BACKUP_SECRET)
  assert.deepEqual(state.config.pool.accounts, ['OPENCODE_GO_API_KEY'])

  const second = makeHarness({ config })
  const removedMain = await second.service.removeAccount({ id: 'OPENCODE_GO_API_KEY' })
  assert.equal(removedMain.removed.apiKeyEnv, 'OPENCODE_GO_API_KEY')
  assert.deepEqual(second.state.config.pool.accounts, [{ id: 'backup', apiKeyEnv: 'OPENCODE_GO_API_KEY_2' }])
})

await check('removeAccount reports missing accounts, shared refs, unavailable services and post-edit clear failures', async () => {
  const missing = makeHarness()
  await expectAdminError(missing.service.removeAccount({ id: 'nope' }), 'ACCOUNT_NOT_FOUND', 404)
  assert.equal(missing.state.edits.length, 0)

  const shared = baseConfig()
  shared.pool.accounts = [
    { id: 'main', apiKeyEnv: 'OPENCODE_GO_API_KEY' },
    { id: 'backup', apiKeyEnv: 'OPENCODE_GO_API_KEY' },
  ]
  const sharedHarness = makeHarness({ config: shared })
  const sharedResult = await sharedHarness.service.removeAccount({ id: 'backup', clearCredential: true })
  assert.equal(sharedResult.credentialCleared, undefined)
  assert.equal(sharedHarness.state.credentials.calls.some(([name]) => name === 'unset'), false)
  assert.equal(sharedHarness.state.credentials.store.has('OPENCODE_GO_API_KEY'), true)

  const noCreds = makeHarness({ credentials: undefined })
  await expectAdminError(
    noCreds.service.removeAccount({ id: 'backup', clearCredential: true }),
    'CREDENTIALS_UNAVAILABLE', 503,
  )
  assert.equal(noCreds.state.edits.length, 0)

  const failing = makeHarness()
  failing.state.credentials.unset = async () => { throw new Error('permission denied') }
  const result = await failing.service.removeAccount({ id: 'backup', clearCredential: true })
  assert.equal(result.ok, true)
  assert.equal(result.credentialCleared, false)
  assert.equal(result.warning.code, 'CREDENTIAL_CLEAR_FAILED')
  assert.equal(result.warning.message, 'permission denied')
  assert.equal(failing.state.config.pool.accounts.length, 1)
})

// ── HTTP route layer ────────────────────────────────────────────────────────

function rawRequest(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path, method, headers }, (response) => {
      let data = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { data += chunk })
      response.on('end', () => {
        let json
        try { json = JSON.parse(data) } catch { json = undefined }
        resolve({ status: response.statusCode, headers: response.headers, body: data, json })
      })
    })
    request.on('error', reject)
    if (body !== undefined) request.write(body)
    request.end()
  })
}

await check('loopback fence requires loopback socket, loopback Host, same-origin markers', async () => {
  const base = { socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:41438' } }
  assert.equal(isLoopbackRequest(base), true)
  assert.equal(isLoopbackRequest({ ...base, socket: { remoteAddress: '::ffff:127.0.0.1' } }), true)
  assert.equal(isLoopbackRequest({ ...base, socket: { remoteAddress: '::1' } }), true)
  assert.equal(isLoopbackRequest({ ...base, socket: { remoteAddress: '192.168.1.10' } }), false)
  assert.equal(isLoopbackRequest({ ...base, headers: { host: '192.168.1.10:41438' } }), false)
  assert.equal(isLoopbackRequest({ ...base, headers: { host: 'evil.example' } }), false)
  assert.equal(isLoopbackRequest({ ...base, headers: { host: 'localhost:41438' } }), true)
  assert.equal(isLoopbackRequest({ ...base, headers: { ...base.headers, origin: 'http://127.0.0.1:41438' } }), true)
  assert.equal(isLoopbackRequest({ ...base, headers: { ...base.headers, origin: 'http://evil.example' } }), false)
  assert.equal(isLoopbackRequest({ ...base, headers: { ...base.headers, 'sec-fetch-site': 'cross-site' } }), false)
  assert.equal(isLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: {} }), false)
})

await check('management routes mount on webServer and serve overview, refresh, key writes and config errors', async () => {
  const routes = new Map()
  const disposers = []
  let cleaned = false
  const webServer = {
    register(route) {
      const key = `${route.kind} ${route.path}`
      assert.equal(routes.has(key), false)
      routes.set(key, route)
      return () => {
        routes.delete(key)
        disposers.push(key)
      }
    },
  }
  const state = {
    config: baseConfig(),
    pool: fakePoolController(),
    credentials: fakeCredentials({ OPENCODE_GO_API_KEY: MAIN_SECRET }),
    entry: { id: 'opencode-go-session-header' },
  }
  state.editor = {
    async edit() { throw new Error('not used') },
  }
  const cleanup = []
  const ctx = {
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    fiber: { entry: state.entry },
    webServer,
    get(name) {
      if (name === 'webServer') return webServer
      if (name === 'credentials') return state.credentials
      if (name === 'configEditor') return state.editor
      return undefined
    },
    inject(deps, callback) {
      if (deps.includes('webServer') && webServer !== undefined) callback(ctx)
    },
    effect(fn) {
      const dispose = fn()
      cleanup.push(dispose)
      return dispose
    },
  }
  registerAdminRoutes(ctx, { pool: state.pool, config: state.config })
  assert.deepEqual([...routes.keys()].sort(), [
    `exact ${ADMIN_API_PREFIX}/config`,
    `exact ${ADMIN_API_PREFIX}/credential`,
    `exact ${ADMIN_API_PREFIX}/overview`,
    `exact ${ADMIN_API_PREFIX}/refresh`,
  ].sort())
  assert.equal(cleanup.length, 1)

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname
    const route = routes.get(`exact ${pathname}`)
    if (route === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    Promise.resolve(route.handler(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const overview = await rawRequest(port, `${ADMIN_API_PREFIX}/overview`)
    assert.equal(overview.status, 200)
    assert.equal(overview.headers['cache-control'], 'no-store')
    assert.equal(overview.json.ok, true)
    assert.equal(overview.json.accounts.length, 2)
    assert.equal(overview.body.includes(MAIN_SECRET), false)
    assert.equal(state.pool.refreshCalls.at(-1), false)

    const refreshed = await rawRequest(port, `${ADMIN_API_PREFIX}/refresh`, { method: 'POST' })
    assert.equal(refreshed.status, 200)
    assert.equal(refreshed.json.ok, true)
    assert.equal(state.pool.refreshCalls.at(-1), true)

    const setKey = await rawRequest(port, `${ADMIN_API_PREFIX}/credential`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'set', apiKeyEnv: 'OPENCODE_GO_API_KEY_2', value: BACKUP_SECRET }),
    })
    assert.equal(setKey.status, 200)
    assert.equal(setKey.json.ok, true)
    assert.equal(setKey.body.includes(BACKUP_SECRET), false)
    assert.equal(state.credentials.store.get('OPENCODE_GO_API_KEY_2'), BACKUP_SECRET)
    assert.equal(setKey.json.accounts.find((account) => account.id === 'backup').configured, true)

    const invalidKey = await rawRequest(port, `${ADMIN_API_PREFIX}/credential`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'set', apiKeyEnv: 'OPENCODE_GO_API_KEY_2', value: 'bad value' }),
    })
    assert.equal(invalidKey.status, 400)
    assert.equal(invalidKey.json.ok, false)
    assert.equal(invalidKey.json.code, 'INVALID_CREDENTIAL_VALUE')
    assert.equal(invalidKey.body.includes('bad value'), false)

    const unknownRef = await rawRequest(port, `${ADMIN_API_PREFIX}/credential`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'set', apiKeyEnv: 'NOT_OURS', value: BACKUP_SECRET }),
    })
    assert.equal(unknownRef.status, 404)
    assert.equal(unknownRef.json.code, 'UNKNOWN_CREDENTIAL_REF')
    assert.equal(unknownRef.body.includes(BACKUP_SECRET), false)

    const badJson = await rawRequest(port, `${ADMIN_API_PREFIX}/config`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad',
    })
    assert.equal(badJson.status, 400)
    assert.equal(badJson.json.code, 'INVALID_JSON')

    const unknownAction = await rawRequest(port, `${ADMIN_API_PREFIX}/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'drop-everything' }),
    })
    assert.equal(unknownAction.status, 400)
    assert.equal(unknownAction.json.code, 'INVALID_ACTION')

    const wrongMethod = await rawRequest(port, `${ADMIN_API_PREFIX}/overview`, { method: 'POST' })
    assert.equal(wrongMethod.status, 405)
    assert.equal(wrongMethod.json.code, 'METHOD_NOT_ALLOWED')

    const badHost = await rawRequest(port, `${ADMIN_API_PREFIX}/overview`, {
      headers: { host: 'evil.example' },
    })
    assert.equal(badHost.status, 403)
    assert.equal(badHost.json.code, 'FORBIDDEN')

    const crossOrigin = await rawRequest(port, `${ADMIN_API_PREFIX}/overview`, {
      headers: { origin: 'http://evil.example' },
    })
    assert.equal(crossOrigin.status, 403)

    const tooLarge = await rawRequest(port, `${ADMIN_API_PREFIX}/credential`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'set', apiKeyEnv: 'OPENCODE_GO_API_KEY_2', value: 'x'.repeat(40 * 1024) }),
    })
    assert.equal(tooLarge.status, 413)
    assert.equal(tooLarge.json.code, 'BODY_TOO_LARGE')
    assert.equal(tooLarge.body.includes('x'.repeat(100)), false)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    for (const dispose of cleanup) dispose()
    cleaned = true
  }
  assert.equal(cleaned, true)
  assert.equal(routes.size, 0)
  assert.equal(disposers.length, 4)
})

await check('registerAdminRoutes stays a no-op without an optional web server', async () => {
  let injected
  const ctx = {
    logger: { warn() {} },
    fiber: { entry: {} },
    get() { return undefined },
    inject(deps, _callback) { injected = deps },
    effect() { throw new Error('must not register when no webServer exists') },
  }
  assert.equal(registerAdminRoutes(ctx, { pool: undefined, config: {} }), undefined)
  assert.deepEqual(injected, ['webServer'])
})

await check('registerAdminRoutes mounts when webServer becomes available after activation', async () => {
  const routes = new Map()
  let callback
  const ctx = {
    logger: { warn() {} },
    fiber: { entry: { id: 'opencode-go-session-header' } },
    get() { return undefined },
    inject(deps, fn) {
      assert.deepEqual(deps, ['webServer'])
      callback = fn
    },
    effect() { throw new Error('parent context must not register routes before webServer exists') },
  }
  assert.equal(registerAdminRoutes(ctx, { pool: undefined, config: {} }), undefined)
  assert.equal(typeof callback, 'function')
  const webServer = {
    register(route) {
      routes.set(route.path, route)
      return () => { routes.delete(route.path) }
    },
  }
  const childEffectCleanups = []
  const webCtx = {
    webServer,
    effect(fn) {
      const dispose = fn()
      childEffectCleanups.push(dispose)
      return dispose
    },
  }
  callback(webCtx)
  assert.deepEqual([...routes.keys()].sort(), [
    `${ADMIN_API_PREFIX}/config`,
    `${ADMIN_API_PREFIX}/credential`,
    `${ADMIN_API_PREFIX}/overview`,
    `${ADMIN_API_PREFIX}/refresh`,
  ].sort())
  assert.equal(childEffectCleanups.length, 1)
  childEffectCleanups[0]()
  assert.equal(routes.size, 0)
})

if (failures.length > 0) {
  console.error(`\n${failures.length} admin test(s) failed`)
  process.exitCode = 1
} else {
  console.log('\nall admin tests passed')
}
