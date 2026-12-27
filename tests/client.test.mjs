// Static registration checks for the browser half. The factory is evaluated in
// a VM with a stub React and Cordis context; no DOM is emulated.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

let definition
const sandbox = {
  window: {
    __ModuleLoader__: {
      load(value) { definition = value },
    },
  },
  fetch() { throw new Error('fetch must not run during registration') },
}
vm.runInNewContext(source, sandbox, { filename: 'client.js' })
assert.equal(definition.id, 'dsh-opencode-session')
assert.equal(typeof definition.factory, 'function')

const required = []
const fakeReact = {
  createElement() { return null },
  useCallback(fn) { return fn },
  useEffect() {},
  useId() { return 'test-id' },
  useMemo(fn) { return fn() },
  useRef(value) { return { current: value } },
  useState(value) { return [typeof value === 'function' ? value() : value, () => {}] },
}
const plugin = definition.factory((id) => {
  required.push(id)
  if (id === 'react') return fakeReact
  throw new Error(`unexpected module request: ${id}`)
})
assert.deepEqual(required, ['react'])
assert.deepEqual([...plugin.inject].sort(), ['locale', 'slots'])

const dictionaries = {}
const registrations = []
const cleanups = []
const ctx = {
  effect(fn) {
    const dispose = fn()
    cleanups.push(dispose)
    return dispose
  },
  locale: {
    register(ns, dicts) {
      assert.equal(dictionaries[ns], undefined)
      dictionaries[ns] = dicts
      return () => {}
    },
  },
  slots: {
    inject(name, callback) {
      assert.equal(name, 'plugins.bundle.config')
      callback()
    },
    register(options, component) {
      registrations.push({ options, component })
      return () => {}
    },
  },
}
plugin.apply(ctx)

const dicts = dictionaries.opencodePool
assert.ok(dicts && dicts.zh && dicts.en)
const zhKeys = Object.keys(dicts.zh).sort()
const enKeys = Object.keys(dicts.en).sort()
assert.deepEqual(zhKeys, enKeys, 'zh and en dictionaries must expose the same keys')
assert.ok(zhKeys.length > 100)
for (const key of zhKeys) {
  assert.equal(typeof dicts.zh[key], 'string', `zh.${key}`)
  assert.equal(typeof dicts.en[key], 'string', `en.${key}`)
  assert.ok(dicts.zh[key].length > 0, `zh.${key} is empty`)
  assert.ok(dicts.en[key].length > 0, `en.${key} is empty`)
  const zhPlaceholders = [...dicts.zh[key].matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()
  const enPlaceholders = [...dicts.en[key].matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()
  assert.deepEqual(zhPlaceholders, enPlaceholders, `placeholders differ for ${key}`)
}

const literalKeys = new Set([...source.matchAll(/\bt\('([A-Za-z0-9_]+)'/g)].map((match) => match[1]))
for (const key of literalKeys) {
  assert.ok(Object.prototype.hasOwnProperty.call(dicts.zh, key), `missing zh translation for ${key}`)
  assert.ok(Object.prototype.hasOwnProperty.call(dicts.en, key), `missing en translation for ${key}`)
}

assert.equal(registrations.length, 1)
assert.equal(registrations[0].options.name, 'plugins.bundle.config')
assert.equal(registrations[0].options.key, 'dsh-opencode-session')
assert.equal(registrations[0].options.locale, 'opencodePool')
assert.equal(typeof registrations[0].component, 'function')
assert.ok(cleanups.length >= 1)

// The page must stay a lazy-CJS factory using only the host module table's
// React entry, with no build-tool import of a Harness Client package.
assert.equal(required.includes('@deepseek-ai/dsh-client-ui-primitives/client'), false)
assert.match(source, /window\.__ModuleLoader__\.load\(/)
assert.equal(source.includes('</style>'), false)

assert.equal(manifest.exports['./client'], './client.js')
assert.ok(manifest.files.includes('client.js'))
assert.equal(manifest.dsh.client.platform, 'web')
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale'))
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-plugin-manager'))
assert.match(manifest.version, /^0\.8\.\d+$/)

console.log(`ok - client registers locale dictionaries (${zhKeys.length} matching keys) and the bundle configuration slot`)
console.log('all client registration tests passed')
