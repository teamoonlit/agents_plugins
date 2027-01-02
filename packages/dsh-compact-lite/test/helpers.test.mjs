import test from 'node:test'
import assert from 'node:assert/strict'
import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import {
  DEFAULT_CONFIG,
  completeRoute,
  minutesToMilliseconds,
  normalizeConfig,
  selectCompactableRange,
  thresholdTokensFor,
} from '../src/helpers.js'
import { addSurfaceEvent, createAgent, measurementFor } from './fakes.mjs'

const pairing = { toolPairingBalancedBefore, toolPairingBalancedAfter }

test('normalizeConfig merges defaults and rejects invalid values', () => {
  assert.deepEqual(normalizeConfig({}), DEFAULT_CONFIG)
  assert.equal(DEFAULT_CONFIG.idleDelayMinutes, 90)
  assert.deepEqual(normalizeConfig({ preStepEnabled: { get: () => false }, idleEnabled: { get: () => false } }), {
    ...DEFAULT_CONFIG,
    preStepEnabled: false,
    idleEnabled: false,
  })
  assert.throws(() => normalizeConfig({ preStepEnabled: 'yes' }), /preStepEnabled/)
  assert.throws(() => normalizeConfig({ triggerMode: 'always' }), /triggerMode/)
  assert.equal(normalizeConfig({ triggerMode: 'turn' }).triggerMode, 'turn')
  assert.equal(normalizeConfig({ triggerMode: { get: () => 'turn' } }).triggerMode, 'turn')
  assert.throws(() => normalizeConfig({ thresholdRatio: 0 }), /thresholdRatio/)
  assert.throws(() => normalizeConfig({ thresholdRatio: 1 }), /thresholdRatio/)
  assert.throws(() => normalizeConfig({ retainRatio: 0.7 }), /retainRatio/)
  assert.throws(() => normalizeConfig({ retainRatio: 0 }), /retainRatio/)
  assert.throws(() => normalizeConfig({ idleThresholdRatio: 0 }), /idleThresholdRatio/)
  assert.throws(() => normalizeConfig({ idleThresholdRatio: 1 }), /idleThresholdRatio/)
  assert.throws(() => normalizeConfig({ idleEnabled: 1 }), /idleEnabled/)
  assert.throws(() => normalizeConfig({ idleDelayMinutes: -1 }), /idleDelayMinutes/)
  assert.throws(() => normalizeConfig({ idleMaxAgeMinutes: -1 }), /idleMaxAgeMinutes/)
  assert.equal(normalizeConfig({ idleDelayMinutes: 0.5 }).idleDelayMinutes, 0.5)
  assert.equal(normalizeConfig({ idleMaxAgeMinutes: 0.5 }).idleMaxAgeMinutes, 0.5)
  assert.throws(() => normalizeConfig({ pendingDelayMs: -1 }), /pendingDelayMs/)
  assert.throws(() => normalizeConfig({ compactTool: 'yes' }), /compactTool/)
  assert.equal(normalizeConfig({ thresholdRatio: 0.5 }).retainRatio, 0.16)
})

test('completeRoute and thresholdTokensFor keep only valid routes and floor the budget', () => {
  assert.deepEqual(completeRoute({ provider: 'p', model: 'm', extra: 1 }), { provider: 'p', model: 'm' })
  assert.equal(completeRoute({ provider: '', model: 'm' }), undefined)
  assert.equal(completeRoute({ provider: 'p', model: '' }), undefined)
  assert.equal(completeRoute(undefined), undefined)
  assert.equal(thresholdTokensFor(1000, 0.7), 700)
  assert.equal(minutesToMilliseconds(1), 60000)
  assert.equal(minutesToMilliseconds(0.5), 30000)
})

function toolPairSession() {
  const agent = createAgent()
  addSurfaceEvent(agent, 'system/message')
  addSurfaceEvent(agent, 'user/message')
  addSurfaceEvent(agent, 'assistant/message', { toolCalls: 1 })
  addSurfaceEvent(agent, 'tool/result')
  addSurfaceEvent(agent, 'assistant/message')
  addSurfaceEvent(agent, 'user/message')
  return agent
}

test('selectCompactableRange excludes an initial system node and keeps the recent tail', () => {
  const agent = toolPairSession()
  const measurement = measurementFor(agent, [50, 100, 50, 100, 50, 100], 700)
  const range = selectCompactableRange(agent.session, measurement, 100, pairing)
  assert.deepEqual(range, { start: 1, end: 4 })
})

test('selectCompactableRange moves the tail start back over an open tool pair', () => {
  const agent = toolPairSession()
  const measurement = measurementFor(agent, [50, 100, 50, 100, 50, 100], 700)
  const range = selectCompactableRange(agent.session, measurement, 160, pairing)
  assert.deepEqual(range, { start: 1, end: 1 })
})

test('selectCompactableRange returns null for mismatched or exhausted surfaces', () => {
  const agent = toolPairSession()
  const measurement = measurementFor(agent, [50, 100, 50, 100, 50, 100], 700)
  assert.equal(selectCompactableRange(agent.session, { ...measurement, nodes: measurement.nodes.slice(1) }, 100, pairing), null)
  assert.equal(selectCompactableRange(agent.session, measurement, 10000, pairing), null)
})

test('selectCompactableRange starts at surface node zero without a system head', () => {
  const agent = createAgent()
  addSurfaceEvent(agent, 'user/message')
  addSurfaceEvent(agent, 'assistant/message')
  addSurfaceEvent(agent, 'user/message')
  const measurement = measurementFor(agent, [100, 100, 100], 500)
  const range = selectCompactableRange(agent.session, measurement, 100, pairing)
  assert.deepEqual(range, { start: 0, end: 1 })
})
