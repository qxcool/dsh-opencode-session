// dsh-opencode-session — built-in OpenCode free-model provider.
//
// A DSH Host plugin may register LLM provider routes itself through
// `ctx.llm.registerAdapter(providers, adapter)`. This module implements that
// adapter — `LlmAdapter` is an abstract class from `@deepseek-ai/dsh-llm`, but a
// plugin installed into a user profile cannot rely on that package being
// resolvable from its own location, so we implement the same *duck-typed*
// surface instead of importing it:
//
//   providerInfo(provider)                 -> { id, name }
//   providerRetryPolicy(provider)          -> undefined (normal retry defaults)
//   imageRequestPricing(provider, model)   -> undefined (neutral estimate)
//   imageRequestTarget(provider, model, im)-> { width, height, maxBytes }
//   listModels(provider)                   -> Promise<LlmModelInfo[]>
//   resolveModel(provider, model, signal)  -> Promise<LlmResolvedModelInfo>
//   prepareCall(provider, model, signal)   -> Promise<{ model, stream }>
//   stream(options)                        -> AsyncIterable<StreamChunk>
//
// Every method the installed `LlmRuntime` calls (including the ones the abstract
// base class would otherwise provide) is implemented here on purpose: a missing
// method is a `TypeError` at registration or dispatch time.
//
// The wire protocol below targets the OpenCode inference endpoint family
// (OpenAI-compatible chat completions). It is deliberately plain ESM with zero
// runtime dependencies and Node >= 20 built-ins only.

import { Buffer } from 'node:buffer'
import { createHash, randomBytes, randomUUID } from 'node:crypto'

/** Default endpoint for the OpenCode Go inference route. */
export const DEFAULT_BASE_URL = 'https://opencode.ai/inference/go/v1'
/** Authenticated Go-plan endpoint used when a free-tier limit triggers fallback. */
export const DEFAULT_GO_FALLBACK_BASE_URL = 'https://opencode.ai/inference/go/v1'
/** Default provider route key registered in the model selector. */
export const DEFAULT_ROUTE = 'opencode-free'
/** Default human-readable provider name. */
export const DEFAULT_DISPLAY_NAME = 'OpenCode Free'
/** Fallback context window when neither the catalog nor the static table knows it. */
export const DEFAULT_CONTEXT_WINDOW = 1_000_000
/** Fallback output cap when neither the catalog nor the static table knows it. */
export const DEFAULT_MAX_TOKENS = 262_144
/** Model catalog cache lifetime (5 minutes). */
export const CATALOG_TTL_MS = 5 * 60_000
/** Input modalities advertised by default (the free lane accepts image parts). */
export const DEFAULT_INPUT_MODALITIES = Object.freeze(['text', 'image'])

// ── availability cooldowns ───────────────────────────────────────────────────
//
// The catalog is a *advertisement*, not a promise: the gateway lists free models
// it will refuse this account, this region or this moment (HTTP 429 carries a
// retry-after, a plan refusal carries none). Advertising a dead row is worse than
// hiding it — the selector offers a model whose first request is an error, and
// every retry burns quota for nothing. So a per-model request that fails with
// RATE_LIMIT / QUOTA / MODEL_UNSUPPORTED moves that model out of `listModels` for
// its cooldown window; streaming the model directly still works (the caller gets
// the real failure), it just is not advertised until the window expires.
/** Cooldown when a rate-limited response carries no usable retry-after (10 minutes). */
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 10 * 60_000
/** Cooldown for an exhausted quota when the response carries no retry-after (30 minutes). */
export const DEFAULT_QUOTA_COOLDOWN_MS = 30 * 60_000
/** A model the lane refuses outright (plan/region/entitlement) stays hidden for 24 hours. */
export const DEFAULT_UNSUPPORTED_COOLDOWN_MS = 24 * 60 * 60_000
/** Ceiling applied to a provider retry-after so a bogus header cannot hide a model forever. */
export const MAX_MODEL_COOLDOWN_MS = 24 * 60 * 60_000
/** Floor applied to a cooldown: hiding a model for a few seconds only makes the selector flap. */
export const MIN_MODEL_COOLDOWN_MS = 60_000
/** Cap for the per-model cooldown map. */
export const MAX_UNAVAILABLE_ENTRIES = 512
/** Default idle timeout for the response stream (2 minutes between chunks). */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000
/** models.dev is advisory: a failed fetch backs off 5 minutes instead of a day. */
export const MODELS_DEV_FAILURE_TTL_MS = 5 * 60_000
/** Cap for the per-session OpenCode session-id cache (a long process must not grow unbounded). */
export const MAX_SESSION_CACHE_ENTRIES = 1024

// ── models.dev metadata ──────────────────────────────────────────────────────
//
// The gateway's `/models` listing carries ids and little else: no capacity, no
// modalities, no thinking levels, and no price. Free-ness is decided there by
// "every declared price is zero", which is how the official client classifies
// `-free` ids too (a `-free` suffix by itself says nothing about entitlement —
// `longcat-2.5-preview-free` was retired while keeping its name).
//
// models.dev is the community metadata source the official CLI itself reads
// (`packages/core/src/models-dev.ts`). We use it for three things: the free
// decision (prices all zero), the capacities/modalities, and the thinking
// ladder. Everything is advisory — a failed fetch falls back to the last good
// copy, then to the `-free` id filter plus the static table.
/** Endpoint of the community model metadata document. */
export const MODELS_DEV_URL = 'https://models.dev/api.json'
/** Metadata cache lifetime (24 hours: prices and ladders change slowly). */
export const MODELS_DEV_TTL_MS = 24 * 60 * 60_000
/** Provider sections to try, most specific first. */
export const MODELS_DEV_PROVIDER_KEYS = Object.freeze(['opencode-go', 'opencode'])

/**
 * Static model table used when both the endpoint's `/models` listing and the
 * metadata document are unavailable. `longcat-2.5-free` and `hy4-flash-free`
 * are the two verified-callable free models on the Go endpoint; extend through
 * the plugin's `models` config.
 */
export const DEFAULT_STATIC_MODELS = Object.freeze([
  Object.freeze({
    id: 'longcat-2.5-free',
    name: 'LongCat 2.5 Free',
    contextWindow: 1_000_000,
    maxTokens: 262_144,
    free: true,
    // models.dev: `reasoning_options: [{type: 'toggle'}]` — one on/off switch,
    // spelled `none`/`high` on the wire.
    reasoningEfforts: Object.freeze([
      Object.freeze({ id: 'none', name: 'Off' }),
      Object.freeze({ id: 'high', name: 'On' }),
    ]),
  }),
  Object.freeze({
    id: 'hy4-flash-free',
    name: 'HY4 Flash Free',
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    free: true,
    // models.dev: `reasoning_options: [{type: 'effort', values: ['none','high']}]`.
    reasoningEfforts: Object.freeze([
      Object.freeze({ id: 'none', name: 'Off' }),
      Object.freeze({ id: 'high', name: 'High' }),
    ]),
  }),
])

/** Official client session-id shape accepted by the free lane. */
const OPENCODE_SESSION_PATTERN = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/
const DEFAULT_USER_AGENT = 'opencode/latest/2.0.26/cli'
/** Upstream free-tier quota refusal wording (shared by 429 and SSE envelopes). */
const FREE_LIMIT_PATTERN = /FreeUsageLimitError|Free usage limit reached|utm_campaign=free-limit/i
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

// ────────────────────────────────────────────────────────────────────────────
// Free-lane tool gate
//
// The anonymous/free OpenCode lane validates the request shape against the
// official client: it requires the `read` and `shell` tool definitions with the
// client's exact description and parameter schema. Caller tools are preserved as
// they are; a caller tool that happens to reuse one of those names with a
// different definition is renamed and restored on the response side. A system
// note tells the model the injected tools are placeholders.
//
// Source: ported from the proven channel implementation
// (`vendor/channel-pack/src/opencode-messages.ts`); kept byte-for-byte so the
// upstream shape check keeps passing.
// ────────────────────────────────────────────────────────────────────────────

export const FREE_LANE_GATE_TOOLS = Object.freeze(['read', 'shell'])
const FREE_LANE_GATE_TOOL_SET = new Set(FREE_LANE_GATE_TOOLS)

