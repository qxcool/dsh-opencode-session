// Automatic OpenCode Go model-list sync tests (no real network).

import assert from 'node:assert/strict'
import {
  buildSyncedModels,
  resolveModelSyncConfig,
  syncOpenCodeModels,
  DEFAULT_MODEL_SYNC_INTERVAL_MS,
} from '../lib/models.js'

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

const upstream = {
  object: 'list',
  data: [
    {
      id: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash 1214',
      type: 'chat',
      modalities: { input: ['text', 'image/png'], output: ['text'] },
      limit: { context: 1_000_000, output: 384_000 },
      capabilities: { tools: { supported: true } },
    },
    {
      id: 'glm-5.4',
      name: 'GLM-5.4',
      type: 'chat',
      modalities: { input: ['text', 'image'], output: ['text'] },
      limit: { context: 1_000_000, output: 131_072 },
      capabilities: { tools: { supported: true } },
    },
    {
      id: 'iceman-contributor-free',
      name: 'Iceman Contributor Free',
      type: 'chat',
      modalities: { input: ['text'], output: ['text'] },
      limit: { context: 1_048_576, output: 131_072 },
      capabilities: { tools: { supported: true } },
    },
    {
      id: 'muse-ember-1.1',
      name: 'Muse Ember 1.1',
      type: 'chat',
      modalities: { input: ['text', 'image'], output: ['text'] },
      limit: { context: 1_048_576, output: 270_000 },
      capabilities: { tools: { supported: true } },
    },
    { id: 'jev-1.14', name: 'Jev Decision', type: 'decision', modalities: { output: ['decision'] } },
    { id: 'text-embedding-3-small', name: 'Embedding', type: 'embedding', modalities: { output: ['embedding'] } },
    { id: 'old-embed', type: 'embedding', modalities: { output: ['embedding'] } },
  ],
}

function fakeConfigEditor(initialConfig) {
  let current = initialConfig
  let edits = 0
  const entry = { options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: current } }
  return {
    entry,
    get edits() { return edits },
    get config() { return current },
    entries() { return [entry] },
    configuration() { return [{ entry, inherited: {}, override: current, inserted: false }] },
    async edit(target, change) {
      assert.equal(target, entry)
      const next = change(structuredClone(current), structuredClone(current))
      current = next
      entry.options.config = next
      edits += 1
    },
  }
}

