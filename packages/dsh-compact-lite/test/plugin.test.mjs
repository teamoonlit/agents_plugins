import test from 'node:test'
import assert from 'node:assert/strict'
import { Config, inject } from '../index.js'
import { DEFAULT_CONFIG, normalizeConfig } from '../src/helpers.js'
import { delay, measurementFor, seedSimpleConversation, setupPlugin } from './fakes.mjs'

function runningSignal() {
  return new AbortController().signal
}

function ageEvents(agent, milliseconds) {
  const time = Date.now() - milliseconds
  for (const event of agent.session._events.values()) event.time = time
}

async function triggerPreStep(harness, position = {}) {
  return harness.ctx.runPreStep({
    agent: harness.agent,
    signal: runningSignal(),
    modelSelection: { provider: 'test-provider', model: 'test-model' },
    ...position,
  })
}

test('Config exposes documented defaults and required host services', () => {
  const parsed = Config({})
  assert.deepEqual(normalizeConfig(parsed), DEFAULT_CONFIG)
  for (const value of Object.values(parsed)) assert.equal(typeof value.get, 'function')
  const schema = Config.toJSON()
  const root = schema.refs[String(schema.uid)]
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    const field = schema.refs[String(root.dict[key])]
    assert.equal(field.meta.volatile, true, `${key} must be a volatile settings field`)
  }
  assert.deepEqual([...inject].sort(), ['agentPresets', 'llm', 'tokenMeter', 'tools'])
  assert.throws(() => Config({ thresholdRatio: 1 }))
  assert.throws(() => Config({ idleMaxAgeMinutes: -1 }))
  assert.throws(() => Config({ triggerMode: 'always' }))
})

test('F1 compacts before a step at thresholdRatio and returns next', async (t) => {
  const harness = setupPlugin({
    thresholdRatio: 0.5,
    retainRatio: 0.2,
    idleThresholdRatio: 0.9,
    idleDelayMinutes: 1,
    pendingDelayMs: 0,
    compactTool: false,
  })
  t.after(() => harness.ctx.dispose())
  harness.setMeasurement(seedSimpleConversation(harness.agent))

  assert.equal(await triggerPreStep(harness), 'next')
  assert.equal(harness.engine.regionCalls.length, 1)
  assert.equal(harness.engine.regionCalls[0].start, 1)
  assert.equal(harness.engine.regionCalls[0].end, 2)
  assert.equal(harness.engine.nowCalls.length, 0)
  assert.ok(harness.ctx.logs.some(entry => entry.level === 'info' && entry.message.includes('pre-step compaction replaced')))
})

test('F1 turn mode compacts only before a new turn first step', async (t) => {
  const harness = setupPlugin({
    triggerMode: 'turn',
    thresholdRatio: 0.5,
    retainRatio: 0.2,
    idleThresholdRatio: 0.9,
    idleDelayMinutes: 1,
    pendingDelayMs: 0,
    compactTool: false,
  })
  t.after(() => harness.ctx.dispose())
  harness.setMeasurement(seedSimpleConversation(harness.agent))

  assert.equal(await triggerPreStep(harness, { turn: 1, step: 2 }), 'next')
  assert.equal(harness.engine.regionCalls.length, 0)
  assert.equal(await triggerPreStep(harness, { turn: 2, step: 1 }), 'next')
  assert.equal(harness.engine.regionCalls.length, 1)
  assert.equal(harness.engine.nowCalls.length, 0)
})

test('F1 step mode still compacts before later steps in a turn', async (t) => {
  const harness = setupPlugin({
    thresholdRatio: 0.5,
    retainRatio: 0.2,
    idleThresholdRatio: 0.9,
    idleDelayMinutes: 1,
    pendingDelayMs: 0,
    compactTool: false,
  })
  t.after(() => harness.ctx.dispose())
  harness.setMeasurement(seedSimpleConversation(harness.agent))

  assert.equal(await triggerPreStep(harness, { turn: 1, step: 3 }), 'next')
  assert.equal(harness.engine.regionCalls.length, 1)
})

