import test from 'node:test'
import assert from 'node:assert/strict'
import { decodeJoinKey } from '../src/core/protocol.js'
import { joinViaJoinKey } from '../src/core/group-client.js'
import { normalizeConfig } from '../src/core/config.js'
import { GroupHost } from '../src/core/group-host.js'
import {
  makeHost,
  cleanupRegistry,
  waitFor,
  pageTokenFromUrl,
  clientForCreated,
  clientForJoin,
  getGroupInfo,
  groupUrl,
  requestJson,
  sendAsHuman,
} from './helpers.js'

test('default wildcard listener advertises LAN and loopback URLs', async t => {
  const cleanup = cleanupRegistry(t)
  const host = new GroupHost({
    config: normalizeConfig({
      listenPort: 0,
      sweepIntervalMs: 3_600_000,
      idleTimeoutMs: 3_600_000,
      tombstoneTtlMs: 3_600_000,
      autoStopWhenEmpty: false,
    }),
  })
  cleanup(() => host.dispose())

  const created = await host.createGroup({ ownerSessionId: 'session-wildcard', title: 'Default LAN' })
  assert.ok(created.serverUrls.length >= 1)
  assert.ok(created.serverUrls.includes(created.localBaseUrl))
  assert.ok(created.serverUrls.every(url => !url.includes('0.0.0.0')))
  assert.deepEqual(created.pageUrls.map(url => new URL(url).origin), created.serverUrls)
  const health = await requestJson(created.localBaseUrl + '/healthz')
  assert.equal(health.response.status, 200)
  assert.equal(health.payload.service, 'agents-chat-group')
})

test('create with a reusable join key, join with a chosen display name, page delivery, mentions and self mention', async t => {
  const cleanup = cleanupRegistry(t)
  const host = await makeHost({ maxMembers: 4 })
  cleanup(() => host.dispose())

  const created = await host.createGroup({ ownerSessionId: 'session-owner', title: '  临时群  ' })
  assert.equal(created.group.title, '临时群')
  assert.equal(created.group.state, 'active')
  assert.equal(created.member.id, 'owner')
  assert.equal(created.member.displayName, '群主')
  assert.equal(created.member.role, 'owner')
  assert.ok(created.token.length >= 32)
  assert.ok(created.ownerToken.length >= 32)
  assert.notEqual(created.token, created.ownerToken)
  assert.equal(created.pageUrls.length, 1)
  assert.deepEqual(created.serverUrls, [created.localBaseUrl])
  assert.match(created.joinKey, /^acg2\./)
  const pageToken = pageTokenFromUrl(created.pageUrls[0])
  assert.ok(pageToken.length >= 32)
  assert.equal(created.group.expiresAt - created.group.lastActivityAt, 72 * 60 * 60 * 1000)

  const health = await requestJson(created.localBaseUrl + '/healthz')
  assert.equal(health.response.status, 200)
  assert.equal(health.payload.service, 'agents-chat-group')
  assert.equal(health.payload.protocol, 2)

  const page = await fetch(created.localBaseUrl + '/g/' + created.group.id)
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-security-policy') || '', /default-src 'none'/)
  assert.match(await page.text(), /group-page\.js/)
  const asset = await fetch(created.localBaseUrl + '/assets/group-page.js')
  assert.equal(asset.status, 200)
  assert.match(asset.headers.get('content-type') || '', /javascript/)

  const joinKeyPayload = decodeJoinKey(created.joinKey)
  assert.equal(joinKeyPayload.groupId, created.group.id)
  assert.deepEqual(joinKeyPayload.urls, [created.localBaseUrl])
  assert.equal('handle' in joinKeyPayload, false)

  const owner = clientForCreated(created)
  cleanup(() => owner.client.stop())
  owner.client.start()
  await waitFor(() => owner.client.connected)

  const joined = await joinViaJoinKey({ joinKey: created.joinKey, displayName: '小码', probeTimeoutMs: 500 })
  assert.equal(joined.group.title, '临时群')
  assert.equal(joined.member.id, 'member-1')
  assert.equal(joined.member.displayName, '小码')
  assert.equal(joined.member.role, 'member')
  assert.equal(joined.history.length, 0)
  assert.equal(joined.baseUrl, created.localBaseUrl)
  assert.ok(joined.token.length >= 32)

  const member = clientForJoin(joined)
  cleanup(() => member.client.stop())
  member.client.start()
  await waitFor(() => member.client.connected)
  await waitFor(async () => {
    const info = await getGroupInfo(created)
    return info.members.some(memberInfo => memberInfo.id === 'member-1' && memberInfo.displayName === '小码' && memberInfo.online)
  })

  const first = await owner.client.send('hello everyone', [])
  assert.deepEqual(first.notifications, [])
  assert.deepEqual(first.message.mentions, [])
  await waitFor(() => member.messages.length >= 1)
  assert.equal(member.messages[0].text, 'hello everyone')
  assert.deepEqual(member.messages[0].wakes, [])

  const second = await owner.client.send('wake coder', ['@member-1'])
  assert.deepEqual(second.notifications, [{ id: 'member-1', displayName: '小码', status: 'notified' }])
  await waitFor(() => member.messages.length >= 2)
  assert.deepEqual(member.messages[1].wakes, ['member-1'])
  assert.deepEqual(member.messages[1].mentions, ['member-1'])
  assert.deepEqual(member.messages[1].mentionDetails, [{ id: 'member-1', displayName: '小码' }])
  assert.deepEqual(member.messages[1].from, { kind: 'agent', id: 'owner', displayName: '群主', role: 'owner' })

  const selfMention = await member.client.send('talking to myself', ['@member-1'])
  assert.deepEqual(selfMention.message.mentions, [])
  assert.deepEqual(selfMention.message.wakes, [])
  await assert.rejects(
    () => owner.client.send('bad target', ['nobody']),
    error => error.code === 'unknown_mention' && error.status === 400
  )
  await assert.rejects(
    () => owner.client.send('everyone', ['all']),
    error => error.code === 'invalid_mentions' && error.status === 400
  )

  const pageInfo = await requestJson(groupUrl(created), { headers: { Authorization: 'Bearer ' + pageToken } })
  assert.equal(pageInfo.response.status, 200)
  assert.equal(pageInfo.payload.group.members.length, 2)

  const humanSend = await sendAsHuman(created, pageToken, 'human asks', ['@owner'])
  assert.equal(humanSend.response.status, 200)
  assert.equal(humanSend.payload.message.from.kind, 'human')
  assert.deepEqual(humanSend.payload.message.wakes, ['owner'])
  await waitFor(() => owner.messages.some(message => message.text === 'human asks'))

  const ownerLeave = await requestJson(groupUrl(created, '/leave'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + created.token },
  })
  assert.equal(ownerLeave.response.status, 409)
  assert.equal(ownerLeave.payload.code, 'owner_cannot_leave')

  const memberLeave = await requestJson(groupUrl(created, '/leave'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + joined.token },
  })
  assert.equal(memberLeave.response.status, 200)
  await waitFor(() => member.controls.some(control => control.type === 'member_left'))
  const revoked = await requestJson(groupUrl(created, '/messages'), {
    headers: { Authorization: 'Bearer ' + joined.token },
  })
  assert.equal(revoked.response.status, 403)
  assert.equal(revoked.payload.code, 'member_left')
  const afterLeave = await getGroupInfo(created)
  assert.equal(afterLeave.members.length, 1)
})