try {
  await check('modelSync config resolves defaults and disabled values', () => {
    assert.equal(resolveModelSyncConfig(undefined), undefined)
    assert.equal(resolveModelSyncConfig(false), undefined)
    assert.equal(resolveModelSyncConfig({ enabled: false }), undefined)
    assert.deepEqual(resolveModelSyncConfig(true), {
      intervalMs: DEFAULT_MODEL_SYNC_INTERVAL_MS,
      entryId: 'llm-pi-ai',
      provider: 'opencode-go',
      url: undefined,
      apiKeyEnv: undefined,
      includeFree: true,
    })
    const custom = resolveModelSyncConfig({
      intervalMs: 60_000,
      provider: 'my-go',
      includeFree: false,
      url: 'https://models.test/list',
    })
    assert.equal(custom.intervalMs, 60_000)
    assert.equal(custom.provider, 'my-go')
    assert.equal(custom.includeFree, false)
    assert.equal(custom.url, 'https://models.test/list')
  })

  await check('buildSyncedModels keeps existing order/names, appends new chat models, drops retired', () => {
    const existing = [
      {
        id: 'deepseek-v4.1-flash',
        name: 'DeepSeek V4.1 Flash',
        contextWindow: 1,
        maxTokens: 2,
        input: ['text'],
        customField: 'keep-me',
      },
      { id: 'retired-model', name: 'Retired', contextWindow: 1000 },
    ]
    const next = buildSyncedModels(upstream, existing)
    assert.deepEqual(next.map((entry) => entry.id), [
      'deepseek-v4.1-flash',
      'glm-5.4',
      'iceman-contributor-free',
    ])
    assert.equal(next[0].name, 'DeepSeek V4.1 Flash')
    assert.equal(next[0].contextWindow, 1_000_000)
    assert.equal(next[0].maxTokens, 384_000)
    assert.deepEqual(next[0].input, ['text', 'image'])
    assert.equal(next[0].customField, 'keep-me')
    assert.deepEqual(next[1], {
      id: 'glm-5.4',
      name: 'GLM-5.4',
      contextWindow: 1_000_000,
      maxTokens: 131_072,
      input: ['text', 'image'],
    })
    const withoutFree = buildSyncedModels(upstream, existing, { includeFree: false })
    assert.deepEqual(withoutFree.map((entry) => entry.id), ['deepseek-v4.1-flash', 'glm-5.4'])
    assert.equal(buildSyncedModels({ data: [] }, existing), undefined)
    assert.equal(buildSyncedModels({ data: [{ id: 'x', type: 'embedding' }] }, existing), undefined)
  })

  await check('syncOpenCodeModels updates only the target provider models and preserves other config', async () => {
    const initial = {
      providers: {
        'opencode-go': {
          displayName: 'OpenCode GO',
          apiKeyEnv: 'OPENCODE_GO_API_KEY',
          models: [
            {
              id: 'deepseek-v4.1-flash',
              name: 'DeepSeek V4.1 Flash',
              contextWindow: 1_000_000,
              maxTokens: 384_000,
              input: ['text', 'image'],
            },
            { id: 'retired-model', name: 'Retired' },
          ],
        },
        cpamc: { displayName: 'CPAMC', models: [{ id: 'gpt-6-luna' }] },
      },
      otherTopLevel: { keep: true },
    }
    const editor = fakeConfigEditor(initial)
    const seen = []
    const fetchImpl = async (url, init) => {
      seen.push({ url, authorization: init.headers.authorization })
      return new Response(JSON.stringify(upstream), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const logger = { info() {}, warn() {} }
    const result = await syncOpenCodeModels({
      modelSync: true,
      configEditor: editor,
      fetchImpl,
      getSecret: async (ref) => (ref === 'OPENCODE_GO_API_KEY' ? 'key-main' : undefined),
      logger,
    })
    assert.equal(result.status, 'updated')
    assert.equal(result.count, 3)
    assert.deepEqual(result.added.sort(), ['glm-5.4', 'iceman-contributor-free'])
    assert.deepEqual(result.removed, ['retired-model'])
    assert.equal(editor.edits, 1)
    assert.deepEqual(seen, [{ url: 'https://opencode.ai/inference/go/v1/models', authorization: 'Bearer key-main' }])
    assert.deepEqual(editor.config.otherTopLevel, { keep: true })
    assert.deepEqual(editor.config.providers.cpamc, initial.providers.cpamc)
    assert.equal(editor.config.providers['opencode-go'].displayName, 'OpenCode GO')
    assert.deepEqual(editor.config.providers['opencode-go'].models.map((entry) => entry.id), [
      'deepseek-v4.1-flash',
      'glm-5.4',
      'iceman-contributor-free',
    ])

    const again = await syncOpenCodeModels({
      modelSync: true,
      configEditor: editor,
      fetchImpl,
      getSecret: async () => 'key-main',
      logger,
    })
    assert.equal(again.status, 'unchanged')
    assert.equal(editor.edits, 1)

    // A later upstream change is picked up: append one, retire one.
    const changed = {
      data: [
        upstream.data[0],
        {
          id: 'kimi-k3.1-pro',
          name: 'Kimi K3.1 Pro',
          type: 'chat',
          modalities: { input: ['text', 'image'], output: ['text'] },
          limit: { context: 1_048_576, output: 1_048_576 },
          capabilities: { tools: { supported: true } },
        },
        {
          id: 'future-model',
          name: 'Future Model',
          type: 'chat',
          modalities: { input: ['text'], output: ['text'] },
          limit: { context: 200_000, output: 32_000 },
          capabilities: { tools: { supported: true } },
        },
      ],
    }
    const changedFetch = async () => new Response(JSON.stringify(changed), { status: 200 })
    const third = await syncOpenCodeModels({
      modelSync: true,
      configEditor: editor,
      fetchImpl: changedFetch,
      getSecret: async () => 'key-main',
      logger,
    })
    assert.equal(third.status, 'updated')
    assert.deepEqual(third.added, ['kimi-k3.1-pro'])
    assert.deepEqual(third.removed.sort(), ['glm-5.4', 'iceman-contributor-free'])
    assert.equal(editor.edits, 2)
    assert.deepEqual(editor.config.providers['opencode-go'].models.map((entry) => entry.id), [
      'deepseek-v4.1-flash',
      'kimi-k3.1-pro',
    ])
  })

  await check('syncOpenCodeModels skips safely when disabled, keyless, or the profile entry is missing', async () => {
    const editor = fakeConfigEditor({ providers: { 'opencode-go': { models: [] } } })
    let called = false
    const fetchImpl = async () => { called = true; return new Response('{}', { status: 200 }) }
    const disabled = await syncOpenCodeModels({ modelSync: false, configEditor: editor, fetchImpl, getSecret: async () => 'k' })
    assert.equal(disabled.status, 'skipped')
    assert.equal(disabled.reason, 'disabled')

    const missingKey = await syncOpenCodeModels({ modelSync: true, configEditor: editor, fetchImpl, getSecret: async () => undefined })
    assert.equal(missingKey.status, 'skipped')
    assert.equal(missingKey.reason, 'missing-credential')
    assert.equal(called, false)
    assert.equal(editor.edits, 0)

    const emptyEditor = { entries: () => [], edit: async () => { throw new Error('must not edit') } }
    const noEntry = await syncOpenCodeModels({ modelSync: true, configEditor: emptyEditor, fetchImpl, getSecret: async () => 'k' })
    assert.equal(noEntry.status, 'skipped')
    assert.equal(noEntry.reason, 'no-entry')
    assert.equal(called, false)

    const failFetch = async () => new Response('nope', { status: 503 })
    const failed = await syncOpenCodeModels({ modelSync: true, configEditor: editor, fetchImpl: failFetch, getSecret: async () => 'k' })
    assert.equal(failed.status, 'skipped')
    assert.equal(failed.reason, 'fetch-failed')
    assert.equal(editor.edits, 0)
  })
} finally {
  if (failures.length > 0) {
    console.error(`\n${failures.length} model sync test(s) failed`)
    process.exitCode = 1
  } else {
    console.log('\nall model sync tests passed')
  }
}