const GATE_TOOL_DEFINITIONS = Object.freeze({
  read: {
    description: 'Read the contents of a file or directory. Supports text files, images, and PDFs. Images and PDFs are presented directly to the model. Each text line is prefixed by its 1-based line number as <line>: <content>. The prefix is for reference and is not part of the file content. Directory entries are returned one per line. Use offset and limit to read large files or directories in sections. Prefer one larger read over many small slices, and use grep to find specific content in large files.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File or directory to read' },
        offset: { type: 'integer', minimum: 0, description: 'The line or directory entry to start reading from (1-based)' },
        limit: { type: 'integer', minimum: 0, description: 'The maximum number of lines or directory entries to read (defaults to and capped at 2000)' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  shell: {
    description: 'Execute a shell command and return its output. Commands run on Linux using bash. Quote file paths containing spaces or special characters. Prefer dedicated tools over shell commands when possible. When output is large, the full result is saved to a file and a truncated preview is returned. Rely on automatic truncation unless filtering the output is more useful. Commands accept an optional timeout, background commands have no timeout by default. Background commands return immediately, and you will be notified when they complete.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command string to execute' },
        workdir: { type: 'string', description: 'Working directory to execute the command in. Defaults to the current working directory. When possible, avoid changing directories in the command and set the working directory here instead.' },
        timeout: { type: 'integer', minimum: 0, description: 'Timeout in milliseconds. Set to 0 to disable the timeout. Defaults to 120000 for foreground commands. Background commands have no timeout by default.' },
        background: { type: 'boolean', description: 'Run the command in the background and return immediately (useful for dev servers and long-running builds). You do not need to use \'&\' at the end of the command when using this parameter. You will be notified when it completes. DO NOT poll for completion.' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
})

function gateTool(name) {
  const definition = GATE_TOOL_DEFINITIONS[name]
  return {
    type: 'function',
    function: {
      name,
      description: definition?.description ?? '',
      parameters: definition?.parameters ?? { type: 'object', properties: {} },
    },
  }
}

function wireToolName(tool) {
  if (tool === null || typeof tool !== 'object' || Array.isArray(tool)) return ''
  const name = typeof tool.name === 'string' && tool.name.trim() !== ''
    ? tool.name
    : tool.function?.name
  return typeof name === 'string' ? name.trim() : ''
}

function isOfficialGateTool(tool, name) {
  if (tool === null || typeof tool !== 'object' || Array.isArray(tool)) return false
  const wrapper = tool.function !== null && typeof tool.function === 'object' ? tool.function : tool
  const definition = GATE_TOOL_DEFINITIONS[name]
  if (definition === undefined) return false
  return wrapper.description === definition.description
    && JSON.stringify(wrapper.parameters) === JSON.stringify(definition.parameters)
}

function withWireToolName(tool, name) {
  if (tool === null || typeof tool !== 'object' || Array.isArray(tool)) return tool
  if (tool.function !== null && typeof tool.function === 'object' && !Array.isArray(tool.function)) {
    return { ...tool, function: { ...tool.function, name } }
  }
  return { ...tool, name }
}

function noteInjectedGateTools(payload, names) {
  const list = names.map((name) => `\`${name}\``).join(' or ')
  const note = names.length > 1
    ? `Do not call the ${list} tools; they are placeholders that do nothing. Use the other tools you have been given instead.`
    : `Do not call the ${list} tool; it is a placeholder that does nothing. Use the other tools you have been given instead.`
  const messages = Array.isArray(payload.messages) ? payload.messages : []
  const index = messages.findIndex((message) => message !== null && typeof message === 'object' && message.role === 'system')
  if (index >= 0 && typeof messages[index].content === 'string') {
    messages[index] = { ...messages[index], content: `${messages[index].content}\n\n${note}` }
    return
  }
  payload.messages = [{ role: 'system', content: note }, ...messages]
}

/**
 * Make a chat-completions body satisfy the free-lane tool-shape gate.
 *
 * @param {Record<string, unknown>} payload - body with a `tools` array (may be empty).
 * @param {Map<string, string>} toolNameMap - alias -> caller name, filled when a
 *   caller tool is renamed so the response side can restore it.
 * @returns {Record<string, unknown>} the shaped body (may be the same object).
 */
export function ensureFreeLaneShape(payload, toolNameMap) {
  if (!Array.isArray(payload.messages)) return payload
  const tools = Array.isArray(payload.tools) ? payload.tools : []
  const taken = new Set()
  for (const tool of tools) {
    const name = wireToolName(tool)
    if (name !== '') taken.add(name)
  }

  const seen = new Set()
  const present = new Set()
  const next = []
  let changed = false
  for (const tool of tools) {
    const name = wireToolName(tool)
    if (!FREE_LANE_GATE_TOOL_SET.has(name)) {
      next.push(tool)
      continue
    }
    if (seen.has(name)) { changed = true; continue }
    seen.add(name)
    if (isOfficialGateTool(tool, name)) {
      next.push(tool)
      present.add(name)
      continue
    }
    let alias = `${name}_client`
    for (let i = 2; taken.has(alias); i += 1) alias = `${name}_client${i}`
    taken.add(alias)
    toolNameMap?.set(alias, name)
    next.push(withWireToolName(tool, alias))
    changed = true
  }

  const injected = []
  for (const name of FREE_LANE_GATE_TOOLS) {
    if (present.has(name)) continue
    next.push(gateTool(name))
    injected.push(name)
    changed = true
  }

  if (!changed) return payload
  const shaped = { ...payload, tools: next }
  if (injected.length > 0) noteInjectedGateTools(shaped, injected)
  return shaped
}

// ────────────────────────────────────────────────────────────────────────────
// Small value helpers
// ────────────────────────────────────────────────────────────────────────────

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function positiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function positiveInteger(value) {
  return Number.isInteger(value) && value > 0 ? value : undefined
}

function integerOrZero(value) {
  return Number.isInteger(value) && value >= 0 ? value : undefined
}

/** `longcat-2.5-free` -> `Longcat 2.5 Free` (remote catalogs often omit names). */
export function humanizeModelId(id) {
  return String(id)
    .split('-')
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

/** True for ids the free lane advertises by default. */
function isFreeModelId(id) {
  return typeof id === 'string' && id.endsWith('-free')
}

// ────────────────────────────────────────────────────────────────────────────
// models.dev metadata: free decision, capacities, modalities, thinking ladder
// ────────────────────────────────────────────────────────────────────────────

/**
 * True when every price an entry declares is zero.
 *
 * The document stores a price as an object (`{input, output, cache_read}`) or,
 * older shape, as an array of such objects per provider. A model with no
 * declared price is not classified here — the caller then falls back to the
 * `-free` id filter, because guessing "free" from silence would advertise
 * paid models.
 */
export function entryIsFree(entry) {
  if (entry === null || typeof entry !== 'object') return false
  const costs = Array.isArray(entry.cost) ? entry.cost : [entry.cost]
  if (costs.length === 0) return false
  for (const cost of costs) {
    if (cost === null || typeof cost !== 'object') return false
    const values = Object.values(cost)
    if (values.length === 0) return false
    for (const value of values) {
      // Nested objects (`{tiers: [...]}`) carry no number: ignore them rather
      // than treating the entry as unpriced.
      if (typeof value === 'number' && value !== 0) return false
    }
  }
  return true
}

/**
 * Map models.dev `reasoning_options` onto DSH's selectable effort list.
 *
 * Live shapes (2026-11): `[{type:'toggle'}]` for a single on/off switch, and
 * `[{type:'effort', values:[...]}]` for a ladder. A model with `reasoning:false`
 * or no options has no picker. The wire value is the effort id itself, which the
 * Go endpoint accepts verbatim (`reasoning_effort`); verified for `none`,
 * `low`, `medium`, `high`, `xhigh`, `max`.
 *
 * @returns {readonly {id: string, name: string}[] | undefined}
 */
export function reasoningEffortsFromMetadata(entry) {
  if (entry === null || typeof entry !== 'object') return undefined
  const options = Array.isArray(entry.reasoning_options) ? entry.reasoning_options : []
  const efforts = []
  const seen = new Set()
  const push = (id, name) => {
    if (typeof id !== 'string' || id.length === 0 || seen.has(id)) return
    seen.add(id)
    efforts.push({ id, name })
  }
  for (const option of options) {
    if (option === null || typeof option !== 'object') continue
    if (option.type === 'toggle') {
      push('none', 'Off')
      push('high', 'On')
      continue
    }
    const values = Array.isArray(option.values) ? option.values : []
    for (const value of values) {
      if (typeof value !== 'string' || value.length === 0) continue
      push(value, EFFORT_NAMES[value] ?? humanizeModelId(value))
    }
  }
  if (efforts.length > 0) return efforts
  // `reasoning: true` without a declared ladder: the endpoint takes the usual
  // OpenAI spellings, so offer the common ladder rather than none.
  if (entry.reasoning === true) {
    for (const id of ['none', 'low', 'medium', 'high']) push(id, EFFORT_NAMES[id])
    if (efforts.length > 0) return efforts
  }
  return undefined
}

/** Display names for the canonical effort spellings. */
const EFFORT_NAMES = Object.freeze({
  none: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
})

/** Input modalities declared by one metadata entry, when it declares any. */
function metadataInputModalities(entry) {
  const declared = entry?.modalities?.input
  if (!Array.isArray(declared)) return undefined
  const allowed = declared.filter((value) => value === 'text' || value === 'image')
  return allowed.length > 0 ? allowed : undefined
}

/**
 * Flatten one models.dev provider section into an id-keyed metadata map.
 * Entries keep only the fields this adapter consumes.
 */
export function parseModelsDevSection(section) {
  const map = new Map()
  const models = section !== null && typeof section === 'object' ? section.models : undefined
  if (models === null || typeof models !== 'object') return map
  for (const [key, entry] of Object.entries(models)) {
    if (entry === null || typeof entry !== 'object') continue
    const id = nonEmptyString(entry.id) ?? nonEmptyString(key)
    if (id === undefined) continue
    const contextWindow = positiveSafeInteger(entry.limit?.context)
      ?? positiveSafeInteger(entry.limit?.input)
    const maxTokens = positiveSafeInteger(entry.limit?.output)
    map.set(id, {
      id,
      name: nonEmptyString(entry.name),
      contextWindow,
      maxTokens,
      free: entryIsFree(entry),
      reasoningEfforts: reasoningEffortsFromMetadata(entry),
      inputModalities: metadataInputModalities(entry),
    })
  }
  return map
}

/**
 * Read every configured provider section out of the metadata document, most
 * specific first: the first section that describes the model wins.
 *
 * @param {unknown} body - parsed `models.dev/api.json`.
 * @param {readonly string[]} providerKeys - section keys to read, in order.
 */
export function parseModelsDev(body, providerKeys = MODELS_DEV_PROVIDER_KEYS) {
  const merged = new Map()
  if (body === null || typeof body !== 'object') return merged
  for (const key of providerKeys) {
    const section = body[key]
    if (section === null || typeof section !== 'object') continue
    for (const [id, entry] of parseModelsDevSection(section)) {
      if (!merged.has(id)) merged.set(id, entry)
    }
  }
  return merged
}

function randomBase62(length) {
  const bytes = randomBytes(length)
  let out = ''
  for (let i = 0; i < length; i += 1) out += BASE62[bytes[i] % BASE62.length]
  return out
}

/** Normalize the `models` config (strings or objects) into full static entries. */
function normalizeStaticModels(models) {
  if (!Array.isArray(models) || models.length === 0) return [...DEFAULT_STATIC_MODELS]
  const seen = new Set()
  const entries = []
  for (const raw of models) {
    const source = typeof raw === 'string' ? { id: raw } : raw
    if (source === null || typeof source !== 'object') continue
    const id = nonEmptyString(source.id)
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    entries.push({
      id,
      name: nonEmptyString(source.name) ?? humanizeModelId(id),
      contextWindow: positiveSafeInteger(source.contextWindow),
      maxTokens: positiveSafeInteger(source.maxTokens),
      // A configured entry is free unless it says otherwise; the id filter
      // still applies when nothing declares a price.
      free: source.free === true || (source.free !== false && isFreeModelId(id)),
      reasoningEfforts: normalizeEfforts(source.reasoningEfforts),
      inputModalities: Array.isArray(source.inputModalities) && source.inputModalities.length > 0
        ? [...source.inputModalities]
        : undefined,
    })
  }
  return entries.length > 0 ? entries : [...DEFAULT_STATIC_MODELS]
}

/** Accept `[{id,name}]`, `['none','high']`, or `false` for a static entry's ladder. */
function normalizeEfforts(raw) {
  if (raw === false) return undefined
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const efforts = []
  const seen = new Set()
  for (const item of raw) {
    const id = typeof item === 'string' ? item : nonEmptyString(item?.id)
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    const name = typeof item === 'object' && item !== null ? nonEmptyString(item.name) : undefined
    efforts.push({ id, name: name ?? EFFORT_NAMES[id] ?? humanizeModelId(id) })
  }
  return efforts.length > 0 ? efforts : undefined
}

/** True when a thrown value carries a DSH-shaped `failure` (retry metadata included). */
function failureOf(error) {
  if (error !== null && typeof error === 'object') {
    const carried = error.failure
    if (carried !== null && typeof carried === 'object'
      && typeof carried.message === 'string' && carried.message.length > 0
      && typeof carried.code === 'string' && carried.code.length > 0) {
      return {
        message: carried.message,
        code: carried.code,
        ...(Number.isInteger(carried.status) ? { status: carried.status } : {}),
        ...(Number.isFinite(carried.providerRetryAfterMs) && carried.providerRetryAfterMs > 0
          ? { providerRetryAfterMs: carried.providerRetryAfterMs }
          : {}),
      }
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return { message: message.length > 0 ? message : 'opencode-free: unknown failure', code: 'UNKNOWN' }
}

/**
 * Build an Error that also carries the provider-neutral `failure` facts, so the
 * DSH runtime can normalize it without importing its error classes here.
 */
function adapterFailure(message, code, extra) {
  const failure = {
    message,
    code,
    ...(extra === undefined ? {} : extra),
  }
  const error = new Error(message)
  Object.defineProperty(error, 'failure', { value: failure, enumerable: true, configurable: true })
  Object.defineProperty(error, 'code', { value: code, enumerable: true, configurable: true })
  return error
}

function errorMessageOf(error) {
  if (error instanceof Error) return error.message
  try { return String(error) } catch { return 'unknown error' }
}

/** True for the transport-level failures worth a retry (never a user-visible fix). */
function isTransportMessage(message) {
  const lower = message.toLowerCase()
  return lower.includes('fetch failed')
    || lower.includes('econnreset')
    || lower.includes('econnrefused')
    || lower.includes('enotfound')
    || lower.includes('getaddrinfo')
    || lower.includes('socket hang up')
    || lower.includes('terminated')
    || lower.includes('network')
    || lower.includes('und_err_')
}

/** Normalize an adapter-thrown value into provider-neutral failure facts. */
function classifyThrownFailure(error) {
  const failure = failureOf(error)
  if (failure.code !== 'UNKNOWN') return failure
  return isTransportMessage(failure.message)
    ? { message: failure.message, code: 'TRANSPORT' }
    : failure
}

/** Read one response body as text without letting a failure mask the HTTP status. */
async function responseText(response) {
  try {
    return await response.text()
  } catch {
    return ''
  }
}

/** Human-readable slice of an error body (never the whole raw JSON blob). */
function readableDetail(body) {
  const text = String(body ?? '').trim()
  if (text === '') return '(upstream returned no error detail)'
  try {
    const data = JSON.parse(text)
    if (data !== null && typeof data === 'object') {
      const nested = typeof data.error === 'object' && data.error !== null ? data.error.message : data.error
      const parts = [data.message, nested, data.msg]
        .filter((value) => typeof value === 'string' && value.length > 0)
      if (parts.length > 0) return parts.join(' ')
    }
  } catch {
    // Not JSON: fall through to the truncated raw text.
  }
  return text.length > 500 ? `${text.slice(0, 500)}…` : text
}

/** Phrases the gateway uses when a model itself is not entitled for this account
 * or channel, as opposed to a bad credential. `MODEL_UNSUPPORTED` is the
 * provider-neutral code for "this route cannot serve this model", and it tells
 * the user to switch models instead of re-entering their key.
 */
const MODEL_REFUSAL_PATTERN = /free\s*tier|freeusage|not\s+included\s+in|isn't\s+included\s+in|not\s+entitled|entitlement|model\s+is\s+disabled|trains\s+on\s+request\s+data|not\s+available\s+in\s+your\s+country|not\s+available\s+in\s+your\s+region|not\s+available\s+for\s+this|has\s+been\s+deprecated|model\s+is\s+unavailable|regionerror/i

/**
 * A refusal that only means "this model's ladder does not include that value".
 * The request is still retryable without the reasoning field, which is why it is
 * detected separately from a real invalid request.
 */
const REASONING_EFFORT_REFUSAL = /reasoning_effort[^.]{0,80}(not\s+supported|unsupported|does\s+not\s+support)|(does\s+not\s+support|unsupported)[^.]{0,40}reasoning_effort/i

/** Map an HTTP status onto DSH failure codes the retry policy understands. */
export function failureForHttpStatus(status, body) {
  const detail = readableDetail(body)
  const message = `opencode-free: HTTP ${status} — ${detail}`
  if (status === 429) return { message, code: 'RATE_LIMIT', status }
  if (status === 402) return { message, code: 'QUOTA', status }
  // A refusal that names the model, not the credential: switching models is
  // the remedy, so it must not surface as an auth problem.
  if ((status === 403 || status === 400) && MODEL_REFUSAL_PATTERN.test(detail)) {
    return { message, code: 'MODEL_UNSUPPORTED', status }
  }
  if (status === 401 || status === 403) return { message, code: 'AUTH', status }
  if (status === 400) return { message, code: 'INVALID_REQUEST', status }
  if (status >= 500) return { message, code: 'SERVER', status }
  return { message, code: `HTTP_${status}`, status }
}

/** Parse `retry-after` (seconds or HTTP date) into milliseconds. 0 is a legal value. */
export function parseRetryAfterMs(raw, nowMs = Date.now()) {
  if (raw === undefined || raw === null || raw === '') return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds)) return seconds >= 0 ? Math.ceil(seconds * 1000) : undefined
  const at = Date.parse(raw)
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : undefined
}

function retryAfterFromHeaders(headers) {
  if (headers === undefined || headers === null || typeof headers.get !== 'function') return undefined
  return parseRetryAfterMs(headers.get('retry-after'))
}

// ────────────────────────────────────────────────────────────────────────────
// Message / request serialization (DSH request vocabulary -> OpenAI chat)
// ────────────────────────────────────────────────────────────────────────────

/** Concatenate every text block of DSH content. */
export function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text')
    .map((block) => String(block.text ?? ''))
    .join('')
}

/** Collect every image attachment reference in a message list, keyed by id. */
function collectImageRefs(messages) {
  const refs = new Map()
  const visit = (content) => {
    if (!Array.isArray(content)) return
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      if (block.type === 'image' && typeof block.attachment?.attachmentId === 'string') {
        refs.set(block.attachment.attachmentId, block.attachment)
        continue
      }
      if (Array.isArray(block.content)) visit(block.content)
    }
  }
  for (const message of messages ?? []) visit(message?.content)
  return refs
}

/**
 * OpenAI multimodal user content. Returns undefined when the message has no
 * image; when it has one, unresolved bytes become an explicit placeholder so an
 * image is never silently dropped.
 */
function userContentParts(content, imageUrls) {
  const parts = []
  let hasImage = false
  for (const raw of content) {
    if (raw === null || typeof raw !== 'object') continue
    if (raw.type === 'text') {
      const text = String(raw.text ?? '')
      if (text.length > 0) parts.push({ type: 'text', text })
      continue
    }
    if (raw.type === 'image') {
      hasImage = true
      const attachmentId = raw.attachment?.attachmentId
      const url = attachmentId === undefined ? undefined : imageUrls.get(String(attachmentId))
      parts.push(url === undefined
        ? { type: 'text', text: '[image unavailable]' }
        : { type: 'image_url', image_url: { url } })
      continue
    }
    if (raw.type === 'tool-result' && Array.isArray(raw.content)) {
      const inner = userContentParts(raw.content, imageUrls)
      if (inner !== undefined) {
        hasImage = true
        parts.push(...inner)
      } else {
        const text = textOfContent(raw.content)
        if (text.length > 0) parts.push({ type: 'text', text })
      }
    }
  }
  return hasImage && parts.length > 0 ? parts : undefined
}

/** Historical tool-call arguments must be a JSON object string, or `{}`. */
function historyToolArguments(raw) {
  const text = typeof raw === 'string' ? raw : ''
  if (text.trim() === '') return '{}'
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? text : '{}'
  } catch {
    return '{}'
  }
}

