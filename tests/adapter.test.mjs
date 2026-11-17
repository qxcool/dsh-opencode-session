// Local behavioral tests for the built-in OpenCode free-model provider.
//
// Everything runs against a throwaway node:http server on 127.0.0.1 — no real
// network access. Covers: catalog filtering/fallback/caching, model resolution,
// SSE text/reasoning/tool-call/usage parsing, finish-reason mapping, header and
// credential handling, aborts, error paths, and plugin-level registration.
//
// Run: node tests/adapter.test.mjs

import assert from 'node:assert/strict'
import http from 'node:http'
import { createOpenCodeFreeAdapter, DEFAULT_STATIC_MODELS } from '../lib/adapter.js'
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

// ── test server ─────────────────────────────────────────────────────────────

function startServer(handler) {
  return new Promise((resolve) => {
    const requests = []
    const server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => { raw += chunk })
      req.on('end', () => {
        let body
        try { body = raw.length > 0 ? JSON.parse(raw) : undefined } catch { body = raw }
        const request = { method: req.method, url: req.url, headers: req.headers, body, raw }
        requests.push(request)
        try {
          handler(request, res)
        } catch (error) {
          res.statusCode = 500
          res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } }))
        }
      })
    })
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        requests,
        close: () => new Promise((done) => server.close(done)),
      })
    })
  })
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

function sseFrames(res, frames, { head = 200 } = {}) {
  res.writeHead(head, { 'content-type': 'text/event-stream' })
  for (const frame of frames) {
    res.write(`data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`)
  }
  res.end()
}

function textChunk(content, extra = {}) {
  return { choices: [{ delta: { content }, ...extra }] }
}

function finishChunk(reason, extra = {}) {
  return { choices: [{ delta: {}, finish_reason: reason }], ...extra }
}

async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

function chunkTypes(chunks) {
  return chunks.map((chunk) => chunk.type)
}

function makeAdapter(url, overrides = {}) {
  return createOpenCodeFreeAdapter({
    provider: 'opencode-free',
    displayName: 'OpenCode Free',
    baseURL: url,
    getApiKey: async () => 'test-key',
    logger: { warn() {}, info() {} },
    ...overrides,
  })
}

/** Run a stream and pull the terminal finish chunk. */
async function finishOf(chunks) {
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.ok(finish, 'expected a finish chunk')
  return finish.reason
}

// ── catalog ─────────────────────────────────────────────────────────────────

const catalogServer = await startServer((request, res) => {
  if (request.url === '/models') {
    sendJson(res, 200, {
      data: [
        { id: 'longcat-2.5-free', object: 'model' },
        { id: 'hy4-flash-free', object: 'model' },
        { id: 'deepseek-v4-flash', object: 'model' },
        { id: 'other-model', name: 'Other Model', context_window: 128000 },
      ],
    })
    return
  }
  sendJson(res, 404, { error: { message: 'not found' } })
})

try {
  const adapter = makeAdapter(catalogServer.url)
  const models = await adapter.listModels('opencode-free')
  await check('listModels keeps only -free ids by default', () => {
    assert.deepEqual(models.map((model) => model.id), ['longcat-2.5-free', 'hy4-flash-free'])
  })
  await check('listModels maps provider/name/modalities', () => {
    assert.equal(models[0].provider, 'opencode-free')
    assert.equal(models[0].name, 'LongCat 2.5 Free')
    assert.deepEqual(models[0].inputModalities, ['text', 'image'])
  })
  await check('listModels sends authorization and opencode headers', () => {
    const headers = catalogServer.requests[0].headers
    assert.equal(headers.authorization, 'Bearer test-key')
    assert.ok(typeof headers['x-opencode-session'] === 'string' && headers['x-opencode-session'].length > 0)
    assert.match(headers['user-agent'], /^opencode\/[a-z0-9-]+\/2\.\d+\.\d+\/[a-z0-9-]+$/i)
    assert.match(headers['x-opencode-project'], /^[0-9a-f]{40}$/)
  })

  const allAdapter = makeAdapter(catalogServer.url, { includeAll: true })
  const allModels = await allAdapter.listModels('opencode-free')
  await check('listModels includeAll keeps every id', () => {
    assert.deepEqual(allModels.map((model) => model.id), [
      'longcat-2.5-free', 'hy4-flash-free', 'deepseek-v4-flash', 'other-model',
    ])
  })
  await check('listModels maps a remote name and modality default', () => {
    assert.equal(allModels[3].name, 'Other Model')
    assert.deepEqual(allModels[3].inputModalities, ['text', 'image'])
  })

  // Caching: one HTTP call within the 5 minute window, a second after it expires.
  {
    let clock = 0
    const countModelsCalls = () => catalogServer.requests.filter((request) => request.url === '/models').length
    const baseline = countModelsCalls()
    const cached = makeAdapter(catalogServer.url, { now: () => clock })
    await cached.listModels('opencode-free')
    await cached.listModels('opencode-free')
    await check('listModels caches the catalog for 5 minutes', () => {
      assert.equal(countModelsCalls() - baseline, 1)
    })
    clock += 5 * 60_000 + 1
    await cached.listModels('opencode-free')
    await check('listModels refreshes the catalog after the TTL', () => {
      assert.equal(countModelsCalls() - baseline, 2)
    })
  }
} finally {
  await catalogServer.close()
}