test('live F1 triggerMode changes apply without reloading the plugin', async (t) => {
  const harness = setupPlugin({
    triggerMode: 'step',
    thresholdRatio: 0.5,
    retainRatio: 0.2,
    idleThresholdRatio: 0.9,
    idleDelayMinutes: 1,
    pendingDelayMs: 0,
    compactTool: false,
  }, { volatile: true })
  t.after(() => harness.ctx.dispose())
  harness.setMeasurement(seedSimpleConversation(harness.agent))

  harness.setConfig({ triggerMode: 'turn' })
  await triggerPreStep(harness, { turn: 1, step: 2 })
  assert.equal(harness.engine.regionCalls.length, 0)
  harness.setConfig({ triggerMode: 'step' })
  await triggerPreStep(harness, { turn: 1, step: 2 })
  assert.equal(harness.engine.regionCalls.length, 1)
})

test('F1 ignores the idle threshold and does not compact below thresholdRatio', async (t) => {
  const harness = setupPlugin({
    thresholdRatio: 0.7,
    retainRatio: 0.16,
    idleThresholdRatio: 0.2,
    idleDelayMinutes: 1,
    pendingDelayMs: 0,
    compactTool: false,
  })
  t.after(() => harness.ctx.dispose())
  const agent = harness.agent
  harness.setMeasurement(measurementFor(agent, [], 600))
  await triggerPreStep(harness)
  assert.equal(harness.engine.regionCalls.length, 0)
})

test('F1 failure is logged and does not block the step', async (t) => {
  const harness = setupPlugin({
    thresholdRatio: 0.5,
    retainRatio: 0.2,
    idleThresholdRatio: 0.9,
    idleDelayMinutes: 1,
    pendingDelayMs: 0,
    compactTool: false,
  })
  t.after(() => harness.ctx.dispose())
  harness.setMeasurement(seedSimpleConversation(harness.agent))
  harness.engine.onCompactRegion = () => { throw new Error('summary failed') }

  assert.equal(await triggerPreStep(harness), 'next')
  assert.equal(harness.engine.regionCalls.length, 1)
  assert.ok(harness.ctx.logs.some(entry => entry.level === 'warn' && entry.message.includes('summary failed')))
})

test('F2 uses idleThresholdRatio and idleDelayMinutes independently of F1', async (t) => {
  const harness = setupPlugin({
    thresholdRatio: 0.9,
    retainRatio: 0.05,
    idleThresholdRatio: 0.5,
    idleDelayMinutes: 0.00025,
    pendingDelayMs: 0,
    compactTool: false,
  })
  t.after(() => harness.ctx.dispose())
  harness.setMeasurement(seedSimpleConversation(harness.agent))

  harness.agent.status = 'idle'
  harness.ctx.fire('agent/status', { agent: harness.agent, status: 'idle' })
  assert.equal(harness.engine.nowCalls.length, 0)
  await delay(60)
  assert.equal(harness.engine.nowCalls.length, 1)
})

test('F2 does not compact below idleThresholdRatio', async (t) => {
  const harness = setupPlugin({
    thresholdRatio: 0.5,
    retainRatio: 0.2,
    idleThresholdRatio: 0.9,
    idleDelayMinutes: 0.0002,
    pendingDelayMs: 0,
    compactTool: false,
  })
  t.after(() => harness.ctx.dispose())
  harness.setMeasurement(seedSimpleConversation(harness.agent))

  harness.agent.status = 'idle'
  harness.ctx.fire('agent/status', { agent: harness.agent, status: 'idle' })
  await delay(40)
  assert.equal(harness.engine.nowCalls.length, 0)
})

