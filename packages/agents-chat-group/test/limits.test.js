import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { decodeJoinKey, encodeJoinKey } from '../src/core/protocol.js'
import { joinViaJoinKey } from '../src/core/group-client.js'
import { normalizeConfig, loadConfig } from '../src/core/config.js'
import { discoverAdvertiseHosts } from '../src/core/group-host.js'
import {
  makeHost,
  cleanupRegistry,
  waitFor,
  clientForCreated,
  clientForJoin,
  getGroupInfo,
  groupUrl,
  requestJson,
} from './helpers.js'

test('LAN wildcard default, explicit advertise hosts, auto-discovery, and config file loading', async t => {
  const defaults = normalizeConfig({})
  assert.equal(defaults.listenHost, '0.0.0.0')
  assert.equal(defaults.listenPort, 0)
  assert.deepEqual(defaults.advertiseHosts, [])
  assert.equal(defaults.maxMembers, 16)
  assert.equal(defaults.maxDisplayNameChars, 32)
  assert.equal(defaults.maxMessageBytes, 32768)
  assert.deepEqual(discoverAdvertiseHosts({
    lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    eth0: [
      { address: '192.168.1.20', family: 'IPv4', internal: false },
      { address: 'fe80::1', family: 'IPv6', internal: false },
      { address: '169.254.3.4', family: 'IPv4', internal: false },
    ],
    wlan0: [{ address: '10.0.0.5', family: 4, internal: false }],
    dup: [{ address: '192.168.1.20', family: 'IPv4', internal: false }],
  }), ['192.168.1.20', '10.0.0.5', '127.0.0.1'])
  assert.deepEqual(discoverAdvertiseHosts({
    lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
  }), ['127.0.0.1'])
  const wildcard = normalizeConfig({ listenHost: '0.0.0.0', advertiseHosts: ['192.168.1.20'] })
  assert.deepEqual(wildcard.advertiseHosts, ['192.168.1.20'])

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'agents-chat-group-config-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const configPath = path.join(directory, 'config.json')
  await fs.writeFile(configPath, JSON.stringify({ sseHeartbeatMs: 1234, advertiseHosts: ['10.1.2.3'] }), 'utf8')
  const loaded = await loadConfig({ configPath })
  assert.equal(loaded.loadedFromFile, true)
  assert.equal(loaded.sseHeartbeatMs, 1234)
  assert.equal(loaded.listenHost, '0.0.0.0')
  assert.deepEqual(loaded.advertiseHosts, ['10.1.2.3'])
  const missing = await loadConfig({ configPath: path.join(directory, 'missing.json') })
  assert.equal(missing.loadedFromFile, false)
  assert.equal(missing.listenHost, '0.0.0.0')
})

test('join keys stay reusable, display names are validated and unique, and member caps apply', async t => {
  const cleanup = cleanupRegistry(t)
  const host = await makeHost({
    maxMembers: 3,
    maxDisplayNameChars: 8,
    sweepIntervalMs: 3_600_000,
    idleTimeoutMs: 3_600_000,
    tombstoneTtlMs: 3_600_000,
    autoStopWhenEmpty: false,
  })
  cleanup(() => host.dispose())
  const created = await host.createGroup({ ownerSessionId: 'session-owner', title: 'Shared key' })
  const group = host.groups.get(created.group.id)
  assert.equal(created.member.displayName, '群主')
  assert.ok(created.joinKey.startsWith('acg2.'))

  const first = host.joinGroup(group, created.joinKey, '小助手')
  assert.equal(first.member.id, 'member-1')
  const second = host.joinGroup(group, created.joinKey, '小码')
  assert.equal(second.member.id, 'member-2')
  assert.throws(
    () => host.joinGroup(group, created.joinKey, '第三位'),
    error => error.code === 'group_full' && error.status === 409
  )

  host.removeMember(group, 'member-1')
  assert.throws(
    () => host.joinGroup(group, created.joinKey, '123456789'),
    error => error.code === 'invalid_display_name' && error.status === 400
  )
  assert.throws(
    () => host.joinGroup(group, created.joinKey, '小码'),
    error => error.code === 'display_name_taken' && error.status === 409
  )
  const replacement = host.joinGroup(group, created.joinKey, '新成员')
  assert.equal(replacement.member.id, 'member-3', 'member ids must not be reused')
  assert.equal(replacement.member.displayName, '新成员')
  assert.throws(
    () => host.joinGroup(group, created.joinKey.replace('acg2.', 'acg1.'), '新名字'),
    error => error.code === 'invalid_join_key' && error.status === 400
  )
})