// Fallback catalog on HTTP failure and on an empty payload.
for (const [label, respond] of [
  ['HTTP failure', (res) => sendJson(res, 503, { error: { message: 'unavailable' } })],
  ['empty listing', (res) => sendJson(res, 200, { data: [] })],
  ['listing without -free models', (res) => sendJson(res, 200, { data: [{ id: 'paid-model' }] })],
]) {
  const server = await startServer((request, res) => {
    if (request.url === '/models') respond(res)
    else sendJson(res, 404, {})
  })
  try {
    const adapter = makeAdapter(server.url)
    const models = await adapter.listModels('opencode-free')
    await check(`listModels falls back to the static list on ${label}`, () => {
      assert.deepEqual(models.map((model) => model.id), DEFAULT_STATIC_MODELS.map((model) => model.id))
      assert.ok(models.some((model) => model.id === 'longcat-2.5-free'))
      assert.ok(models.some((model) => model.id === 'hy4-flash-free'))
    })
  } finally {
    await server.close()
  }
}

// ── resolveModel ────────────────────────────────────────────────────────────

{
  const server = await startServer((request, res) => {
    if (request.url === '/models') sendJson(res, 200, { data: [{ id: 'longcat-2.5-free' }] })
    else sendJson(res, 404, {})
  })
  try {
    const adapter = makeAdapter(server.url)
    await adapter.listModels('opencode-free')
    const known = await adapter.resolveModel('opencode-free', 'longcat-2.5-free')
    await check('resolveModel returns static capacities', () => {
      assert.equal(known.provider, 'opencode-free')
      assert.equal(known.id, 'longcat-2.5-free')
      assert.equal(known.name, 'LongCat 2.5 Free')
      assert.equal(known.context.contextWindow, 1_000_000)
      assert.equal(known.defaultMaxTokens, 262_144)
    })
    // A second adapter (empty cache) still resolves capacities from the static table.
    const fresh = makeAdapter(server.url)
    const unknown = await fresh.resolveModel('opencode-free', 'mystery-model')
    await check('resolveModel falls back to 1M / 256K defaults', () => {
      assert.equal(unknown.context.contextWindow, 1_000_000)
      assert.equal(unknown.defaultMaxTokens, 262_144)
      assert.equal(unknown.name, 'Mystery Model')
    })
  } finally {
    await server.close()
  }
}

// ── streaming: text, reasoning, usage, headers ──────────────────────────────

const streamServer = await startServer((request, res) => {
  if (request.url === '/chat/completions') {
    sseFrames(res, [
      { choices: [{ delta: { reasoning_content: 'Think ' } }] },
      { choices: [{ delta: { reasoning_content: 'hard' } }] },
      textChunk('Hello'),
      textChunk(' world'),
      finishChunk('stop', {
        usage: {
          prompt_tokens: 100,
          completion_tokens: 10,
          prompt_tokens_details: { cached_tokens: 40 },
        },
      }),
      '[DONE]',
    ])
    return
  }
  sendJson(res, 404, {})
})

