// Automatic OpenCode Go model-list sync.
//
// The upstream `/models` document is the authority for which chat models the
// account can pick. The plugin periodically reconciles the configured pi-ai
// provider list with that document through DSH's config editor, preserving
// existing entry order/names and user fields for models that still exist.

import { isDeepStrictEqual } from 'node:util'

export const DEFAULT_MODEL_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000
export const DEFAULT_MODEL_SYNC_PROVIDER = 'opencode-go'
export const DEFAULT_MODEL_SYNC_ENTRY_ID = 'llm-pi-ai'
export const DEFAULT_MODEL_SYNC_URL = 'https://opencode.ai/inference/go/v1/models'
export const DEFAULT_MODEL_SYNC_API_KEY_ENV = 'OPENCODE_GO_API_KEY'

// Snapshot of the chat models in pi-ai's installed `opencode-go` catalog. Those
// ids inherit protocol/compat/reasoning metadata, so only newer upstream ids
// need an explicit protocol below.
const INSTALLED_CHAT_MODELS = new Set([
  'beam-contributor', 'claude-haiku-5-5', 'deepseek-v4-pro', 'deepseek-v4.1-flash',
  'gemini-4-argon', 'glm-5.3', 'glm-5.3-flash', 'glm-5.4', 'gpt-5.6-luna', 'gpt-6-luna',
  'grok-4.7', 'hy4', 'hy4-flash', 'iceman-contributor-free', 'kimi-k3', 'kimi-k3.1-pro',
  'longcat-2.5', 'minimax-m3', 'minimax-m3.1-flash', 'minimax-m4', 'mimo-v2.6-flash',
  'mimo-v2.6-pro', 'muse-ember-1.1-free', 'muse-spark-1.2-contributor',
  'muse-spark-1.3-contributor', 'qwen3.7-plus', 'qwen3.8-flash', 'qwen3.8-max', 'qwen4-max',
  'step-5', 'subq-savant-1.4-free',
])

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function positiveInt(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/** Resolve the optional `modelSync` config block (off unless enabled). */
export function resolveModelSyncConfig(raw) {
  if (raw === undefined || raw === null || raw === false) return undefined
  if (raw !== true && (typeof raw !== 'object' || Array.isArray(raw))) return undefined
  const source = raw === true ? {} : raw
  if (source.enabled === false) return undefined
  return {
    intervalMs: positiveInt(source.intervalMs) ?? DEFAULT_MODEL_SYNC_INTERVAL_MS,
    entryId: nonEmptyString(source.entryId) ?? DEFAULT_MODEL_SYNC_ENTRY_ID,
    provider: nonEmptyString(source.provider) ?? DEFAULT_MODEL_SYNC_PROVIDER,
    url: nonEmptyString(source.url),
    apiKeyEnv: nonEmptyString(source.apiKeyEnv),
    includeFree: source.includeFree !== false,
  }
}

function inputModalities(raw) {
  const source = Array.isArray(raw?.modalities?.input) ? raw.modalities.input : []
  const out = []
  const text = source.length === 0 || source.some((value) => String(value).toLowerCase().startsWith('text'))
  if (text) out.push('text')
  if (source.some((value) => {
    const lower = String(value).toLowerCase()
    return lower === 'image' || lower.startsWith('image/')
  })) out.push('image')
  return out.length > 0 ? out : ['text']
}

function isChatModel(raw, includeFree) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return false
  const id = nonEmptyString(raw.id)
  if (id === undefined) return false
  if (raw.type !== undefined && raw.type !== 'chat') return false
  const output = raw.modalities?.output
  if (Array.isArray(output) && output.length > 0 && !output.some((value) => String(value).toLowerCase().startsWith('text'))) {
    return false
  }
  if (raw.capabilities?.tools?.supported === false) return false
  if (!includeFree && (/-free$/i.test(id) || /-free-/i.test(id))) return false
  return true
}

/**
 * Build the next pi-ai `models` array from an upstream `/models` document.
 * Existing models keep their relative order, names and extra fields; newly
 * advertised models are appended in upstream order; retired ids are dropped.
 */