test('F2 timer is cancelled when the agent runs again', async (t) => {
  const harness = setupPlugin({
    thresholdRatio: 0.5,
    retainRatio: 0.2,
    idleThresholdRatio: 0.5,
    idleDelayMinutes: 0.0005,
    pendingDelayMs: 0,
    compactTool: false,
  })
  t.after(() => harness.ctx.dispose())
  harness.setMeasurement(seedSimpleConversation(harness.agent))

  harness.agent.status = 'idle'
  harness.ctx.fire('agent/status', { agent: harness.agent, status: 'idle' })
  await delay(5)
  harness.agent.status = 'running'
  harness.ctx.fire('agent/status', { agent: harness.agent, status: 'running' })
  await delay(60)
  assert.equal(harness.engine.nowCalls.length, 0)
})

test('F2 skips a session that has been idle longer than idleMaxAgeMinutes', async (t) => {
  const harness = setupPlugin({
    thresholdRatio: 0.9,
    retainRatio: 0.05,
    idleThresholdRatio: 0.5,
    idleDelayMinutes: 0.0002,
    idleMaxAgeMinutes: 1,
    pendingDelayMs: 0,
    compactTool: false,
  })
  t.after(() => harness.ctx.dispose())
  harness.setMeasurement(seedSimpleConversation(harness.agent))
  ageEvents(harness.agent, 120000)

  harness.agent.status = 'idle'
  harness.ctx.fire('agent/status', { agent: harness.agent, status: 'idle' })
  await delay(40)
  assert.equal(harness.engine.nowCalls.length, 0)
  assert.ok(harness.ctx.logs.some(entry => entry.level === 'debug' && entry.message.includes('idle threshold skipped')))
})

test('F2 still compacts a session within idleMaxAgeMinutes', async (t) => {
  const harness = setupPlugin({
    thresholdRatio: 0.9,
    retainRatio: 0.05,
    idleThresholdRatio: 0.5,
    idleDelayMinutes: 0.0002,
    idleMaxAgeMinutes: 1,
    pendingDelayMs: 0,
    compactTool: false,
  })
  t.after(() => harness.ctx.dispose())
  harness.setMeasurement(seedSimpleConversation(harness.agent))
  ageEvents(harness.agent, 500)

  harness.agent.status = 'idle'
  harness.ctx.fire('agent/status', { agent: harness.agent, status: 'idle' })
  await delay(40)
  assert.equal(harness.engine.nowCalls.length, 1)
})

test('F1 and F2 have independent switches', async (t) => {
  const f1Off = setupPlugin({
    preStepEnabled: false,
    thresholdRatio: 0.5,
    retainRatio: 0.2,
    idleThresholdRatio: 0.9,
    idleDelayMinutes: 1,
    compactTool: false,
  })
  t.after(() => f1Off.ctx.dispose())
  f1Off.setMeasurement(seedSimpleConversation(f1Off.agent))
  await triggerPreStep(f1Off)
  assert.equal(f1Off.engine.regionCalls.length, 0)

  const f2Off = setupPlugin({
    thresholdRatio: 0.9,
    retainRatio: 0.05,
    idleEnabled: false,
    idleThresholdRatio: 0.5,
    idleDelayMinutes: 0.0002,
    compactTool: false,
  })
  t.after(() => f2Off.ctx.dispose())
  f2Off.setMeasurement(seedSimpleConversation(f2Off.agent))
  f2Off.agent.status = 'idle'
  f2Off.ctx.fire('agent/status', { agent: f2Off.agent, status: 'idle' })
  await delay(40)
  assert.equal(f2Off.engine.nowCalls.length, 0)
})

test('live F1 switch changes apply without reloading the plugin', async (t) => {
  const harness = setupPlugin({
    preStepEnabled: true,
    thresholdRatio: 0.5,
    retainRatio: 0.2,
    idleThresholdRatio: 0.9,
    idleDelayMinutes: 1,
    compactTool: false,
  }, { volatile: true })
  t.after(() => harness.ctx.dispose())
  harness.setMeasurement(seedSimpleConversation(harness.agent))

  harness.setConfig({ preStepEnabled: false })
  await triggerPreStep(harness)
  assert.equal(harness.engine.regionCalls.length, 0)

  harness.setConfig({ preStepEnabled: true })
  await triggerPreStep(harness)
  assert.equal(harness.engine.regionCalls.length, 1)
})