try {
  const adapter = makeAdapter(streamServer.url)
  const chunks = await collect(adapter.stream({
    provider: 'opencode-free',
    model: 'longcat-2.5-free',
    sessionId: 'session-abc',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'system prompt' }] },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ],
    tools: [{ name: 'pwsh', description: 'run shell', parameters: { type: 'object', properties: {} } }],
  }))

  await check('stream emits reasoning and text blocks in protocol order', () => {
    assert.deepEqual(chunkTypes(chunks), [
      'block-start', 'reasoning-delta', 'reasoning-delta',
      'block-start', 'text-delta', 'text-delta',
      'usage', 'block-end', 'block-end', 'finish',
    ])
    assert.deepEqual(chunks[0], { type: 'block-start', index: 0, blockType: 'reasoning' })
    assert.deepEqual(chunks[3], { type: 'block-start', index: 1, blockType: 'text' })
    assert.deepEqual(chunks[7].block, { type: 'text', text: 'Hello world' })
    assert.deepEqual(chunks[8].block, { type: 'reasoning', text: 'Think hard' })
  })
  await check('stream maps usage with disjoint cache accounting', () => {
    const usage = chunks.find((chunk) => chunk.type === 'usage').usage
    assert.equal(usage.inputTokens, 60)
    assert.equal(usage.outputTokens, 10)
    assert.equal(usage.cacheReadTokens, 40)
    assert.equal(usage.totalTokens, 110)
  })
  await check('stream finishes with kind stop', async () => {
    assert.deepEqual(assertStreamProtocol(chunks), { kind: 'stop' })
  })

  const request = streamServer.requests.find((entry) => entry.url === '/chat/completions')
  await check('stream sends OpenAI chat payload', () => {
    assert.equal(request.method, 'POST')
    assert.equal(request.body.model, 'longcat-2.5-free')
    assert.equal(request.body.stream, true)
    assert.deepEqual(request.body.stream_options, { include_usage: true })
    assert.deepEqual(request.body.messages[0].role, 'system')
    // The free-lane gate appends its placeholder-tool note to the system prompt.
    assert.ok(request.body.messages[0].content.startsWith('system prompt'))
    assert.deepEqual(request.body.messages[1], { role: 'user', content: 'hi' })
    assert.match(request.headers['content-type'], /application\/json/)
    assert.equal(request.headers.accept, 'text/event-stream')
  })
  await check('stream sends authorization and x-opencode-session from options.sessionId', () => {
    assert.equal(request.headers.authorization, 'Bearer test-key')
    assert.equal(request.headers['x-opencode-session'], 'session-abc')
    assert.equal(request.headers['x-opencode-session-id'], 'session-abc')
    assert.equal(request.headers['x-session-affinity'], 'session-abc')
    assert.equal(request.headers['x-session-id'], 'session-abc')
  })
  await check('stream enforces the free-lane read/shell tool shape', () => {
    const names = request.body.tools.map((tool) => tool.function.name)
    assert.ok(names.includes('pwsh'))
    assert.ok(names.includes('read'))
    assert.ok(names.includes('shell'))
    const read = request.body.tools.find((tool) => tool.function.name === 'read')
    assert.equal(read.function.parameters.required[0], 'path')
  })
  // The injected gate tools come with a system note asking the model not to call them.
  await check('stream appends the injected-tools system note', () => {
    const system = request.body.messages.find((message) => message.role === 'system')
    assert.match(system.content, /placeholders? that do nothing/)
  })
} finally {
  await streamServer.close()
}

// ── streaming: tool calls ───────────────────────────────────────────────────

{
  const server = await startServer((request, res) => {
    sseFrames(res, [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read', arguments: '' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] } }] },
      finishChunk('tool_calls'),
      '[DONE]',
    ])
  })
  try {
    const adapter = makeAdapter(server.url)
    const chunks = await collect(adapter.stream({
      provider: 'opencode-free',
      model: 'hy4-flash-free',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'read a.txt' }] }],
    }))
    await check('stream parses tool-call fragments into one block', () => {
      const start = chunks.find((chunk) => chunk.type === 'block-start')
      assert.equal(start.blockType, 'tool-call')
      const deltas = chunks.filter((chunk) => chunk.type === 'tool-call-delta')
      assert.equal(deltas.length, 3)
      assert.equal(deltas[0].id, 'call_1')
      assert.equal(deltas[0].name, 'read')
      assert.equal(deltas[0].argumentsDelta, '')
      assert.equal(deltas[2].argumentsDelta, '"a.txt"}')
      const end = chunks.find((chunk) => chunk.type === 'block-end')
      assert.deepEqual(end.block, {
        type: 'tool-call', id: 'call_1', name: 'read', arguments: '{"path":"a.txt"}',
      })
    })
    await check('stream finishes with kind tool-calls', async () => {
      assert.deepEqual(assertStreamProtocol(chunks), { kind: 'tool-calls' })
    })
  } finally {
    await server.close()
  }
}