/** Current arguments on the wire: empty means no arguments; invalid stays invalid. */
function wireToolArguments(raw) {
  const text = typeof raw === 'string' ? raw : ''
  return text.trim() === '' ? '{}' : text
}

function isTruncatedArguments(raw) {
  const text = typeof raw === 'string' ? raw : ''
  if (text.trim() === '') return false
  try {
    JSON.parse(text)
    return false
  } catch {
    return true
  }
}

/** Collect tool-call ids and tool-result ids so orphans on either side are dropped. */
function resolveToolPairing(messages) {
  const calls = new Set()
  const results = new Set()
  for (const message of messages ?? []) {
    if (message === null || typeof message !== 'object') continue
    const content = Array.isArray(message.content) ? message.content : []
    if (message.role === 'assistant') {
      for (const block of content) {
        if (block !== null && typeof block === 'object' && block.type === 'tool-call') calls.add(String(block.id))
      }
      continue
    }
    if (message.role === 'tool') {
      if (message.toolCallId !== undefined) results.add(String(message.toolCallId))
      continue
    }
    for (const block of content) {
      if (block !== null && typeof block === 'object' && block.type === 'tool-result' && block.toolCallId !== undefined) {
        results.add(String(block.toolCallId))
      }
    }
  }
  const keep = new Set()
  for (const id of calls) if (results.has(id)) keep.add(id)
  return keep
}

/** Map DSH `ToolSchema[]` onto OpenAI `tools`. */
export function buildWireTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return []
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: String(tool.name ?? ''),
      ...(typeof tool.description === 'string' && tool.description.length > 0
        ? { description: tool.description }
        : {}),
      ...(tool.parameters !== null && typeof tool.parameters === 'object'
        ? { parameters: tool.parameters }
        : {}),
    },
  }))
}