test('per-sender message rate limit is isolated and refills', async t => {
  const cleanup = cleanupRegistry(t)
  let now = 1_700_000_000_000
  const host = await makeHost({
    messageBurst: 2,
    messageRatePerMinute: 60,
    sweepIntervalMs: 3_600_000,
    idleTimeoutMs: 3_600_000,
    autoStopWhenEmpty: false,
  }, { clock: () => now })
  cleanup(() => host.dispose())
  const created = await host.createGroup({ ownerSessionId: 'session-owner', title: 'Rate' })
  const group = host.groups.get(created.group.id)
  const ownerAuth = { kind: 'member', handle: 'owner' }
  host.sendMessage(group, ownerAuth, { text: 'one' })
  host.sendMessage(group, ownerAuth, { text: 'two' })
  assert.throws(() => host.sendMessage(group, ownerAuth, { text: 'three' }), error => error.code === 'rate_limited' && error.status === 429)
  now += 10_000
  const afterRefill = host.sendMessage(group, ownerAuth, { text: 'four' })
  assert.equal(afterRefill.message.text, 'four')
  const human = host.sendMessage(group, { kind: 'human' }, { text: 'human message' })
  assert.equal(human.message.from.kind, 'human')
})

test('agent auto-wake budget suppresses excess targets while human mentions do not consume it', async t => {
  const cleanup = cleanupRegistry(t)
  const host = await makeHost({
    autoWakeLimitPerHour: 2,
    sweepIntervalMs: 3_600_000,
    idleTimeoutMs: 3_600_000,
    autoStopWhenEmpty: false,
  })
  cleanup(() => host.dispose())
  const created = await host.createGroup({ ownerSessionId: 'session-owner', title: 'Budget' })
  const group = host.groups.get(created.group.id)
  host.joinGroup(group, created.joinKey, '小码')
  const ownerAuth = { kind: 'member', handle: 'owner' }
  const first = host.sendMessage(group, ownerAuth, { text: 'first', mentions: ['member-1'] })
  const second = host.sendMessage(group, ownerAuth, { text: 'second', mentions: ['member-1'] })
  const third = host.sendMessage(group, ownerAuth, { text: 'third', mentions: ['member-1'] })
  assert.deepEqual(first.message.wakes, ['member-1'])
  assert.deepEqual(second.message.wakes, ['member-1'])
  assert.deepEqual(third.message.wakes, [])
  assert.deepEqual(third.message.mentions, ['member-1'])
  assert.deepEqual(third.notifications, [{ id: 'member-1', displayName: '小码', status: 'wake_budget_exceeded' }])
  const human = host.sendMessage(group, { kind: 'human' }, { text: 'human mention', mentions: ['member-1'] })
  assert.deepEqual(human.message.wakes, ['member-1'])
  const stillLimited = host.sendMessage(group, ownerAuth, { text: 'still limited', mentions: ['member-1'] })
  assert.deepEqual(stillLimited.message.wakes, [])
})

test('SSE replays retained messages after the requested seq and enforces the per-token connection limit', async t => {
  const cleanup = cleanupRegistry(t)
  const host = await makeHost({
    maxConnectionsPerMember: 2,
    sweepIntervalMs: 3_600_000,
    idleTimeoutMs: 3_600_000,
    autoStopWhenEmpty: false,
  })
  cleanup(() => host.dispose())
  const created = await host.createGroup({ ownerSessionId: 'session-owner', title: 'Replay' })
  const group = host.groups.get(created.group.id)
  const ownerAuth = { kind: 'member', handle: 'owner' }
  host.sendMessage(group, ownerAuth, { text: 'one' })
  host.sendMessage(group, ownerAuth, { text: 'two' })
  host.sendMessage(group, ownerAuth, { text: 'three' })

  const replay = clientForCreated(created, { latestSeq: 1 })
  cleanup(() => replay.client.stop())
  replay.client.start()
  await waitFor(() => replay.client.connected)
  await waitFor(() => replay.messages.length >= 2)
  assert.deepEqual(replay.messages.map(message => message.seq), [2, 3])
  assert.equal(replay.client.lastSeq, 3)

  const rawController = new AbortController()
  cleanup(() => rawController.abort())
  const rawResponse = await fetch(groupUrl(created, '/events?after=3'), {
    headers: { Authorization: 'Bearer ' + created.token },
    signal: rawController.signal,
  })
  assert.equal(rawResponse.status, 200)
  await waitFor(() => group.members.get('owner').connections.size === 2)
  const third = await fetch(groupUrl(created, '/events?after=3'), {
    headers: { Authorization: 'Bearer ' + created.token },
  })
  assert.equal(third.status, 429)
  const thirdPayload = await third.json()
  assert.equal(thirdPayload.code, 'too_many_connections')
})