// ── finish reason mapping ───────────────────────────────────────────────────

{
  const server = await startServer((request, res) => {
    sseFrames(res, [textChunk('truncated'), finishChunk('length'), '[DONE]'])
  })
  try {
    const adapter = makeAdapter(server.url)
    const chunks = await collect(adapter.stream({
      provider: 'opencode-free',
      model: 'x',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    await check('finish reason length maps to max-tokens', async () => {
      assert.deepEqual(await finishOf(chunks), { kind: 'max-tokens' })
    })
  } finally {
    await server.close()
  }
}

{
  const server = await startServer((request, res) => {
    // Connection closes without finish_reason and without [DONE].
    sseFrames(res, [textChunk('half')])
  })
  try {
    const adapter = makeAdapter(server.url)
    const chunks = await collect(adapter.stream({
      provider: 'opencode-free',
      model: 'x',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    await check('a cut connection maps to max-tokens instead of stop', async () => {
      assert.deepEqual(await finishOf(chunks), { kind: 'max-tokens' })
    })
  } finally {
    await server.close()
  }
}

{
  const server = await startServer((request, res) => {
    sseFrames(res, [finishChunk('stop'), '[DONE]'])
  })
  try {
    const adapter = makeAdapter(server.url)
    const chunks = await collect(adapter.stream({
      provider: 'opencode-free',
      model: 'x',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    await check('a zero-block response reports an EMPTY_RESPONSE error', async () => {
      const reason = await finishOf(chunks)
      assert.equal(reason.kind, 'error')
      assert.equal(reason.failure.code, 'EMPTY_RESPONSE')
    })
  } finally {
    await server.close()
  }
}

// ── DSH StreamChunk protocol conformance ────────────────────────────────────

/** Assert the invariants documented on DSH's `StreamChunk` union. */
function assertStreamProtocol(chunks) {
  const allowed = new Set([
    'block-start', 'text-delta', 'reasoning-delta', 'tool-call-delta', 'block-end', 'usage', 'finish',
  ])
  const started = new Map()
  const ended = new Set()
  let finishes = 0
  for (const [position, chunk] of chunks.entries()) {
    assert.ok(allowed.has(chunk.type), `unexpected chunk type ${chunk.type}`)
    if (chunk.type === 'block-start') {
      assert.ok(Number.isInteger(chunk.index) && chunk.index >= 0)
      assert.equal(started.has(chunk.index), false, 'a block must start once')
      assert.ok(['text', 'reasoning', 'tool-call'].includes(chunk.blockType))
      started.set(chunk.index, chunk.blockType)
      continue
    }
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta') {
      assert.ok(started.has(chunk.index), 'delta before block-start')
      if (chunk.type === 'tool-call-delta') {
        assert.equal(typeof chunk.id, 'string')
        assert.equal(typeof chunk.argumentsDelta, 'string')
      } else {
        assert.equal(typeof chunk.text, 'string')
      }
      continue
    }
    if (chunk.type === 'usage') {
      assert.ok(Number.isInteger(chunk.usage.inputTokens) && chunk.usage.inputTokens >= 0)
      assert.ok(Number.isInteger(chunk.usage.outputTokens) && chunk.usage.outputTokens >= 0)
      continue
    }
    if (chunk.type === 'block-end') {
      assert.ok(started.has(chunk.index), 'block-end before block-start')
      assert.equal(ended.has(chunk.index), false, 'a block must end once')
      assert.equal(chunk.block.type, started.get(chunk.index))
      ended.add(chunk.index)
      continue
    }
    assert.equal(chunk.type, 'finish')
    finishes += 1
    assert.ok(chunk.reason !== null && typeof chunk.reason === 'object' && typeof chunk.reason.kind === 'string')
    assert.equal(position, chunks.length - 1, 'finish must be terminal')
  }
  assert.equal(finishes, 1, 'exactly one finish chunk')
  const reason = chunks.at(-1).reason
  if (reason.kind !== 'error' && reason.kind !== 'aborted') {
    // Every block that started must be closed on a successful stream.
    for (const index of started.keys()) assert.ok(ended.has(index), `block ${index} was never closed`)
  }
  return reason
}

{
  const server = await startServer((request, res) => {
    sseFrames(res, [
      { choices: [{ delta: { content: 'plan: ' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_2', function: { name: 'shell', arguments: '{"command":"ls"}' } }] } }] },
      finishChunk('tool_calls'),
      '[DONE]',
    ])
  })
  try {
    const adapter = makeAdapter(server.url)
    const chunks = await collect(adapter.stream({
      provider: 'opencode-free',
      model: 'x',
      sessionId: 'session-protocol',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'list files' }] }],
    }))
    await check('mixed text + tool-call stream satisfies the StreamChunk protocol', () => {
      const reason = assertStreamProtocol(chunks)
      assert.deepEqual(reason, { kind: 'tool-calls' })
    })
  } finally {
    await server.close()
  }
}

// ── HTTP error paths ────────────────────────────────────────────────────────

{
  const server = await startServer((request, res) => {
    sendJson(res, 500, { error: { message: 'boom' } })
  })
  try {
    const adapter = makeAdapter(server.url)
    const chunks = await collect(adapter.stream({
      provider: 'opencode-free',
      model: 'x',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    await check('HTTP 5xx becomes an error finish with SERVER code', async () => {
      const reason = await finishOf(chunks)
      assert.equal(reason.kind, 'error')
      assert.equal(reason.failure.code, 'SERVER')
      assert.equal(reason.failure.status, 500)
      assert.match(reason.failure.message, /boom/)
    })
  } finally {
    await server.close()
  }
}

{
  const server = await startServer((request, res) => {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7' })
    res.end(JSON.stringify({ error: { message: 'rate limited' } }))
  })
  try {
    const adapter = makeAdapter(server.url)
    const chunks = await collect(adapter.stream({
      provider: 'opencode-free',
      model: 'x',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    await check('HTTP 429 becomes RATE_LIMIT with providerRetryAfterMs', async () => {
      const reason = await finishOf(chunks)
      assert.equal(reason.kind, 'error')
      assert.equal(reason.failure.code, 'RATE_LIMIT')
      assert.equal(reason.failure.providerRetryAfterMs, 7000)
    })
  } finally {
    await server.close()
  }
}

{
  const server = await startServer((request, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<html>not an sse stream</html>')
  })
  try {
    const adapter = makeAdapter(server.url)
    const chunks = await collect(adapter.stream({
      provider: 'opencode-free',
      model: 'x',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    await check('a non-SSE body reports an error instead of a silent empty stream', async () => {
      const reason = await finishOf(chunks)
      assert.equal(reason.kind, 'error')
      assert.equal(reason.failure.code, 'SERVER')
      assert.match(reason.failure.message, /not SSE/)
    })
  } finally {
    await server.close()
  }
}

{
  // A closed port: fetch rejects with a transport error, which must be retryable.
  const probe = await startServer((request, res) => res.end('{}'))
  const deadUrl = probe.url
  await probe.close()
  const adapter = makeAdapter(deadUrl)
  const chunks = await collect(adapter.stream({
    provider: 'opencode-free',
    model: 'x',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  }))
  await check('a connection failure becomes a retryable TRANSPORT error', async () => {
    const reason = await finishOf(chunks)
    assert.equal(reason.kind, 'error')
    assert.equal(reason.failure.code, 'TRANSPORT')
  })
}

// ── abort, credentials, images ──────────────────────────────────────────────

{
  const controller = new AbortController()
  const server = await startServer((request, res) => {
    res.on('error', () => {})
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify(textChunk('first'))}\n\n`)
    setTimeout(() => {
      if (res.destroyed) return
      res.write(`data: ${JSON.stringify(textChunk('late'))}\n\n`)
      res.end()
    }, 300)
  })
  try {
    const adapter = makeAdapter(server.url)
    const iterator = adapter.stream({
      provider: 'opencode-free',
      model: 'x',
      sessionId: 'session-abort',
      signal: controller.signal,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })[Symbol.asyncIterator]()
    const first = await iterator.next()
    assert.equal(first.value.type, 'block-start')
    controller.abort()
    const chunks = []
    for (;;) {
      const next = await iterator.next()
      if (next.done) break
      chunks.push(next.value)
    }
    await check('aborting options.signal yields an aborted finish', async () => {
      const reason = await finishOf(chunks)
      assert.equal(reason.kind, 'aborted')
      assert.equal(reason.failure.code, 'ABORTED')
    })
  } finally {
    controller.abort()
    await server.close()
  }
}

{
  const server = await startServer((request, res) => {
    sendJson(res, 200, { data: [] })
  })
  try {
    const noKey = makeAdapter(server.url, { getApiKey: async () => undefined })
    const chunks = await collect(noKey.stream({
      provider: 'opencode-free',
      model: 'x',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    await check('a missing API key reports MISSING_CREDENTIAL', async () => {
      const reason = await finishOf(chunks)
      assert.equal(reason.kind, 'error')
      assert.equal(reason.failure.code, 'MISSING_CREDENTIAL')
      assert.equal(server.requests.length, 0)
    })

    const anonymous = makeAdapter(server.url, { getApiKey: async () => undefined, anonymous: true })
    await anonymous.listModels('opencode-free')
    await check('anonymous mode sends the literal public bearer', () => {
      assert.equal(server.requests[0].headers.authorization, 'Bearer public')
    })
  } finally {
    await server.close()
  }
}

{
  const server = await startServer((request, res) => {
    sseFrames(res, [textChunk('image ok'), finishChunk('stop'), '[DONE]'])
  })
  try {
    const adapter = makeAdapter(server.url, {
      readImage: async () => ({ data: Uint8Array.from([1, 2, 3]), mediaType: 'image/png' }),
    })
    await collect(adapter.stream({
      provider: 'opencode-free',
      model: 'x',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'what is this?' },
          {
            type: 'image',
            attachment: { attachmentId: 'sha256:abc', mediaType: 'image/png', width: 1, height: 1, bytes: 3 },
          },
        ],
      }],
    }))
    await check('image blocks are inlined as data URLs', () => {
      const user = server.requests[0].body.messages.find((message) => message.role === 'user')
      assert.equal(user.content[0].type, 'text')
      assert.equal(user.content[1].type, 'image_url')
      assert.equal(user.content[1].image_url.url, 'data:image/png;base64,AQID')
    })
  } finally {
    await server.close()
  }
}

// ── tool history serialization + tool-name restoration ──────────────────────

{
  const server = await startServer((request, res) => {
    sseFrames(res, [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_aliased', function: { name: 'read_client', arguments: '{"path":"a"}' } }] } }] },
      finishChunk('tool_calls'),
      '[DONE]',
    ])
  })
  try {
    const adapter = makeAdapter(server.url)
    const chunks = await collect(adapter.stream({
      provider: 'opencode-free',
      model: 'x',
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'sys' }] },
        { role: 'user', content: [{ type: 'text', text: 'do it' }] },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'working' },
            { type: 'tool-call', id: 'call_9', name: 'read', arguments: '{"path":"a"}' },
          ],
        },
        { role: 'tool', toolCallId: 'call_9', content: [{ type: 'text', text: 'file body' }] },
        // Orphan call: no matching tool result -> must be dropped from the wire body.
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_orphan', name: 'read', arguments: '{}' }] },
      ],
      tools: [{ name: 'read', description: 'caller read', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    }))
    const body = server.requests[0].body
    await check('tool history serializes assistant calls and tool results', () => {
      const assistant = body.messages.find((message) => message.role === 'assistant')
      assert.equal(assistant.content, 'working')
      assert.equal(assistant.tool_calls[0].id, 'call_9')
      assert.equal(assistant.tool_calls[0].function.name, 'read')
      const tool = body.messages.find((message) => message.role === 'tool')
      assert.equal(tool.tool_call_id, 'call_9')
      assert.equal(tool.content, 'file body')
    })
    await check('orphan tool calls are dropped', () => {
      assert.equal(body.messages.some((message) => message.role === 'assistant' && message.tool_calls?.[0]?.id === 'call_orphan'), false)
    })
    await check('a caller read tool is aliased while the official shape is injected', () => {
      const names = body.tools.map((tool) => tool.function.name)
      assert.ok(names.includes('read_client'))
      assert.ok(names.includes('read'))
      assert.ok(names.includes('shell'))
    })
    await check('aliased tool-call names are restored on the response', () => {
      const end = chunks.find((chunk) => chunk.type === 'block-end')
      assert.equal(end.block.name, 'read')
    })
  } finally {
    await server.close()
  }
}

// ── runtime (LlmAdapter) contract ───────────────────────────────────────────

{
  const server = await startServer((request, res) => {
    if (request.url === '/models') {
      sendJson(res, 200, { data: [{ id: 'longcat-2.5-free' }] })
      return
    }
    sseFrames(res, [textChunk('hi'), finishChunk('stop'), '[DONE]'])
  })
  try {
    const adapter = makeAdapter(server.url)
    // Every method the DSH LlmRuntime / LlmAdapter base class calls must exist.
    await check('adapter implements every duck-typed LlmAdapter method', () => {
      for (const method of [
        'providerInfo', 'providerRetryPolicy', 'imageRequestPricing',
        'imageRequestTarget', 'listModels', 'resolveModel', 'prepareCall', 'stream',
      ]) {
        assert.equal(typeof adapter[method], 'function', `missing adapter.${method}()`)
      }
      assert.deepEqual(adapter.providerInfo('opencode-free'), { id: 'opencode-free', name: 'OpenCode Free' })
      assert.equal(adapter.providerRetryPolicy('opencode-free'), undefined)
      assert.equal(adapter.imageRequestPricing('opencode-free', 'x'), undefined)
      assert.deepEqual(
        adapter.imageRequestTarget('opencode-free', 'x', { width: 10, height: 20, bytes: 30 }),
        { width: 10, height: 20, maxBytes: 30 },
      )
    })
    const models = await adapter.listModels('opencode-free')
    await check('listModels output passes DSH catalog validation rules', () => {
      const seen = new Set()
      for (const model of models) {
        assert.equal(model.provider, 'opencode-free')
        assert.ok(typeof model.id === 'string' && model.id.length > 0)
        assert.ok(typeof model.name === 'string' && model.name.length > 0)
        assert.equal(seen.has(model.id), false, 'duplicate model id')
        seen.add(model.id)
      }
    })
    const resolved = await adapter.resolveModel('opencode-free', 'hy4-flash-free')
    await check('resolveModel output passes DSH exact-model validation rules', () => {
      assert.equal(resolved.provider, 'opencode-free')
      assert.equal(resolved.id, 'hy4-flash-free')
      assert.ok(typeof resolved.name === 'string' && resolved.name.length > 0)
      assert.ok(Number.isInteger(resolved.context.contextWindow) && resolved.context.contextWindow > 0)
      assert.ok(Number.isSafeInteger(resolved.defaultMaxTokens) && resolved.defaultMaxTokens > 0)
      assert.ok(Array.isArray(resolved.inputModalities))
    })
    const prepared = await adapter.prepareCall('opencode-free', 'hy4-flash-free')
    await check('prepareCall binds model metadata and a stream entry point', async () => {
      assert.equal(prepared.model.id, 'hy4-flash-free')
      assert.equal(typeof prepared.stream, 'function')
      const chunks = await collect(prepared.stream({
        provider: 'opencode-free',
        model: 'hy4-flash-free',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }))
      assert.deepEqual(assertStreamProtocol(chunks), { kind: 'stop' })
    })
  } finally {
    await server.close()
  }
}

// ── plugin-level registration (fake cordis ctx) ─────────────────────────────

function fakeCtx({ registerAdapter, credentials, attachments } = {}) {
  const ctx = {
    listeners: new Map(),
    cleanups: [],
    warnings: [],
    infos: [],
    logger: {
      info(...args) { ctx.infos.push(args.join(' ')) },
      warn(...args) { ctx.warnings.push(args.join(' ')) },
      error() {},
    },
    effect(fn) {
      const cleanup = fn()
      ctx.cleanups.push(cleanup)
      return () => cleanup?.()
    },
    on(event, listener) {
      if (!ctx.listeners.has(event)) ctx.listeners.set(event, [])
      ctx.listeners.get(event).push(listener)
      return () => {}
    },
    get(name) {
      if (name === 'credentials') return credentials
      if (name === 'attachments') return attachments
      return undefined
    },
  }
  if (registerAdapter !== undefined) ctx.llm = { registerAdapter }
  return ctx
}

{
  const registered = []
  let disposed = false
  const ctx = fakeCtx({
    registerAdapter(providers, adapter) {
      registered.push({ providers, adapter })
      return Object.assign(() => { disposed = true }, { replace() {} })
    },
  })
  const realFetch = globalThis.fetch
  try {
    plugin.apply(ctx, { providers: ['opencode-go'] })
    await check('apply registers the built-in provider route', () => {
      assert.equal(registered.length, 1)
      assert.deepEqual(registered[0].providers, ['opencode-free'])
      assert.deepEqual(registered[0].adapter.providerInfo('opencode-free'), {
        id: 'opencode-free', name: 'OpenCode Free',
      })
    })
    await check('apply keeps the legacy fetch patch and llm/stream listener', () => {
      assert.notEqual(globalThis.fetch, realFetch)
      assert.equal(ctx.listeners.get('llm/stream').length, 1)
    })
  } finally {
    for (const cleanup of ctx.cleanups) cleanup()
  }
  await check('plugin unload disposes the provider registration and restores fetch', () => {
    assert.equal(disposed, true)
    assert.equal(globalThis.fetch, realFetch)
  })
}

{
  const ctx = fakeCtx({
    registerAdapter() {
      const error = new Error('an adapter for provider "opencode-free" is already registered')
      error.code = 'DUPLICATE_ADAPTER'
      throw error
    },
  })
  const realFetch = globalThis.fetch
  try {
    let threw = false
    try {
      plugin.apply(ctx, {})
    } catch {
      threw = true
    }
    await check('DUPLICATE_ADAPTER is warned about and skipped without crashing', () => {
      assert.equal(threw, false)
      assert.ok(ctx.warnings.some((message) => message.includes('already registered')))
    })
  } finally {
    for (const cleanup of ctx.cleanups) cleanup()
    globalThis.fetch = realFetch
  }
}

{
  const registered = []
  const ctx = fakeCtx({
    registerAdapter(providers, adapter) {
      registered.push({ providers, adapter })
      return Object.assign(() => {}, { replace() {} })
    },
  })
  const realFetch = globalThis.fetch
  try {
    plugin.apply(ctx, { enabled: false })
    await check('enabled: false skips provider registration', () => {
      assert.equal(registered.length, 0)
    })
  } finally {
    for (const cleanup of ctx.cleanups) cleanup()
    globalThis.fetch = realFetch
  }
}

{
  // Credential resolution order: credentials service -> env var -> anonymous public.
  const server = await startServer((request, res) => {
    if (request.url === '/models') sendJson(res, 200, { data: [{ id: 'longcat-2.5-free' }] })
    else sendJson(res, 404, {})
  })
  const realFetch = globalThis.fetch
  const savedEnv = process.env.OPENCODE_GO_API_KEY
  try {
    let captured
    const credentialsCtx = fakeCtx({
      registerAdapter(providers, adapter) { captured = adapter; return Object.assign(() => {}, { replace() {} }) },
      credentials: { async resolve(ref) { return ref === 'OPENCODE_GO_API_KEY' ? { value: 'from-credentials' } : undefined } },
    })
    plugin.apply(credentialsCtx, { baseURL: server.url })
    await captured.listModels('opencode-free')
    await check('credentials service value is used when present', () => {
      assert.equal(server.requests.at(-1).headers.authorization, 'Bearer from-credentials')
    })
    for (const cleanup of credentialsCtx.cleanups) cleanup()
    globalThis.fetch = realFetch

    process.env.OPENCODE_GO_API_KEY = 'from-env'
    let envAdapter
    const envCtx = fakeCtx({
      registerAdapter(providers, adapter) { envAdapter = adapter; return Object.assign(() => {}, { replace() {} }) },
    })
    plugin.apply(envCtx, { baseURL: server.url })
    await envAdapter.listModels('opencode-free')
    await check('process environment is used when the credentials service has no value', () => {
      assert.equal(server.requests.at(-1).headers.authorization, 'Bearer from-env')
    })
    for (const cleanup of envCtx.cleanups) cleanup()
    globalThis.fetch = realFetch

    delete process.env.OPENCODE_GO_API_KEY
    let anonAdapter
    const anonCtx = fakeCtx({
      registerAdapter(providers, adapter) { anonAdapter = adapter; return Object.assign(() => {}, { replace() {} }) },
    })
    plugin.apply(anonCtx, { baseURL: server.url, anonymous: true })
    await anonAdapter.listModels('opencode-free')
    await check('anonymous mode falls back to the literal public key', () => {
      assert.equal(server.requests.at(-1).headers.authorization, 'Bearer public')
    })
    for (const cleanup of anonCtx.cleanups) cleanup()
    globalThis.fetch = realFetch
  } finally {
    if (savedEnv === undefined) delete process.env.OPENCODE_GO_API_KEY
    else process.env.OPENCODE_GO_API_KEY = savedEnv
    globalThis.fetch = realFetch
    await server.close()
  }
}

if (failures.length > 0) {
  console.error(`\n${failures.length} test(s) failed`)
  process.exit(1)
}
console.log('\nall adapter tests passed')