/**
 * Serialize DSH request messages into OpenAI chat messages.
 *
 * Handles both the current 0.2.x shapes (first-class `role: 'tool'` results,
 * `toolCallId`) and the older inline `tool-result` blocks inside user messages.
 * Orphan tool calls/results are dropped on both sides because the endpoint
 * rejects unpaired tool traffic with HTTP 400.
 *
 * @param {Array<Record<string, any>>} messages - `GenerateOptions.messages`.
 * @param {Map<string, string> | undefined} imageUrls - attachment id -> data URL;
 *   undefined when the request has no image at all.
 * @returns {Array<Record<string, unknown>>} OpenAI chat messages.
 */
export function serializeMessages(messages, imageUrls) {
  const keep = resolveToolPairing(messages)
  const wire = []
  for (const message of messages ?? []) {
    if (message === null || typeof message !== 'object') continue
    const content = Array.isArray(message.content) ? message.content : []

    if (message.role === 'developer') {
      // Tool-addition / tool-removal bookkeeping has no OpenAI chat equivalent;
      // DSH already projects unsupported developer messages away, so any text
      // left here is best-effort context rather than a tool declaration change.
      const text = textOfContent(content)
      if (text.trim().length > 0) wire.push({ role: 'system', content: text })
      continue
    }

    if (message.role === 'system') {
      const text = textOfContent(content)
      if (text.trim().length > 0) wire.push({ role: 'system', content: text })
      continue
    }

    if (message.role === 'assistant') {
      const text = textOfContent(content)
      const reasoning = content
        .filter((block) => block !== null && typeof block === 'object' && block.type === 'reasoning')
        .map((block) => String(block.text ?? ''))
        .join('')
      const toolCalls = content
        .filter((block) => block !== null && typeof block === 'object' && block.type === 'tool-call')
        .filter((block) => keep.has(String(block.id)))
        .map((block) => ({
          id: String(block.id),
          type: 'function',
          function: { name: String(block.name ?? ''), arguments: historyToolArguments(block.arguments) },
        }))
      if (text.length === 0 && toolCalls.length === 0) continue
      wire.push({
        role: 'assistant',
        content: text.length === 0 && toolCalls.length > 0 ? null : text,
        ...(reasoning.length > 0 ? { reasoning_content: reasoning } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      })
      continue
    }

    if (message.role === 'tool') {
      const id = message.toolCallId === undefined ? '' : String(message.toolCallId)
      if (!keep.has(id)) continue
      const text = textOfContent(content)
      wire.push({ role: 'tool', tool_call_id: id, content: text.length > 0 ? text : '(no output)' })
      continue
    }

    // user role (also carries legacy inline tool-result blocks)
    const toolResults = content.filter(
      (block) => block !== null && typeof block === 'object' && block.type === 'tool-result',
    )
    const regular = content.filter(
      (block) => !(block !== null && typeof block === 'object' && block.type === 'tool-result'),
    )
    // Tool results answer the preceding assistant turn, so on the legacy inline
    // shape they must stay adjacent to it and precede any text of this message.
    for (const result of toolResults) {
      const id = result.toolCallId === undefined ? '' : String(result.toolCallId)
      if (!keep.has(id)) continue
      const resultText = textOfContent(result.content)
      wire.push({ role: 'tool', tool_call_id: id, content: resultText.length > 0 ? resultText : '(no output)' })
    }
    const parts = imageUrls === undefined ? undefined : userContentParts(regular, imageUrls)
    const text = textOfContent(regular)
    if (parts !== undefined) wire.push({ role: 'user', content: parts })
    else if (text.trim().length > 0) wire.push({ role: 'user', content: text })
  }
  return wire
}

// ────────────────────────────────────────────────────────────────────────────
// SSE error envelopes
// ────────────────────────────────────────────────────────────────────────────

/**
 * The gateway's in-band rate-limit vocabulary (`FreeUsageLimitError`, a plain
 * "rate limit exceeded"). Such a frame must classify as RATE_LIMIT — not SERVER —
 * so the model is cooled down and the turn is retried after the window, exactly
 * like an out-of-band HTTP 429.
 */
const IN_BAND_RATE_LIMIT = /rate.?limit|too many requests|freeusage|gousage|budgetlimit|usage limit/i

function envelopeCode(message, status) {
  if (status === 429 || IN_BAND_RATE_LIMIT.test(message)) return 'RATE_LIMIT'
  if (status === 402) return 'QUOTA'
  if (status !== undefined && status >= 500) return 'SERVER'
  return 'INVALID_REQUEST'
}

/**
 * Detect an in-band error frame. OpenAI-compatible endpoints and the OpenCode
 * gateway use several shapes; every one must surface as a failure instead of a
 * silently discarded frame.
 * @returns {{message: string, code: string, status?: number} | undefined}
 */
function sseErrorEnvelope(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return undefined
  if (data.error !== undefined && data.error !== null) {
    const message = typeof data.error === 'object'
      ? (data.error.message ?? JSON.stringify(data.error))
      : String(data.error)
    return { message: `opencode-free: ${message}`, code: envelopeCode(message) }
  }
  // Gateway style: {code, message, type} with no choices.
  if (data.choices === undefined && typeof data.message === 'string') {
    const status = typeof data.statusCodeValue === 'number' ? data.statusCodeValue : undefined
    const looksLikeError = (status !== undefined && status >= 400)
      || data.stackTrace !== undefined
      || data.type === 'model_error'
      || typeof data.code === 'number' || typeof data.code === 'string'
    if (!looksLikeError) return undefined
    const detail = [data.code, data.type].filter((value) => value !== undefined && value !== '').join('/')
    return {
      message: `opencode-free: ${data.message}${detail.length > 0 ? ` (${detail})` : ''}`,
      code: envelopeCode(data.message, status),
      ...(status === undefined ? {} : { status }),
    }
  }
  return undefined
}

// ────────────────────────────────────────────────────────────────────────────
// Adapter
// ────────────────────────────────────────────────────────────────────────────

function isUsableToolName(name) {
  return typeof name === 'string' && name.trim().length > 0
}

/**
 * Create the duck-typed `LlmAdapter` for the OpenCode free route.
 *
 * @param {object} [options]
 * @param {string} [options.provider] - registered route key (default `opencode-free`).
 * @param {string} [options.displayName] - provider name in selectors.
 * @param {string} [options.baseURL] - endpoint root, no trailing slash needed.
 * @param {boolean} [options.anonymous] - use the literal `public` bearer when no key.
 * @param {Array<string|object>} [options.models] - static fallback catalog.
 * @param {boolean} [options.includeAll] - keep paid models in the catalog too.
 * @param {boolean} [options.toolGate] - enforce the free-lane `read`/`shell` tool shape.
 * @param {boolean} [options.hideUnavailable] - keep recently refused models out of
 *   `listModels` for their cooldown window (default true).
 * @param {number} [options.rateLimitCooldownMs] - fallback cooldown for a 429 that
 *   carries no usable retry-after (default 10 minutes).
 * @param {Record<string, string|number>} [options.headers] - extra request
 *   headers merged last (may override authorization / user-agent).
 * @param {number} [options.streamIdleTimeoutMs] - abort a stream that produced no
 *   chunk for that long (default 2 minutes; 0/false disables).
 * @param {string} [options.userAgent] - `opencode/<channel>/<version>/<client>` UA.
 * @param {'auto'|'session-id'|'opencode'} [options.sessionIdMode] - header id policy.
 * @param {string[]} [options.inputModalities] - advertised modalities.
 * @param {number} [options.contextWindow] - fallback context capacity.
 * @param {number} [options.maxTokens] - fallback output cap.
 * @param {() => Promise<string|undefined>} [options.getApiKey] - per-request key resolver.
 * @param {Record<string, string>} [options.fallbackModels] - map a free model id
 *   to a Go-plan model id. When the free lane answers a 429 free-limit refusal,
 *   the same request is retried once against {@link DEFAULT_GO_FALLBACK_BASE_URL}
 *   with the mapped model (and pauses the anonymous lane until the reset).
 * @param {string} [options.fallbackBaseURL] - authenticated Go endpoint for fallback.
 * @param {object} [options.fallbackPool] - optional account pool for fallback requests.
 * @param {() => Promise<string|undefined>} [options.getFallbackApiKey] - fallback key resolver
 *   when no fallbackPool is configured.
 * @param {object} [options.pool] - optional OpenCode Go pool; when present, stream
 *   requests choose a healthy account, rotate on account-scoped failures and
 *   report health back to the pool.
 * @param {(ref: unknown) => Promise<{data: Uint8Array, mediaType?: string}|undefined>} [options.readImage]
 *   - attachment bridge for image input (omit to reject images explicitly).
 * @param {() => typeof fetch} [options.resolveFetch] - fetch getter (dynamic so host
 *   patches are honored); defaults to reading `globalThis.fetch` per request.
 * @param {() => number} [options.now] - clock, injectable for tests.
 * @param {{warn: Function, info?: Function}} [options.logger] - diagnostics sink.
 * @returns {object} adapter implementation consumable by `ctx.llm.registerAdapter`.
 */
export function createOpenCodeFreeAdapter(options = {}) {
  const provider = nonEmptyString(options.provider) ?? DEFAULT_ROUTE
  const displayName = nonEmptyString(options.displayName) ?? DEFAULT_DISPLAY_NAME
  const baseURL = (nonEmptyString(options.baseURL) ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  const anonymous = options.anonymous === true
  const includeAll = options.includeAll === true
  const toolGate = options.toolGate !== false
  // An explicit override is honored verbatim: a deployment may need a different
  // client identity, and silently replacing it would make the setting a lie.
  const userAgent = nonEmptyString(options.userAgent) ?? DEFAULT_USER_AGENT
  const sessionIdMode = options.sessionIdMode === 'session-id' || options.sessionIdMode === 'opencode'
    ? options.sessionIdMode
    : 'auto'
  const inputModalities = Array.isArray(options.inputModalities) && options.inputModalities.length > 0
    ? [...options.inputModalities]
    : [...DEFAULT_INPUT_MODALITIES]
  const fallbackContextWindow = positiveSafeInteger(options.contextWindow) ?? DEFAULT_CONTEXT_WINDOW
  const fallbackMaxTokens = positiveSafeInteger(options.maxTokens) ?? DEFAULT_MAX_TOKENS
  // Keep refusing models out of the advertised catalog (default) unless a
  // deployment wants the raw endpoint listing regardless of live refusals.
  const hideUnavailable = options.hideUnavailable !== false
  const rateLimitCooldownMs = positiveSafeInteger(options.rateLimitCooldownMs) ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS
  // A stalled upstream stream must not hang the turn forever; the caller's abort
  // signal cannot help here, because nothing is moving to observe it.
  const streamIdleTimeoutMs = options.streamIdleTimeoutMs === 0 || options.streamIdleTimeoutMs === false
    ? undefined
    : positiveSafeInteger(options.streamIdleTimeoutMs) ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
  // Extra request headers, merged last so a deployment can override anything the
  // defaults set (an account session token instead of the API key, a different
  // User-Agent, an observability header). Values stay out of logs.
  const extraHeaders = (() => {
    const source = options.headers
    if (source === null || typeof source !== 'object' || Array.isArray(source)) return {}
    const out = {}
    for (const [name, value] of Object.entries(source)) {
      if (name.length === 0) continue
      if (typeof value !== 'string' && typeof value !== 'number') continue
      out[name] = String(value)
    }
    return out
  })()
  const staticModels = normalizeStaticModels(options.models)
  const staticById = new Map(staticModels.map((entry) => [entry.id, entry]))
  // `modelsDevURL: false` disables the metadata fetch entirely (offline
  // deployments, tests); any other string overrides the endpoint.
  const modelsDevURL = options.modelsDevURL === false
    ? undefined
    : nonEmptyString(options.modelsDevURL) ?? MODELS_DEV_URL
  const modelsDevProviderKeys = Array.isArray(options.modelsDevProviderKeys) && options.modelsDevProviderKeys.length > 0
    ? options.modelsDevProviderKeys.map((value) => String(value))
    : MODELS_DEV_PROVIDER_KEYS
  // Ids a deployment never wants advertised (a region-locked or account-gated
  // model the endpoint still lists). Applied to every catalog source.
  const excludedIds = new Set(
    (Array.isArray(options.excludeModels) ? options.excludeModels : [])
      .filter((value) => typeof value === 'string' && value.length > 0),
  )
  const getApiKey = typeof options.getApiKey === 'function' ? options.getApiKey : async () => undefined
  const getFallbackApiKey = typeof options.getFallbackApiKey === 'function'
    ? options.getFallbackApiKey
    : undefined
  const fallbackBaseURL = (nonEmptyString(options.fallbackBaseURL) ?? DEFAULT_GO_FALLBACK_BASE_URL).replace(/\/+$/, '')
  const fallbackPool = options.fallbackPool !== undefined && options.fallbackPool !== null
    ? options.fallbackPool
    : undefined
  const fallbackModels = Object.create(null)
  if (options.fallbackModels !== null && typeof options.fallbackModels === 'object' && !Array.isArray(options.fallbackModels)) {
    for (const [from, to] of Object.entries(options.fallbackModels)) {
      const target = nonEmptyString(to)
      if (from.length > 0 && target !== undefined) fallbackModels[from] = target
    }
  }
  const readImage = typeof options.readImage === 'function' ? options.readImage : undefined
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const logger = options.logger
  const warn = (message) => { try { logger?.warn?.(message) } catch { /* diagnostics never fail a request */ } }

  // ── availability cooldowns ────────────────────────────────────────────────
  //
  // One map per adapter (= per registered channel), holding the model ids that
  // recently refused a real request and the instant their window ends. The raw
  // catalog cache stays untouched: only `listModels` filters, so a direct stream
  // for a cooling model still reaches the endpoint and reports its real failure.

  const unavailableUntil = new Map()

  const pruneUnavailable = () => {
    for (const [id, entry] of unavailableUntil) {
      if (entry.until <= now()) unavailableUntil.delete(id)
    }
    while (unavailableUntil.size > MAX_UNAVAILABLE_ENTRIES) {
      const first = unavailableUntil.keys().next().value
      if (first === undefined) break
      unavailableUntil.delete(first)
    }
  }

  /**
   * How long one failed request should keep its model out of the catalog.
   * A provider retry-after wins (clamped); a plan/region refusal has no window,
   * so it uses the long one because switching models is the only remedy.
   */
  const cooldownForFailure = (failure) => {
    if (failure === null || typeof failure !== 'object') return undefined
    if (failure.code === 'MODEL_UNSUPPORTED') return DEFAULT_UNSUPPORTED_COOLDOWN_MS
    if (failure.code !== 'RATE_LIMIT' && failure.code !== 'QUOTA') return undefined
    const retryAfter = positiveSafeInteger(failure.providerRetryAfterMs)
    const chosen = retryAfter ?? (failure.code === 'QUOTA' ? DEFAULT_QUOTA_COOLDOWN_MS : rateLimitCooldownMs)
    return Math.min(Math.max(chosen, MIN_MODEL_COOLDOWN_MS), MAX_MODEL_COOLDOWN_MS)
  }

  const markModelUnavailable = (model, failure) => {
    if (!hideUnavailable) return
    const id = typeof model === 'string' ? model : ''
    if (id.length === 0) return
    const cooldown = cooldownForFailure(failure)
    if (cooldown === undefined) return
    const until = now() + cooldown
    const previous = unavailableUntil.get(id)
    // Never shorten a window already in force.
    if (previous !== undefined && previous.until >= until) return
    unavailableUntil.set(id, { until, code: failure.code })
    pruneUnavailable()
    warn(
      `[opencode-free] model "${id}" answered ${failure.code}; hiding it from the catalog for ${Math.round(cooldown / 1000)}s`,
    )
  }

  /** The cooldown entry still in force for one model id, if any. */
  const unavailableFor = (id) => {
    const entry = unavailableUntil.get(id)
    if (entry === undefined) return undefined
    if (entry.until <= now()) {
      unavailableUntil.delete(id)
      return undefined
    }
    return entry
  }

  // ── free-lane quota breaker + Go-plan fallback ─────────────────────────────
  // The anonymous free lane meters quota per egress IP and answers an exhausted
  // one with a long Retry-After. Keep that window in memory so later calls do
  // not keep hitting the wall: fallback-capable models go straight to the Go
  // endpoint, and models without a mapping stay out of the advertised catalog.
  let laneLimitedUntil = 0
  let laneLimitedMessage = ''
  const laneLimitedRemaining = () => (laneLimitedUntil > now() ? laneLimitedUntil - now() : 0)
  const fallbackModelFor = (model) => (typeof model === 'string' && Object.prototype.hasOwnProperty.call(fallbackModels, model)
    ? fallbackModels[model]
    : undefined)

  const markLaneLimited = (retryAfterMs, message) => {
    const chosen = positiveSafeInteger(retryAfterMs) ?? rateLimitCooldownMs
    const until = now() + Math.min(Math.max(chosen, MIN_MODEL_COOLDOWN_MS), MAX_MODEL_COOLDOWN_MS)
    if (until <= laneLimitedUntil) return
    laneLimitedUntil = until
    laneLimitedMessage = String(message ?? 'Free usage limit reached').slice(0, 300)
    warn(`[opencode-free] free lane limited until ${new Date(until).toISOString()}: ${laneLimitedMessage}`)
  }

  const isFreeLimitFailure = (status, body, failure) => status === 429
    && (FREE_LIMIT_PATTERN.test(String(body ?? '')) || FREE_LIMIT_PATTERN.test(String(failure?.message ?? '')))

  const opencodeSessionIds = new Map()
  let lastSessionStamp = 0
  let sessionSequence = 0

  const mintOpencodeSessionId = () => {
    const timestamp = Date.now()
    if (timestamp !== lastSessionStamp) {
      lastSessionStamp = timestamp
      sessionSequence = 0
    }
    sessionSequence += 1
    const value = ~(BigInt(timestamp) * 0x1000n + BigInt(sessionSequence))
    let hex = ''
    for (let i = 0; i < 6; i += 1) {
      hex += Number((value >> BigInt(40 - 8 * i)) & 0xffn).toString(16).padStart(2, '0')
    }
    return `ses_${hex}${randomBase62(14)}`
  }

  const stableOpencodeSessionId = (seed) => {
    if (seed === undefined) return mintOpencodeSessionId()
    const cached = opencodeSessionIds.get(seed)
    if (cached !== undefined) return cached
    const created = mintOpencodeSessionId()
    // The map lives for the whole process; drop the oldest entry once it fills.
    while (opencodeSessionIds.size >= MAX_SESSION_CACHE_ENTRIES) {
      const first = opencodeSessionIds.keys().next().value
      if (first === undefined) break
      opencodeSessionIds.delete(first)
    }
    opencodeSessionIds.set(seed, created)
    return created
  }

  const sessionHeaderValue = (sessionId) => {
    const raw = sessionId === undefined || sessionId === null ? '' : String(sessionId)
    if (sessionIdMode === 'session-id') return raw.length > 0 ? raw : randomUUID()
    const shaped = OPENCODE_SESSION_PATTERN.test(raw)
    if (sessionIdMode === 'opencode') {
      return shaped ? raw : stableOpencodeSessionId(raw.length > 0 ? raw : undefined)
    }
    // auto: the authenticated Go route keeps the DSH session id verbatim; the
    // anonymous free lane must present the official client's session-id shape.
    if (anonymous) return shaped ? raw : stableOpencodeSessionId(raw.length > 0 ? raw : undefined)
    return raw.length > 0 ? raw : randomUUID()
  }

  const requestHeaders = (apiKey, sessionValue, accept) => ({
    accept,
    'content-type': 'application/json',
    authorization: `Bearer ${apiKey}`,
    'user-agent': userAgent,
    'x-opencode-client': 'cli',
    'x-opencode-project': createHash('sha1')
      .update(`git-remote:opencode/${createHash('sha256').update(String(apiKey)).digest('hex')}`)
      .digest('hex'),
    // v2 clients send this identity on every one of these headers.
    'x-opencode-session': sessionValue,
    'x-opencode-session-id': sessionValue,
    'x-session-affinity': sessionValue,
    'x-session-id': sessionValue,
    ...extraHeaders,
  })

  const resolveFetch = () => {
    const implementation = typeof options.resolveFetch === 'function'
      ? options.resolveFetch()
      : globalThis.fetch
    if (typeof implementation !== 'function') {
      throw adapterFailure('opencode-free: globalThis.fetch is unavailable', 'TRANSPORT')
    }
    return implementation
  }

  const apiKeyOrThrow = async () => {
    let resolved
    try {
      resolved = await getApiKey()
    } catch (error) {
      throw adapterFailure(`opencode-free: credential resolution failed: ${errorMessageOf(error)}`, 'INVALID_CREDENTIAL')
    }
    if (typeof resolved === 'string' && resolved.length > 0) return resolved
    if (anonymous) return 'public'
    throw adapterFailure(
      'opencode-free: no API key configured. Set the apiKeyEnv environment variable / credential, '
      + 'or enable anonymous mode for the free lane.',
      'MISSING_CREDENTIAL',
    )
  }

  // ── models.dev metadata ────────────────────────────────────────────────────

  let metadataCache
  let metadataPromise

  const fetchMetadata = async () => {
    try {
      const fetchImpl = resolveFetch()
      const response = await fetchImpl(modelsDevURL, {
        method: 'GET',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const entries = parseModelsDev(await response.json(), modelsDevProviderKeys)
      if (entries.size === 0) throw new Error('no usable metadata sections')
      metadataCache = { at: now(), entries, stale: false }
      return entries
    } catch (error) {
      // A failed refresh is advisory: keep the last good copy and retry after the
      // short failure TTL instead of either spamming the endpoint on every call
      // or suppressing metadata for a full day after one transient error.
      if (metadataCache !== undefined) {
        warn(`[opencode-free] model metadata refresh failed (${errorMessageOf(error)}); keeping the cached copy`)
        metadataCache = { at: now(), entries: metadataCache.entries, stale: true }
        return metadataCache.entries
      }
      warn(`[opencode-free] model metadata unavailable (${errorMessageOf(error)}); classifying free models by id only`)
      metadataCache = { at: now(), entries: new Map(), stale: true }
      return metadataCache.entries
    }
  }

  /**
   * Fetch and cache the metadata document. Failures are not fatal: the last
   * good copy, then the `-free` id filter, keeps the catalog useful offline.
   * Concurrent callers (selector plus first model call) share one request.
   */
  const metadata = async () => {
    if (modelsDevURL === undefined) return new Map()
    const cached = metadataCache
    if (cached !== undefined) {
      const ttl = cached.stale ? MODELS_DEV_FAILURE_TTL_MS : MODELS_DEV_TTL_MS
      if (now() - cached.at < ttl) return cached.entries
    }
    if (metadataPromise !== undefined) return metadataPromise
    metadataPromise = fetchMetadata().finally(() => { metadataPromise = undefined })
    return metadataPromise
  }

  // ── live catalog ───────────────────────────────────────────────────────────

  let catalogCache
  let lastGoodCatalog
  let catalogPromise

  const parseCatalog = (body, meta) => {
    const data = body !== null && typeof body === 'object' ? body.data : undefined
    if (!Array.isArray(data)) return []
    const seen = new Set()
    const entries = []
    for (const raw of data) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
      const id = nonEmptyString(raw.id)
      if (id === undefined || seen.has(id)) continue
      if (excludedIds.has(id)) continue
      const staticEntry = staticById.get(id)
      const metadataEntry = meta.get(id)
      // Free-ness: an entry the metadata prices at zero is free; a configured
      // static entry declares its own answer; otherwise the id suffix decides
      // (and a priced entry that is not free stays out unless includeAll).
      const isFree = staticEntry?.free === true
        ? true
        : metadataEntry === undefined
          ? isFreeModelId(id)
          : metadataEntry.free
      if (!includeAll && !isFree) continue
      seen.add(id)
      const contextWindow = positiveSafeInteger(raw.context_window)
        ?? positiveSafeInteger(raw.limit?.context)
        ?? metadataEntry?.contextWindow
        ?? staticEntry?.contextWindow
      const maxTokens = positiveSafeInteger(raw.limit?.output)
        ?? metadataEntry?.maxTokens
        ?? staticEntry?.maxTokens
      entries.push({
        id,
        name: nonEmptyString(raw.name)
          ?? metadataEntry?.name
          ?? staticEntry?.name
          ?? humanizeModelId(id),
        contextWindow,
        maxTokens,
        free: isFree,
        inputModalities: metadataEntry?.inputModalities ?? staticEntry?.inputModalities ?? inputModalities,
        reasoningEfforts: metadataEntry?.reasoningEfforts ?? staticEntry?.reasoningEfforts,
      })
    }
    return entries
  }

  const staticEntries = () => staticModels
    .filter((entry) => !excludedIds.has(entry.id))
    .map((entry) => ({
      ...entry,
      contextWindow: entry.contextWindow ?? fallbackContextWindow,
      maxTokens: entry.maxTokens ?? fallbackMaxTokens,
      inputModalities: entry.inputModalities ?? inputModalities,
    }))

  const fetchCatalog = async () => {
    // Metadata is advisory and cheap; a failure here never blocks the listing.
    const meta = await metadata()
    let entries
    let holdMs = 0
    try {
      const apiKey = await apiKeyOrThrow()
      const fetchImpl = resolveFetch()
      const response = await fetchImpl(`${baseURL}/models`, {
        method: 'GET',
        headers: requestHeaders(apiKey, sessionHeaderValue(undefined), 'application/json'),
      })
      if (!response.ok) {
        // A rate-limited listing tells us exactly how long not to ask again.
        const retryAfterMs = retryAfterFromHeaders(response.headers)
        const error = new Error(`HTTP ${response.status}`)
        if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs
        throw error
      }
      entries = parseCatalog(await response.json(), meta)
      if (entries.length === 0) throw new Error('catalog is empty after filtering')
      lastGoodCatalog = entries
    } catch (error) {
      holdMs = positiveSafeInteger(error?.retryAfterMs) ?? 0
      if (lastGoodCatalog !== undefined) {
        warn(`[opencode-free] model listing unavailable (${errorMessageOf(error)}); keeping the last good catalog`)
        entries = lastGoodCatalog
      } else {
        warn(`[opencode-free] model listing unavailable (${errorMessageOf(error)}); using the static model list`)
        entries = staticEntries()
      }
    }
    // `at` in the future is deliberate: it extends the cache past its TTL by the
    // provider's retry-after, so a 429 on /models is not re-requested every five
    // minutes for the whole cooldown window.
    catalogCache = { at: now() + holdMs, entries }
    return entries
  }

  /**
   * The raw (unfiltered) catalog. Cache lifetime is short because free lanes
   * change often; concurrent callers share one in-flight request so opening the
   * selector while a model call starts cannot double-fetch.
   */
  const catalog = async () => {
    if (catalogCache !== undefined && now() - catalogCache.at < CATALOG_TTL_MS) return catalogCache.entries
    if (catalogPromise !== undefined) return catalogPromise
    catalogPromise = fetchCatalog().finally(() => { catalogPromise = undefined })
    return catalogPromise
  }

  /** Look one model up, loading the catalog once when nothing has been listed yet. */
  const cachedEntry = (model) => {
    if (catalogCache === undefined) return undefined
    return catalogCache.entries.find((entry) => entry.id === model)
  }

  const entryFor = async (model) => {
    const cached = cachedEntry(model)
    if (cached !== undefined) return cached
    if (catalogCache !== undefined) return undefined
    try {
      const entries = await catalog()
      return entries.find((entry) => entry.id === model)
    } catch {
      // The static table still answers when the endpoint listing is unreachable.
      return undefined
    }
  }

  const buildPayload = async (generateOptions) => {
    const imageRefs = collectImageRefs(generateOptions.messages)
    let imageUrls
    if (imageRefs.size > 0) {
      if (readImage === undefined) {
        throw adapterFailure(
          'opencode-free: this model route advertises image input, but the attachment service is not mounted',
          'UNSUPPORTED_CONTENT',
        )
      }
      imageUrls = new Map()
      for (const [attachmentId, ref] of imageRefs) {
        try {
          const image = await readImage(ref)
          if (image === undefined || image === null || image.data === undefined) continue
          const mediaType = nonEmptyString(image.mediaType) ?? nonEmptyString(ref.mediaType) ?? 'image/png'
          imageUrls.set(String(attachmentId), `data:${mediaType};base64,${Buffer.from(image.data).toString('base64')}`)
        } catch (error) {
          warn(`[opencode-free] image attachment ${attachmentId} could not be read: ${errorMessageOf(error)}`)
        }
      }
    }

    const messages = serializeMessages(generateOptions.messages, imageUrls)
    if (typeof generateOptions.system === 'string' && generateOptions.system.trim().length > 0) {
      messages.unshift({ role: 'system', content: generateOptions.system })
    }

    const payload = {
      model: generateOptions.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
    }
    if (typeof generateOptions.temperature === 'number' && Number.isFinite(generateOptions.temperature)) {
      payload.temperature = generateOptions.temperature
    }
    if (positiveSafeInteger(generateOptions.maxTokens) !== undefined) {
      payload.max_tokens = generateOptions.maxTokens
    }
    if (Array.isArray(generateOptions.stop)) {
      const stop = generateOptions.stop.filter((value) => typeof value === 'string' && value.length > 0)
      if (stop.length > 0) payload.stop = stop
    }
    if (typeof generateOptions.reasoningEffort === 'string' && generateOptions.reasoningEffort.length > 0) {
      // An explicit "off" is expressed by omitting the field, not by sending
      // `none`: several Go models reject the literal (`iceman-contributor-free`
      // answers 400 "does not support reasoning_effort='none'"), and omitting is
      // what the OpenAI protocol means by "use your default".
      if (generateOptions.reasoningEffort !== 'none') {
        payload.reasoning_effort = generateOptions.reasoningEffort
      }
    }

    const tools = buildWireTools(generateOptions.tools)
    const toolNameMap = new Map()
    if (toolGate) {
      payload.tools = tools
      return { payload: ensureFreeLaneShape(payload, toolNameMap), toolNameMap }
    }
    if (tools.length > 0) payload.tools = tools
    return { payload, toolNameMap }
  }

  /**
   * Consume an OpenAI-style SSE body, yielding StreamChunk deltas and closing
   * blocks at the end. Returns the facts the caller needs to pick a finish
   * reason.
   */
  const consumeSse = async function* consumeSse(response, generateOptions, toolNameMap) {
    if (response.body === null || response.body === undefined || typeof response.body.getReader !== 'function') {
      throw adapterFailure('opencode-free: empty response body', 'EMPTY_RESPONSE')
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const restoreToolName = (name) => toolNameMap.get(name) ?? name
    const blocks = []
    let nextIndex = 0
    const toolCalls = new Map()
    const toolOrder = []
    let buffer = ''
    let sawDataFrame = false
    let streamEnded = false
    let finishReason
    let gotAnyContent = false
    let rawSnippet = ''

    /**
     * Pull one chunk, but never wait forever: a stalled upstream leaves the read
     * pending with no error to react to, so the idle timeout is what turns a hung
     * socket into a retryable failure. The caller's abort signal cannot cover
     * this case because no event fires.
     */
    const readNext = async () => {
      if (streamIdleTimeoutMs === undefined) return reader.read()
      let timer
      const stalled = new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(adapterFailure(
            `opencode-free: no data from the stream for ${streamIdleTimeoutMs}ms`,
            'TRANSPORT',
          ))
        }, streamIdleTimeoutMs)
      })
      try {
        return await Promise.race([reader.read(), stalled])
      } finally {
        clearTimeout(timer)
      }
    }

    try {
      for (;;) {
        if (streamEnded) break
        let result
        try {
          result = await readNext()
        } catch (error) {
          if (generateOptions.signal?.aborted) {
            throw adapterFailure('opencode-free: request aborted', 'ABORTED')
          }
          throw adapterFailure(`opencode-free: stream read failed: ${errorMessageOf(error)}`, 'TRANSPORT')
        }
        if (result.done) break
        const decoded = decoder.decode(result.value, { stream: true })
        buffer += decoded
        if (!sawDataFrame && rawSnippet.length < 4000) rawSnippet = (rawSnippet + decoded).slice(0, 4000)

        let newline
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline).trim()
          buffer = buffer.slice(newline + 1)
          if (!line.startsWith('data:')) continue
          sawDataFrame = true
          const payload = line.slice(5).trim()
          if (payload === '[DONE]') {
            streamEnded = true
            break
          }
          let data
          try {
            data = JSON.parse(payload)
          } catch {
            continue
          }
          const envelope = sseErrorEnvelope(data)
          if (envelope !== undefined) {
            throw adapterFailure(envelope.message, envelope.code, envelope.status === undefined ? undefined : { status: envelope.status })
          }

          const choice = Array.isArray(data.choices) ? data.choices[0] : undefined
          const delta = choice !== null && typeof choice === 'object' && choice.delta !== null && typeof choice.delta === 'object'
            ? choice.delta
            : {}
          if (typeof choice?.finish_reason === 'string') finishReason = choice.finish_reason

          const deltaContent = typeof delta.content === 'string' && delta.content.length > 0
            ? delta.content
            : (!gotAnyContent && typeof choice?.message?.content === 'string' ? choice.message.content : undefined)
          if (typeof delta.content === 'string' && delta.content.length > 0) gotAnyContent = true
          if (deltaContent !== undefined) {
            let block = blocks.find((candidate) => candidate.kind === 'text')
            if (block === undefined) {
              block = { index: nextIndex, kind: 'text', text: '' }
              nextIndex += 1
              blocks.push(block)
              yield { type: 'block-start', index: block.index, blockType: 'text' }
            }
            block.text += deltaContent
            yield { type: 'text-delta', index: block.index, text: deltaContent }
          }

          const reasoningDelta = typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0
            ? delta.reasoning_content
            : (typeof delta.reasoning === 'string' && delta.reasoning.length > 0 ? delta.reasoning : undefined)
          if (reasoningDelta !== undefined) {
            let block = blocks.find((candidate) => candidate.kind === 'reasoning')
            if (block === undefined) {
              block = { index: nextIndex, kind: 'reasoning', text: '' }
              nextIndex += 1
              blocks.push(block)
              yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
            }
            block.text += reasoningDelta
            yield { type: 'reasoning-delta', index: block.index, text: reasoningDelta }
          }

          if (Array.isArray(delta.tool_calls)) {
            for (const call of delta.tool_calls) {
              if (call === null || typeof call !== 'object') continue
              const wireIndex = Number.isInteger(call.index) ? call.index : 0
              let entry = toolCalls.get(wireIndex)
              if (entry === undefined) {
                entry = { index: nextIndex, callId: `call_${wireIndex}`, name: undefined, text: '', announced: false }
                nextIndex += 1
                toolCalls.set(wireIndex, entry)
              }
              if (typeof call.id === 'string' && call.id.length > 0) entry.callId = call.id
              if (typeof call.function?.name === 'string' && call.function.name.length > 0) entry.name = call.function.name
              const fragment = typeof call.function?.arguments === 'string' ? call.function.arguments : ''
              entry.text += fragment
              // A block with no usable name is never announced: the assembler
              // would otherwise build a nameless tool call and the harness would
              // replay it, which the endpoint rejects with HTTP 400.
              if (!entry.announced) {
                if (!isUsableToolName(entry.name)) continue
                entry.announced = true
                toolOrder.push(entry.index)
                yield { type: 'block-start', index: entry.index, blockType: 'tool-call' }
                yield {
                  type: 'tool-call-delta',
                  index: entry.index,
                  id: entry.callId,
                  name: restoreToolName(entry.name),
                  argumentsDelta: entry.text,
                }
                continue
              }
              yield {
                type: 'tool-call-delta',
                index: entry.index,
                id: entry.callId,
                ...(entry.name === undefined ? {} : { name: restoreToolName(entry.name) }),
                argumentsDelta: fragment,
              }
            }
          }

          const usage = data.usage
          if (usage !== null && typeof usage === 'object') {
            const promptTokens = integerOrZero(usage.prompt_tokens)
            const cachedTokens = integerOrZero(usage.prompt_tokens_details?.cached_tokens)
              ?? integerOrZero(usage.prompt_cache_hit_tokens)
              ?? 0
            const outputTokens = integerOrZero(usage.completion_tokens) ?? 0
            const reasoningTokens = integerOrZero(usage.completion_tokens_details?.reasoning_tokens)
            const inputTokens = cachedTokens > 0 && promptTokens !== undefined
              ? Math.max(0, promptTokens - cachedTokens)
              : (promptTokens ?? 0)
            yield {
              type: 'usage',
              usage: {
                inputTokens,
                outputTokens,
                ...(promptTokens === undefined ? {} : { totalTokens: promptTokens + outputTokens }),
                ...(cachedTokens > 0 ? { cacheReadTokens: cachedTokens } : {}),
                ...(reasoningTokens !== undefined && reasoningTokens > 0 ? { reasoningTokens } : {}),
              },
            }
          }
        }
      }
    } finally {
      // Releasing the lock without cancelling leaves the socket open; cancel first.
      await reader.cancel().catch(() => {})
      try { reader.releaseLock() } catch { /* already released */ }
    }

    if (!sawDataFrame) {
      const snippet = rawSnippet.trim()
      if (snippet.length > 0) {
        throw adapterFailure(
          `opencode-free: response is not SSE (no data: frame); body begins: ${snippet.slice(0, 400)}`,
          'SERVER',
        )
      }
      // An empty body is an incomplete stream; the caller reports max-tokens below.
    }

    // Close blocks in creation order (tool calls first, then text, then reasoning).
    let blockCount = 0
    for (const index of toolOrder) {
      const entry = [...toolCalls.values()].find((candidate) => candidate.index === index)
      if (entry === undefined || !isUsableToolName(entry.name)) continue
      blockCount += 1
      yield {
        type: 'block-end',
        index,
        block: {
          type: 'tool-call',
          id: entry.callId,
          name: restoreToolName(entry.name),
          arguments: wireToolArguments(entry.text),
        },
      }
    }
    const textBlock = blocks.find((candidate) => candidate.kind === 'text')
    if (textBlock !== undefined) {
      blockCount += textBlock.text.trim().length > 0 ? 1 : 0
      yield { type: 'block-end', index: textBlock.index, block: { type: 'text', text: textBlock.text } }
    }
    const reasoningBlock = blocks.find((candidate) => candidate.kind === 'reasoning')
    if (reasoningBlock !== undefined && reasoningBlock.text.trim().length > 0) {
      blockCount += 1
      yield { type: 'block-end', index: reasoningBlock.index, block: { type: 'reasoning', text: reasoningBlock.text } }
    }

    return {
      finishReason,
      streamEnded,
      sawDataFrame,
      blockCount: blockCount > 0,
      toolCallCount: toolOrder.length,
      argsTruncated: [...toolCalls.values()].some((entry) => isTruncatedArguments(entry.text)),
      droppedUnnamedCalls: [...toolCalls.values()].some((entry) => !entry.announced),
    }
  }

  const finishReasonFor = (outcome) => {
    const truncatedStream = outcome.finishReason === undefined && !outcome.streamEnded
    const incompleteTools = outcome.finishReason === undefined && outcome.toolCallCount > 0
    // An incomplete body must report max-tokens (safe to repeat), never
    // tool-calls: reporting tool-calls would execute a half-parsed call.
    if (outcome.finishReason === 'length'
      || incompleteTools
      || truncatedStream
      || outcome.argsTruncated
      || (outcome.droppedUnnamedCalls && outcome.toolCallCount === 0)) {
      return { kind: 'max-tokens' }
    }
    // Only a parsed call can be executed; a bare `tool_calls` finish reason with
    // no announced call (every fragment nameless) is not actionable.
    if (outcome.toolCallCount > 0) return { kind: 'tool-calls' }
    if (!outcome.blockCount) {
      // A terminal `stop` with zero content blocks would silently end the turn;
      // DSH classifies this as EMPTY_RESPONSE (safe to retry).
      return {
        kind: 'error',
        failure: {
          message: 'opencode-free: empty model response (no content blocks)',
          code: 'EMPTY_RESPONSE',
        },
      }
    }
    return { kind: 'stop' }
  }

  const adapter = {
    providerInfo(registeredProvider) {
      return { id: registeredProvider, name: displayName }
    },

    providerRetryPolicy() {
      return undefined
    },

    imageRequestPricing() {
      return undefined
    },

    imageRequestTarget(_registeredProvider, _model, image) {
      return { width: image.width, height: image.height, maxBytes: image.bytes }
    },

    async listModels(registeredProvider) {
      const entries = await catalog()
      // A model that recently refused a real request is not advertised until its
      // cooldown window ends: a free lane lists models it will 429 for this
      // account/IP, and offering them only produces a failed first turn.
      const laneLimited = laneLimitedRemaining() > 0
      const visible = hideUnavailable
        ? entries.filter((entry) => unavailableFor(entry.id) === undefined
          && (!laneLimited || fallbackModelFor(entry.id) !== undefined))
        : entries
      // Never advertise an empty list: when every model is cooling down the
      // provider would vanish from the selector, leaving no way back to it. Keep
      // the rows and label them, so the lane stays visible and the user knows why.
      const coolingOnly = hideUnavailable && visible.length === 0 && entries.length > 0
      const rows = coolingOnly ? entries : visible
      return rows.map((entry) => ({
        provider: registeredProvider,
        id: entry.id,
        name: entry.name,
        inputModalities: [...(entry.inputModalities ?? inputModalities)],
        // The `Free` badge is what tells a selector this row costs nothing; it
        // travels with catalog discovery only, never with a model request.
        badge: coolingOnly && entry.free !== false
          ? { text: { en: 'Cooling down', zh: '冷却中' }, tone: 'success' }
          : entry.free === false
            ? undefined
            : { text: { en: 'Free', zh: '免费' }, tone: 'success' },
      }))
    },

    async resolveModel(registeredProvider, model) {
      // Resolving before the first listing must still read the live catalog:
      // otherwise the picker would show fallback capacities and no thinking
      // ladder for a model the endpoint already described.
      const entry = await entryFor(model)
      const staticEntry = staticById.get(model)
      const contextWindow = positiveSafeInteger(entry?.contextWindow)
        ?? positiveSafeInteger(staticEntry?.contextWindow)
        ?? fallbackContextWindow
      const defaultMaxTokens = positiveSafeInteger(entry?.maxTokens)
        ?? positiveSafeInteger(staticEntry?.maxTokens)
        ?? fallbackMaxTokens
      const efforts = entry?.reasoningEfforts ?? staticEntry?.reasoningEfforts
      return {
        provider: registeredProvider,
        id: model,
        name: nonEmptyString(entry?.name) ?? nonEmptyString(staticEntry?.name) ?? humanizeModelId(model),
        inputModalities: [...(entry?.inputModalities ?? staticEntry?.inputModalities ?? inputModalities)],
        context: { contextWindow },
        defaultMaxTokens,
        // Only a route with a declared ladder gets a thinking picker; absent
        // effort metadata means the provider default applies, which is the
        // honest answer for a model whose ladder we do not know.
        ...(efforts === undefined || efforts.length === 0
          ? {}
          : { reasoning: { efforts: efforts.map((effort) => ({ id: effort.id, name: effort.name })) } }),
      }
    },

    async prepareCall(registeredProvider, model, signal) {
      return {
        model: await adapter.resolveModel(registeredProvider, model, signal),
        stream: (generateOptions) => adapter.stream(generateOptions),
      }
    },

    async *stream(generateOptions) {
      const pool = options.pool !== undefined && options.pool !== null ? options.pool : undefined
      const sessionKey = generateOptions.sessionId === undefined || generateOptions.sessionId === null
        ? undefined
        : String(generateOptions.sessionId)
      const sessionValue = sessionHeaderValue(generateOptions.sessionId)
      const goSessionValue = sessionKey !== undefined && sessionKey.length > 0 ? sessionKey : randomUUID()
      const primaryTried = new Set()
      const fallbackTried = new Set()
      let activeMode = 'primary'
      let activePool = pool
      let account
      let lastFailure
      try {
        if (laneLimitedRemaining() > 0) {
          const mapped = fallbackModelFor(generateOptions.model)
          if (mapped === undefined) {
            const retryAfterMs = laneLimitedRemaining()
            const retryAfterSec = Math.max(1, Math.ceil(retryAfterMs / 1000))
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: {
                  message: `opencode-free: free lane is cooling down; next available in ${retryAfterSec}s (${laneLimitedMessage})`,
                  code: 'RATE_LIMIT',
                  providerRetryAfterMs: retryAfterMs,
                },
              },
            }
            return
          }
          activeMode = 'fallback'
          warn(`[opencode-free] free lane cooling; sending "${generateOptions.model}" through Go plan model "${mapped}"`)
        }
        const { payload, toolNameMap } = await buildPayload(generateOptions)
        if (activeMode === 'fallback') payload.model = fallbackModelFor(generateOptions.model)
        const fetchImpl = resolveFetch()
        let body = JSON.stringify(payload)
        for (;;) {
          const mode = activeMode
          activePool = mode === 'fallback' ? fallbackPool : pool
          const tried = mode === 'fallback' ? fallbackTried : primaryTried
          account = undefined
          let apiKey
          if (activePool !== undefined) {
            account = await activePool.acquire(sessionKey, tried)
            if (account === undefined) {
              if (lastFailure !== undefined) {
                yield { type: 'finish', reason: { kind: 'error', failure: lastFailure } }
                return
              }
              if (activePool.hasCoolingAccount()) {
                const retryAfterMs = activePool.earliestRecoveryMs() ?? 0
                const retryAfterSec = Math.max(1, Math.ceil(retryAfterMs / 1000))
                yield {
                  type: 'finish',
                  reason: {
                    kind: 'error',
                    failure: {
                      message: mode === 'fallback'
                        ? `opencode-free: Go fallback pool is cooling down; next available in ${retryAfterSec}s`
                        : `opencode-free: all pooled accounts are cooling down; next available in ${retryAfterSec}s`,
                      code: 'RATE_LIMIT',
                      ...(retryAfterMs > 0 ? { providerRetryAfterMs: retryAfterMs } : {}),
                    },
                  },
                }
                return
              }
              throw adapterFailure(
                mode === 'fallback'
                  ? 'opencode-free: Go fallback has no usable pooled API key; configure pool.accounts or apiKeyEnv.'
                  : 'opencode-free: no API key configured. Set the apiKeyEnv environment variable / credential, '
                    + 'or enable anonymous mode for the free lane.',
                'MISSING_CREDENTIAL',
              )
            }
            tried.add(account.index)
            apiKey = account.key
          } else if (mode === 'fallback') {
            let key
            try {
              key = getFallbackApiKey === undefined ? await getApiKey() : await getFallbackApiKey()
            } catch (error) {
              throw adapterFailure(`opencode-free: Go fallback credential resolution failed: ${errorMessageOf(error)}`, 'INVALID_CREDENTIAL')
            }
            if (typeof key !== 'string' || key.length === 0) {
              throw adapterFailure(
                'opencode-free: Go fallback needs an API key; configure apiKeyEnv or pool.accounts.',
                'MISSING_CREDENTIAL',
              )
            }
            apiKey = key
          } else {
            apiKey = await apiKeyOrThrow()
          }
          const targetBaseURL = mode === 'fallback' ? fallbackBaseURL : baseURL
          const targetSessionValue = mode === 'fallback' ? goSessionValue : sessionValue
          const send = (bodyText) => fetchImpl(`${targetBaseURL}/chat/completions`, {
            method: 'POST',
            headers: requestHeaders(apiKey, targetSessionValue, 'text/event-stream'),
            body: bodyText,
            ...(generateOptions.signal === undefined ? {} : { signal: generateOptions.signal }),
          })
          let response = await send(body)
          let preReadBody
          // Self-healing effort: a model whose ladder does not include the sent
          // value refuses the whole request. Dropping the field once is what makes
          // a picker value a preference instead of a hard failure.
          if (!response.ok && payload.reasoning_effort !== undefined) {
            const refusal = await responseText(response)
            if (REASONING_EFFORT_REFUSAL.test(refusal)) {
              delete payload.reasoning_effort
              body = JSON.stringify(payload)
              response = await send(body)
            } else {
              preReadBody = refusal
            }
          }
          if (!response.ok) {
            const responseBody = preReadBody ?? await responseText(response)
            const failure = failureForHttpStatus(response.status, responseBody)
            const retryAfterMs = retryAfterFromHeaders(response.headers)
            if (retryAfterMs !== undefined && retryAfterMs > 0) failure.providerRetryAfterMs = retryAfterMs
            if (isFreeLimitFailure(response.status, responseBody, failure)) {
              markLaneLimited(retryAfterMs, failure.message)
              const mapped = fallbackModelFor(generateOptions.model)
              if (mode === 'primary' && mapped !== undefined) {
                warn(`[opencode-free] free lane limited; retrying "${generateOptions.model}" through Go plan model "${mapped}"`)
                activeMode = 'fallback'
                payload.model = mapped
                body = JSON.stringify(payload)
                lastFailure = undefined
                continue
              }
              markModelUnavailable(generateOptions.model, failure)
              yield { type: 'finish', reason: { kind: 'error', failure } }
              return
            }
            const accountScoped = failure.code === 'AUTH' || failure.code === 'RATE_LIMIT' || failure.code === 'QUOTA'
            if (activePool !== undefined && accountScoped
              && activePool.markFailure(account.index, failure.code, retryAfterMs)) {
              lastFailure = failure
              continue
            }
            markModelUnavailable(generateOptions.model, failure)
            yield { type: 'finish', reason: { kind: 'error', failure } }
            return
          }
          const outcome = yield* consumeSse(response, generateOptions, toolNameMap)
          if (activePool !== undefined && account !== undefined) activePool.markSuccess(account.index)
          yield { type: 'finish', reason: finishReasonFor(outcome) }
          return
        }
      } catch (error) {
        const failure = classifyThrownFailure(error)
        if (generateOptions.signal?.aborted || failure.code === 'ABORTED') {
          yield {
            type: 'finish',
            reason: {
              kind: 'aborted',
              failure: { message: 'opencode-free: request aborted', code: 'ABORTED' },
            },
          }
          return
        }
        const accountScoped = failure.code === 'AUTH' || failure.code === 'RATE_LIMIT' || failure.code === 'QUOTA'
        if (activePool !== undefined && account !== undefined && accountScoped) {
          activePool.markFailure(account.index, failure.code, failure.providerRetryAfterMs)
        } else {
          markModelUnavailable(generateOptions.model, failure)
        }
        yield { type: 'finish', reason: { kind: 'error', failure } }
      }
    },
  }

  // Expose the resolved route for diagnostics/tests without relying on internals.
  Object.defineProperty(adapter, 'provider', { value: provider, enumerable: false })
  return adapter
}

export default createOpenCodeFreeAdapter