test('compact_context schedules once and starts when the calling turn ends', async (t) => {
  const harness = setupPlugin({
    thresholdRatio: 0.9,
    retainRatio: 0.16,
    idleThresholdRatio: 0.99,
    idleDelayMinutes: 1,
    pendingDelayMs: 0,
    compactTool: true,
  })
  t.after(() => harness.ctx.dispose())
  harness.setMeasurement(seedSimpleConversation(harness.agent))

  const tool = harness.ctx.registeredTools.get('compact_context')
  assert.ok(tool)
  const exec = { agent: harness.agent, signal: runningSignal() }
  const first = await tool.execute({}, exec)
  assert.match(first, /Compaction scheduled/i)
  await tool.execute({}, exec)
  assert.equal(harness.engine.nowCalls.length, 0)

  harness.agent.status = 'idle'
  harness.ctx.fire('agent/status', { agent: harness.agent, status: 'idle' })
  assert.equal(harness.engine.nowCalls.length, 1)
  await delay(5)

  harness.ctx.fire('agent/status', { agent: harness.agent, status: 'idle' })
  await delay(15)
  assert.equal(harness.engine.nowCalls.length, 1)
})

test('compact_context uses pendingDelayMs instead of idleDelayMinutes', async (t) => {
  const harness = setupPlugin({
    thresholdRatio: 0.9,
    retainRatio: 0.16,
    idleThresholdRatio: 0.99,
    idleDelayMinutes: 1,
    pendingDelayMs: 15,
    compactTool: true,
  })
  t.after(() => harness.ctx.dispose())
  harness.setMeasurement(seedSimpleConversation(harness.agent))
  const tool = harness.ctx.registeredTools.get('compact_context')
  await tool.execute({}, { agent: harness.agent, signal: runningSignal() })

  harness.agent.status = 'idle'
  harness.ctx.fire('agent/status', { agent: harness.agent, status: 'idle' })
  assert.equal(harness.engine.nowCalls.length, 0)
  await delay(40)
  assert.equal(harness.engine.nowCalls.length, 1)
})

test('a successful compaction after the request clears pending', async (t) => {
  const harness = setupPlugin({
    thresholdRatio: 0.9,
    retainRatio: 0.16,
    idleThresholdRatio: 0.99,
    idleDelayMinutes: 1,
    pendingDelayMs: 0,
    compactTool: true,
  })
  t.after(() => harness.ctx.dispose())
  harness.setMeasurement(seedSimpleConversation(harness.agent))
  const tool = harness.ctx.registeredTools.get('compact_context')
  await tool.execute({}, { agent: harness.agent, signal: runningSignal() })
  harness.ctx.fire('session/event', harness.agent.session, { type: 'compaction/end', data: {} })

  harness.agent.status = 'idle'
  harness.ctx.fire('agent/status', { agent: harness.agent, status: 'idle' })
  await delay(10)
  assert.equal(harness.engine.nowCalls.length, 0)
})

test('a failed pending compaction is attempted once and does not loop', async (t) => {
  const harness = setupPlugin({
    thresholdRatio: 0.9,
    retainRatio: 0.16,
    idleThresholdRatio: 0.99,
    idleDelayMinutes: 1,
    pendingDelayMs: 0,
    compactTool: true,
  })
  t.after(() => harness.ctx.dispose())
  harness.setMeasurement(seedSimpleConversation(harness.agent))
  harness.engine.onCompactNow = () => Promise.reject(new Error('summary failed'))
  const tool = harness.ctx.registeredTools.get('compact_context')
  await tool.execute({}, { agent: harness.agent, signal: runningSignal() })

  harness.agent.status = 'idle'
  harness.ctx.fire('agent/status', { agent: harness.agent, status: 'idle' })
  await delay(10)
  assert.equal(harness.engine.nowCalls.length, 1)
  assert.ok(harness.ctx.logs.some(entry => entry.level === 'warn' && entry.message.includes('summary failed')))

  harness.ctx.fire('agent/status', { agent: harness.agent, status: 'idle' })
  await delay(20)
  assert.equal(harness.engine.nowCalls.length, 1)
})