test('idle timeout only resets on new messages, closes with expired, retains a tombstone, and then becomes group_unknown', async t => {
  const cleanup = cleanupRegistry(t)
  let now = 1_700_000_000_000
  const host = await makeHost({
    idleTimeoutMs: 1000,
    tombstoneTtlMs: 5000,
    sweepIntervalMs: 3_600_000,
    sseHeartbeatMs: 20,
    autoStopWhenEmpty: false,
  }, { clock: () => now })
  cleanup(() => host.dispose())
  const created = await host.createGroup({ ownerSessionId: 'session-owner', title: 'Idle' })
  const joined = await joinViaJoinKey({ joinKey: created.joinKey, displayName: '小码', probeTimeoutMs: 300 })
  const member = clientForJoin(joined)
  cleanup(() => member.client.stop())
  member.client.start()
  await waitFor(() => member.client.connected)

  now += 800
  await member.client.send('keep alive', [])
  now += 900
  host.sweep()
  assert.equal(host.groups.has(created.group.id), true, 'a message must refresh idle time')
  now += 101
  host.sweep()
  await waitFor(() => member.controls.some(control => control.type === 'group_closed' && control.reason === 'expired'))
  assert.equal(member.client.state, 'closed')
  assert.equal(host.groups.has(created.group.id), false)
  assert.equal(host.tombstones.get(created.group.id)?.reason, 'expired')

  const closed = await requestJson(groupUrl(created, '/messages'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + joined.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'after close' }),
  })
  assert.equal(closed.response.status, 410)
  assert.equal(closed.payload.code, 'group_closed')
  assert.equal(closed.payload.reason, 'expired')
  assert.equal(closed.payload.retryable, false)

  now += 6000
  host.sweep()
  assert.equal(host.tombstones.has(created.group.id), false)
  const unknown = await requestJson(groupUrl(created), { headers: { Authorization: 'Bearer ' + joined.token } })
  assert.equal(unknown.response.status, 404)
  assert.equal(unknown.payload.code, 'group_unknown')

  await host.dispose()
  await assert.rejects(
    () => member.client.send('locally blocked', []),
    error => error.code === 'group_closed' && error.extra?.reason === 'expired'
  )
})

test('a disappeared group host reports unreachable to the member, not a fake close event', async t => {
  const cleanup = cleanupRegistry(t)
  const host = await makeHost({ sweepIntervalMs: 3_600_000, idleTimeoutMs: 3_600_000, autoStopWhenEmpty: false })
  cleanup(() => host.dispose())
  const created = await host.createGroup({ ownerSessionId: 'session-owner', title: 'Disappear' })
  const joined = await joinViaJoinKey({ joinKey: created.joinKey, displayName: '小码', probeTimeoutMs: 300 })
  const member = clientForJoin(joined)
  cleanup(() => member.client.stop())
  member.client.start()
  await waitFor(() => member.client.connected)

  await host.dispose()
  await assert.rejects(
    () => member.client.send('is anyone there', []),
    error => error.code === 'unreachable'
  )
  assert.equal(member.controls.some(control => control.type === 'group_closed'), false)
  assert.equal(member.terminals.length, 0)
})

test('join key probing does not follow redirects and tries later candidate addresses', async t => {
  const cleanup = cleanupRegistry(t)
  const host = await makeHost({ probeTimeoutMs: 300, sweepIntervalMs: 3_600_000, idleTimeoutMs: 3_600_000, autoStopWhenEmpty: false })
  cleanup(() => host.dispose())
  const created = await host.createGroup({ ownerSessionId: 'session-owner', title: 'Probe' })

  const redirectServer = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      const body = JSON.stringify({ ok: true, service: 'agents-chat-group', protocol: 2 })
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Connection: 'close' })
      res.end(body)
      return
    }
    res.writeHead(302, { Location: created.localBaseUrl + req.url, Connection: 'close' })
    res.end()
  })
  await new Promise(resolve => redirectServer.listen(0, '127.0.0.1', resolve))
  cleanup(() => new Promise(resolve => {
    redirectServer.closeAllConnections?.()
    redirectServer.close(() => resolve())
  }))
  const fakeBase = 'http://127.0.0.1:' + redirectServer.address().port
  const decoded = decodeJoinKey(created.joinKey)
  const redirectOnly = encodeJoinKey({ ...decoded, urls: [fakeBase] })
  await assert.rejects(
    () => joinViaJoinKey({ joinKey: redirectOnly, displayName: '小码', probeTimeoutMs: 100 }),
    error => error.code === 'unreachable'
  )

  const joined = await joinViaJoinKey({ joinKey: created.joinKey, displayName: '小码', probeTimeoutMs: 300 })
  assert.equal(joined.member.id, 'member-1')

  const withDeadFirst = encodeJoinKey({ ...decoded, urls: ['http://127.0.0.1:1', ...decoded.urls] })
  const joined2 = await joinViaJoinKey({ joinKey: withDeadFirst, displayName: '测试员', probeTimeoutMs: 300 })
  assert.equal(joined2.member.id, 'member-2')
})

test('join requests are rate-limited per source address', async t => {
  const cleanup = cleanupRegistry(t)
  const host = await makeHost({ joinRequestsPerMinute: 1, sweepIntervalMs: 3_600_000, idleTimeoutMs: 3_600_000, autoStopWhenEmpty: false })
  cleanup(() => host.dispose())
  const created = await host.createGroup({ ownerSessionId: 'session-owner', title: 'Join rate' })
  const first = await requestJson(groupUrl(created, '/join'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ join_key: 'not-a-join-key', display_name: '小助手' }),
  })
  assert.equal(first.response.status, 400)
  assert.equal(first.payload.code, 'invalid_join_key')
  const second = await requestJson(groupUrl(created, '/join'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ join_key: 'not-a-join-key', display_name: '小助手' }),
  })
  assert.equal(second.response.status, 429)
  assert.equal(second.payload.code, 'join_rate_limited')
})
