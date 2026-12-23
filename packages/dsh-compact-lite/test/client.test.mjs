import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('bundle manifest exports a web client half', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.exports['./client'], './client.js')
  assert.ok(pkg.files.includes('client.js'))
  assert.deepEqual(pkg.dsh.client, { platform: 'web', immediately: true, inject: [] })
})

test('client half registers the settings directly on the bundle page', async () => {
  let registration
  globalThis.window = {
    __ModuleLoader__: {
      load(value) { registration = value },
    },
  }
  await import('../client.js')
  assert.equal(registration.id, 'dsh-compact-lite')

  const React = {
    createElement(type, props, ...children) { return { type, props, children } },
    useEffect: () => {},
    useRef: value => ({ current: value }),
    useState: value => [typeof value === 'function' ? value() : value, () => {}],
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
  const plugin = registration.factory(name => {
    assert.equal(name, 'react')
    return React
  })
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'configForms'])

  const calls = { locale: [], served: [], slots: [], forms: [] }
  let snapshot = { status: 'ready', writable: true, revision: 1, value: {} }
  const form = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    mutate: async () => true,
  }
  const ctx = {
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') dispose()
    },
    locale: {
      register(namespace, dictionaries) {
        calls.locale.push({ namespace, dictionaries })
        return () => {}
      },
    },
    configForms: {
      whileServed(namespaces, register) {
        calls.served.push(namespaces)
        return register()
      },
      get(id) {
        calls.forms.push(id)
        return form
      },
    },
    slots: {
      inject(name, callback) {
        calls.slots.push(name)
        return callback()
      },
      register(options, component) {
        calls.slots.push({ options, component })
        return () => {}
      },
    },
  }
  plugin.apply(ctx)

  assert.equal(calls.locale.length, 1)
  assert.equal(calls.locale[0].namespace, 'compactLiteSettings')
  assert.ok(calls.locale[0].dictionaries.en.summary.length > 0)
  assert.deepEqual(calls.served, [['compact-lite']])
  assert.deepEqual(calls.forms, ['compact-lite'])
  assert.equal(calls.slots.includes('plugins.bundle.config'), true)
  assert.equal(calls.slots.includes('plugins.row.config'), false)
  const registered = calls.slots.find(item => typeof item === 'object')
  assert.equal(registered.options.name, 'plugins.bundle.config')
  assert.equal(registered.options.key, 'dsh-compact-lite')
  assert.equal(registered.options.locale, 'compactLiteSettings')
  assert.equal(typeof registered.component, 'function')
  const injected = registered.options.inject()
  assert.equal(injected.configForm.getSnapshot(), snapshot)

  const t = key => key
  const page = registered.component({ t, view: 'page', ...injected })
  const pageText = JSON.stringify(page)
  for (const key of ['preStepEnabledLabel', 'thresholdRatioLabel', 'idleDelayMinutesLabel', 'idleMaxAgeMinutesLabel', 'compactToolLabel', 'pendingDelayMsLabel']) {
    assert.match(pageText, new RegExp(key))
  }
  snapshot = { status: 'ready', writable: true, revision: 1, value: { thresholdRatio: 0.5, retainRatio: 0.7 } }
  const invalid = registered.component({ t, view: 'page', ...injected })
  assert.match(JSON.stringify(invalid), /invalidRetain/)
  snapshot = { status: 'ready', writable: true, revision: 1, value: { idleDelayMinutes: -1 } }
  const invalidMinutes = registered.component({ t, view: 'page', ...injected })
  assert.match(JSON.stringify(invalidMinutes), /invalidMinutes/)
  snapshot = { status: 'unavailable', writable: false, revision: undefined, value: undefined }
  const unavailable = registered.component({ t, view: 'page', ...injected })
  assert.match(JSON.stringify(unavailable), /unavailable/)
})