export function buildSyncedModels(upstreamBody, existingModels, options = {}) {
  const data = Array.isArray(upstreamBody)
    ? upstreamBody
    : (Array.isArray(upstreamBody?.data) ? upstreamBody.data : [])
  const includeFree = options.includeFree !== false
  const upstream = new Map()
  for (const raw of data) {
    if (!isChatModel(raw, includeFree)) continue
    const id = nonEmptyString(raw.id)
    // pi-ai does not describe the protocol of an id its installed catalog
    // lacks on this multi-protocol route, so profile validation would reject
    // it. Sync those once pi-ai ships them (refresh this snapshot then).
    if (id === undefined || upstream.has(id) || !INSTALLED_CHAT_MODELS.has(id)) continue
    upstream.set(id, raw)
  }
  if (upstream.size === 0) return undefined

  const existing = Array.isArray(existingModels) ? existingModels : []
  const existingById = new Map()
  const order = []
  for (const entry of existing) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const id = nonEmptyString(entry.id)
    if (id === undefined || existingById.has(id)) continue
    existingById.set(id, entry)
  }
  // Keep the user's current picker order for models that still exist, then
  // append upstream newcomers. Retired models fall out naturally.
  for (const id of existingById.keys()) {
    if (upstream.has(id)) order.push(id)
  }
  for (const id of upstream.keys()) {
    if (!existingById.has(id)) order.push(id)
  }

  return order.map((id) => {
    const raw = upstream.get(id)
    const previous = existingById.get(id) ?? {}
    const entry = { ...previous }
    entry.id = id
    if (nonEmptyString(entry.name) === undefined) {
      entry.name = nonEmptyString(raw.name) ?? id
    }
    const contextWindow = positiveInt(raw.limit?.context) ?? positiveInt(raw.context_window)
    if (contextWindow !== undefined) entry.contextWindow = contextWindow
    const maxTokens = positiveInt(raw.limit?.output) ?? positiveInt(raw.max_output_tokens)
    if (maxTokens !== undefined) entry.maxTokens = maxTokens
    entry.input = inputModalities(raw)
    return entry
  })
}

function findEntry(configEditor, entryId) {
  const entries = typeof configEditor.entries === 'function' ? configEditor.entries() : []
  return entries.find((entry) => entry?.options?.id === entryId)
    ?? entries.find((entry) => entry?.options?.name === '@deepseek-ai/dsh-llm-pi-ai')
}

function currentConfigFor(configEditor, entry) {
  try {
    const rows = typeof configEditor.configuration === 'function' ? configEditor.configuration() : []
    const row = rows.find((candidate) => candidate?.entry === entry
      || candidate?.entry?.options?.id === entry?.options?.id)
    if (row !== undefined) {
      if (row.entry?.options?.config !== undefined) return row.entry.options.config
      if (row.override !== undefined) return row.override
    }
  } catch {
    // Fall back to the entry's own options below.
  }
  return entry?.options?.config ?? {}
}

/**
 * Fetch the upstream OpenCode Go model list and reconcile the target pi-ai
 * provider's `models` list through the profile config editor.
 *
 * @returns {Promise<{status:'unchanged'|'updated'|'skipped', reason?: string, count?: number, added?: number, removed?: number}>}
 */