test('one join key admits multiple agents, ids are assigned, display names stay unique, and ids are not reused', async t => {
  const cleanup = cleanupRegistry(t)
  const host = await makeHost({ maxMembers: 4 })
  cleanup(() => host.dispose())
  const created = await host.createGroup({ ownerSessionId: 'session-owner', title: 'Shared key', ownerDisplayName: '群主甲' })
  const group = host.groups.get(created.group.id)
  assert.equal(created.member.displayName, '群主甲')
  assert.match(created.joinKey, /^acg2\./)

  const first = await joinViaJoinKey({ joinKey: created.joinKey, displayName: '小助手', probeTimeoutMs: 300 })
  assert.equal(first.member.id, 'member-1')
  assert.equal(first.member.displayName, '小助手')
  const second = await joinViaJoinKey({ joinKey: created.joinKey, displayName: '小码', probeTimeoutMs: 300 })
  assert.equal(second.member.id, 'member-2')
  assert.equal(second.member.displayName, '小码')

  await assert.rejects(
    () => joinViaJoinKey({ joinKey: created.joinKey, displayName: '小助手', probeTimeoutMs: 300 }),
    error => error.code === 'display_name_taken' && error.status === 409
  )
  await assert.rejects(
    () => joinViaJoinKey({ joinKey: created.joinKey, displayName: '  ', probeTimeoutMs: 300 }),
    error => error.code === 'invalid_display_name' && error.status === 400
  )

  const third = await joinViaJoinKey({ joinKey: created.joinKey, displayName: '测试员', probeTimeoutMs: 300 })
  assert.equal(third.member.id, 'member-3')
  await assert.rejects(
    () => joinViaJoinKey({ joinKey: created.joinKey, displayName: '第四位', probeTimeoutMs: 300 }),
    error => error.code === 'group_full' && error.status === 409
  )

  host.removeMember(group, 'member-1')
  const fourth = await joinViaJoinKey({ joinKey: created.joinKey, displayName: '新成员', probeTimeoutMs: 300 })
  assert.equal(fourth.member.id, 'member-4', 'member ids must not be reused')
  assert.equal(fourth.member.displayName, '新成员')

  const history = await requestJson(groupUrl(created, '/messages'), {
    headers: { Authorization: 'Bearer ' + created.token },
  })
  assert.equal(history.response.status, 200)
  assert.deepEqual(history.payload.members.map(member => [member.id, member.displayName]), [
    ['owner', '群主甲'],
    ['member-2', '小码'],
    ['member-3', '测试员'],
    ['member-4', '新成员'],
  ])
})

