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
  const idleDelayInput = findElements(page, node => node.type === 'input' && node.props.id === 'compact-lite-f2-idleDelayMinutes')[0]
  assert.equal(idleDelayInput.props.value, '90')
  for (const key of ['preStepEnabledLabel', 'triggerModeLabel', 'triggerModeStep', 'triggerModeTurn', 'thresholdRatioLabel', 'idleDelayMinutesLabel', 'idleMaxAgeMinutesLabel', 'compactToolLabel', 'pendingDelayMsLabel']) {
    assert.match(pageText, new RegExp(key))
  }
  assert.match(pageText, /"type":"select"/)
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

function findElements(node, predicate, found = []) {
  if (node === null || node === undefined) return found
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, found)
    return found
  }
  if (typeof node !== 'object') return found
  if (predicate(node)) found.push(node)
  if (node.children !== undefined) findElements(node.children, predicate, found)
  return found
}

test('triggerMode select seeds valid values and saves turn timing', async () => {
  let registration
  globalThis.window = {
    __ModuleLoader__: {
      load(value) { registration = value },
    },
  }
  await import('../client.js?trigger-mode-test')

  const states = []
  const refs = []
  let stateCursor = 0
  let refCursor = 0
  const React = {
    createElement(type, props, ...children) { return { type, props: props ?? {}, children } },
    useEffect() {},
    useRef(value) {
      const index = refCursor++
      if (!(index in refs)) refs[index] = { current: value }
      return refs[index]
    },
    useState(initial) {
      const index = stateCursor++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      return [states[index], next => { states[index] = typeof next === 'function' ? next(states[index]) : next }]
    },
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot() },
  }
  const plugin = registration.factory(() => React)

  let snapshot = { status: 'ready', writable: true, revision: 4, value: {} }
  const mutations = []
  const configForm = {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    mutate: async (ops, revision) => {
      mutations.push({ ops, revision })
      return true
    },
  }
  let options
  let Page
  plugin.apply({
    effect(callback) { callback() },
    locale: { register() { return () => {} } },
    configForms: {
      whileServed(_ids, callback) { return callback() },
      get() { return configForm },
    },
    slots: {
      inject(_name, callback) { return callback() },
      register(opts, component) { options = opts; Page = component; return () => {} },
    },
  })
  assert.ok(Page)

  const render = () => {
    stateCursor = 0
    refCursor = 0
    return Page({ t: key => key, view: 'page', ...options.inject() })
  }
  const selectOf = page => findElements(page, node => node.type === 'select')[0]
  const saveButtonOf = page => findElements(page, node => node.type === 'button' && node.props.className === 'cl-save')[0]
  const mount = value => {
    snapshot = { status: 'ready', writable: true, revision: 4, value }
    states.length = 0
    refs.length = 0
    return render()
  }

  let page = mount({})
  assert.equal(selectOf(page).props.value, 'step')
  assert.deepEqual(selectOf(page).children.flat().map(option => option.props.value), ['step', 'turn'])
  assert.equal(saveButtonOf(page).props.disabled, true)
  assert.equal(selectOf(mount({ triggerMode: 'turn' })).props.value, 'turn')
  assert.equal(selectOf(mount({ triggerMode: 'bogus' })).props.value, 'step')

  page = mount({})
  selectOf(page).props.onChange({ target: { value: 'turn' } })
  page = render()
  assert.equal(selectOf(page).props.value, 'turn')
  assert.equal(saveButtonOf(page).props.disabled, false)
  saveButtonOf(page).props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(mutations, [{ ops: [{ op: 'set', path: ['triggerMode'], value: 'turn' }], revision: 4 }])
})