export async function syncOpenCodeModels(options) {
  const configEditor = options?.configEditor
  const fetchImpl = options?.fetchImpl
  const logger = options?.logger
  const config = resolveModelSyncConfig(options?.modelSync)
  const warn = (message) => { try { logger?.warn?.(message) } catch { /* diagnostics never fail sync */ } }
  const info = (message) => { try { logger?.info?.(message) } catch { /* diagnostics never fail sync */ } }
  if (config === undefined) return { status: 'skipped', reason: 'disabled' }
  if (configEditor === undefined || configEditor === null
    || typeof configEditor.entries !== 'function' || typeof configEditor.edit !== 'function') {
    warn('[opencode-go-session-header] model sync skipped: configEditor service is unavailable')
    return { status: 'skipped', reason: 'no-config-editor' }
  }
  if (typeof fetchImpl !== 'function') {
    warn('[opencode-go-session-header] model sync skipped: fetch is unavailable')
    return { status: 'skipped', reason: 'no-fetch' }
  }
  const entry = findEntry(configEditor, config.entryId)
  if (entry === undefined) {
    warn(`[opencode-go-session-header] model sync skipped: config entry "${config.entryId}" was not found`)
    return { status: 'skipped', reason: 'no-entry' }
  }
  const rawConfig = currentConfigFor(configEditor, entry)
  const target = rawConfig?.providers?.[config.provider] ?? {}
  const apiKeyEnv = config.apiKeyEnv ?? nonEmptyString(target.apiKeyEnv) ?? DEFAULT_MODEL_SYNC_API_KEY_ENV
  let secret
  try {
    secret = await options.getSecret?.(apiKeyEnv)
  } catch (error) {
    warn(`[opencode-go-session-header] model sync credential lookup failed: ${error?.message ?? String(error)}`)
    return { status: 'skipped', reason: 'credential-error' }
  }
  if (typeof secret !== 'string' || secret.length === 0) {
    warn(`[opencode-go-session-header] model sync skipped: credential "${apiKeyEnv}" is not configured`)
    return { status: 'skipped', reason: 'missing-credential' }
  }
  const baseURL = nonEmptyString(target.baseURL)
  const url = config.url ?? (baseURL === undefined ? DEFAULT_MODEL_SYNC_URL : `${baseURL.replace(/\/+$/, '')}/models`)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  let upstreamBody
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json', authorization: `Bearer ${secret}` },
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    upstreamBody = await response.json()
  } catch (error) {
    const reason = error?.name === 'AbortError' ? 'timed out after 15000ms' : error?.message ?? String(error)
    warn(`[opencode-go-session-header] model sync failed: ${reason}`)
    return { status: 'skipped', reason: 'fetch-failed', detail: reason }
  } finally {
    clearTimeout(timer)
  }

  const existingModels = Array.isArray(target.models) ? target.models : []
  const nextModels = buildSyncedModels(upstreamBody, existingModels, { includeFree: config.includeFree })
  if (nextModels === undefined) {
    warn('[opencode-go-session-header] model sync kept the current list: upstream returned no chat models')
    return { status: 'skipped', reason: 'empty-upstream' }
  }
  if (isDeepStrictEqual(existingModels, nextModels)) {
    return { status: 'unchanged', count: nextModels.length }
  }
  const beforeIds = new Set(existingModels.map((item) => item?.id).filter((id) => typeof id === 'string'))
  const afterIds = new Set(nextModels.map((item) => item.id))
  const added = [...afterIds].filter((id) => !beforeIds.has(id))
  const removed = [...beforeIds].filter((id) => !afterIds.has(id))
  try {
    await configEditor.edit(entry, (current) => {
      const next = structuredClone(current)
      if (next.providers === null || typeof next.providers !== 'object' || Array.isArray(next.providers)) {
        next.providers = {}
      }
      if (next.providers[config.provider] === null || typeof next.providers[config.provider] !== 'object'
        || Array.isArray(next.providers[config.provider])) {
        next.providers[config.provider] = {}
      }
      next.providers[config.provider].models = nextModels
      return next
    })
  } catch (error) {
    const detail = error?.message ?? String(error)
    warn(`[opencode-go-session-header] model sync could not save the profile list: ${detail}`)
    return { status: 'skipped', reason: 'edit-failed', detail }
  }
  info(
    `[opencode-go-session-header] synced ${config.provider} models: ${nextModels.length} total`
    + `${added.length > 0 ? `, added [${added.join(', ')}]` : ''}`
    + `${removed.length > 0 ? `, removed [${removed.join(', ')}]` : ''}`,
  )
  return { status: 'updated', count: nextModels.length, added, removed }
}