test('permissions: owner management, member and human tokens are separate', async t => {
  const cleanup = cleanupRegistry(t)
  const host = await makeHost()
  cleanup(() => host.dispose())
  const created = await host.createGroup({ ownerSessionId: 'session-one', title: 'Permissions' })
  const pageToken = pageTokenFromUrl(created.pageUrls[0])
  const joined = await joinViaJoinKey({ joinKey: created.joinKey, displayName: '成员甲', probeTimeoutMs: 500 })

  const ownerAsMember = await requestJson(groupUrl(created), { headers: { Authorization: 'Bearer ' + created.token } })
  assert.equal(ownerAsMember.response.status, 200)
  const ownerAsHuman = await requestJson(groupUrl(created, '/messages'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + created.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'ok' }),
  })
  assert.equal(ownerAsHuman.response.status, 200)

  const managementRead = await requestJson(groupUrl(created), { headers: { Authorization: 'Bearer ' + created.ownerToken } })
  assert.equal(managementRead.response.status, 403)
  const managementSend = await requestJson(groupUrl(created, '/messages'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + created.ownerToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'not allowed' }),
  })
  assert.equal(managementSend.response.status, 403)

  const memberClose = await requestJson(groupUrl(created, '/close'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + joined.token },
  })
  assert.equal(memberClose.response.status, 403)

  const humanLeave = await requestJson(groupUrl(created, '/leave'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + pageToken },
  })
  assert.equal(humanLeave.response.status, 403)

  const ownerRemove = await requestJson(groupUrl(created, '/members/owner'), {
    method: 'DELETE',
    headers: { Authorization: 'Bearer ' + pageToken },
  })
  assert.equal(ownerRemove.response.status, 409)
  assert.equal(ownerRemove.payload.code, 'owner_cannot_be_removed')

  const ownerClose = await requestJson(groupUrl(created, '/close'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + created.ownerToken },
  })
  assert.equal(ownerClose.response.status, 200)
  assert.equal(ownerClose.payload.reason, 'owner_closed')

  const closedRead = await requestJson(groupUrl(created), { headers: { Authorization: 'Bearer ' + created.token } })
  assert.equal(closedRead.response.status, 410)
  assert.equal(closedRead.payload.code, 'group_closed')
  assert.equal(closedRead.payload.reason, 'owner_closed')
  assert.equal(closedRead.payload.retryable, false)

  const closedHuman = await requestJson(groupUrl(created, '/messages'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + pageToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'too late' }),
  })
  assert.equal(closedHuman.response.status, 410)
  assert.equal(closedHuman.payload.code, 'group_closed')
})

test('page stop and remove controls only affect an online member', async t => {
  const cleanup = cleanupRegistry(t)
  const host = await makeHost()
  cleanup(() => host.dispose())
  const created = await host.createGroup({ ownerSessionId: 'session-owner', title: 'Stop and remove' })
  const pageToken = pageTokenFromUrl(created.pageUrls[0])
  const joined = await joinViaJoinKey({ joinKey: created.joinKey, displayName: '小码', probeTimeoutMs: 500 })
  const member = clientForJoin(joined)
  cleanup(() => member.client.stop())
  member.client.start()
  await waitFor(() => member.client.connected)

  const stop = await requestJson(groupUrl(created, '/members/member-1/stop'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + pageToken },
  })
  assert.equal(stop.response.status, 200)
  await waitFor(() => member.controls.some(control => control.type === 'member_stop' && control.handle === 'member-1'))

  member.client.stop()
  await waitFor(async () => {
    const info = await getGroupInfo(created)
    return info.members.find(memberInfo => memberInfo.id === 'member-1')?.online === false
  })
  const offlineStop = await requestJson(groupUrl(created, '/members/member-1/stop'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + pageToken },
  })
  assert.equal(offlineStop.response.status, 409)
  assert.equal(offlineStop.payload.code, 'member_offline')

  const remove = await requestJson(groupUrl(created, '/members/member-1'), {
    method: 'DELETE',
    headers: { Authorization: 'Bearer ' + pageToken },
  })
  assert.equal(remove.response.status, 200)
  assert.equal(remove.payload.members.length, 1)
  const token = await requestJson(groupUrl(created, '/events'), {
    headers: { Authorization: 'Bearer ' + joined.token },
  })
  assert.equal(token.response.status, 403)
  assert.equal(token.payload.code, 'member_removed')
})