test('a failed compaction/end does not clear pending', async (t) => {
  const harness = setupPlugin({
    thresholdRatio: 0.9,
    retainRatio: 0.16,
    idleThresholdRatio: 0.99,
    idleDelayMinutes: 1,
    pendingDelayMs: 0,
    compactTool: true,
  })
  t.after(() => harness.ctx.dispose())
  harness.setMeasurement(seedSimpleConversation(harness.agent))
  const tool = harness.ctx.registeredTools.get('compact_context')
  await tool.execute({}, { agent: harness.agent, signal: runningSignal() })
  harness.ctx.fire('session/event', harness.agent.session, { type: 'compaction/end', data: { error: 'summary failed' } })

  harness.agent.status = 'idle'
  harness.ctx.fire('agent/status', { agent: harness.agent, status: 'idle' })
  await delay(10)
  assert.equal(harness.engine.nowCalls.length, 1)
})

test('compactTool false does not register compact_context', async (t) => {
  const harness = setupPlugin({
    thresholdRatio: 0.7,
    idleThresholdRatio: 0.7,
    compactTool: false,
  })
  t.after(() => harness.ctx.dispose())
  assert.equal(harness.ctx.registeredTools.has('compact_context'), false)
})

test('unrelated live settings keep the compact_context tool registered', async (t) => {
  const harness = setupPlugin({
    thresholdRatio: 0.9,
    retainRatio: 0.16,
    idleThresholdRatio: 0.99,
    idleDelayMinutes: 1,
    pendingDelayMs: 0,
    compactTool: true,
  }, { volatile: true })
  t.after(() => harness.ctx.dispose())
  const tool = harness.ctx.registeredTools.get('compact_context')
  assert.ok(tool)

  harness.setConfig({ thresholdRatio: 0.5, idleThresholdRatio: 0.6 })
  assert.equal(harness.ctx.registeredTools.get('compact_context'), tool)
})

test('live compactTool switch removes the tool, cancels pending, and restores the tool', async (t) => {
  const harness = setupPlugin({
    thresholdRatio: 0.9,
    retainRatio: 0.16,
    idleThresholdRatio: 0.99,
    idleDelayMinutes: 1,
    pendingDelayMs: 0,
    compactTool: true,
  }, { volatile: true })
  t.after(() => harness.ctx.dispose())
  harness.setMeasurement(seedSimpleConversation(harness.agent))
  const tool = harness.ctx.registeredTools.get('compact_context')
  assert.ok(tool)
  await tool.execute({}, { agent: harness.agent, signal: runningSignal() })

  harness.setConfig({ compactTool: false })
  assert.equal(harness.ctx.registeredTools.has('compact_context'), false)
  harness.agent.status = 'idle'
  harness.ctx.fire('agent/status', { agent: harness.agent, status: 'idle' })
  await delay(15)
  assert.equal(harness.engine.nowCalls.length, 0)

  harness.setConfig({ compactTool: true })
  assert.ok(harness.ctx.registeredTools.has('compact_context'))
  harness.ctx.fire('agent/status', { agent: harness.agent, status: 'idle' })
  await delay(15)
  assert.equal(harness.engine.nowCalls.length, 0)
})

test('dispose clears pending timers', async (t) => {
  const harness = setupPlugin({
    thresholdRatio: 0.9,
    retainRatio: 0.16,
    idleThresholdRatio: 0.99,
    idleDelayMinutes: 0.0003,
    pendingDelayMs: 20,
    compactTool: true,
  })
  harness.setMeasurement(seedSimpleConversation(harness.agent))
  const tool = harness.ctx.registeredTools.get('compact_context')
  await tool.execute({}, { agent: harness.agent, signal: runningSignal() })
  harness.agent.status = 'idle'
  harness.ctx.fire('agent/status', { agent: harness.agent, status: 'idle' })
  await harness.ctx.dispose()
  await delay(40)
  assert.equal(harness.engine.nowCalls.length, 0)
})
