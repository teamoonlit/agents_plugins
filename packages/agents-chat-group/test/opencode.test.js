import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createOpenCodePlugin } from '../src/opencode.js'
import { waitFor, pageTokenFromUrl } from './helpers.js'

class FakeEventBus {
  constructor() {
    this.queue = []
    this.waiters = []
    this.closed = false
  }
  push(event) {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter) waiter(event)
    else this.queue.push(event)
  }
  close() {
    this.closed = true
    for (const waiter of this.waiters.splice(0)) waiter(undefined)
    this.queue.length = 0
  }
  subscribe(options = {}) {
    const bus = this
    return {
      [Symbol.asyncIterator]() {
        let finished = false
        const aborted = () => { finished = true; bus.close() }
        options.signal?.addEventListener('abort', aborted, { once: true })
        return {
          async next() {
            if (finished) return { done: true }
            if (bus.queue.length > 0) return { value: bus.queue.shift(), done: false }
            const value = await new Promise(resolve => bus.waiters.push(resolve))
            if (finished) return { done: true }
            if (value === undefined && bus.closed) return { done: true }
            return { value, done: false }
          },
          async return() {
            finished = true
            options.signal?.removeEventListener('abort', aborted)
            return { done: true }
          },
        }
      },
    }
  }
}

class FakeSessionService {
  constructor(bus) {
    this.bus = bus
    this.sessions = new Map()
    this.synthetics = []
    this.interrupts = []
    this.counter = 0
  }
  addSession(id) {
    const session = { id, status: 'idle', inbox: [], executions: 0 }
    this.sessions.set(id, session)
    return session
  }
  requireSession(id) {
    const session = this.sessions.get(id)
    if (!session) throw new Error('unknown OpenCode session ' + id)
    return session
  }
  emitStatus(session, type) {
    this.bus.push({ type: 'session.status', data: { sessionID: session.id, status: { type } } })
  }
  emitExecution(session, type, extra = {}) {
    this.bus.push({ type, data: { sessionID: session.id, ...extra } })
  }
  startExecution(session, item) {
    session.executions += 1
    session.status = 'busy'
    if (item) {
      const index = session.inbox.indexOf(item)
      if (index >= 0) session.inbox.splice(index, 1)
    }
    if (item) this.emitExecution(session, 'session.inbox.delivered', { inboxID: item.id })
    this.emitExecution(session, 'session.execution.started')
  }
  async synthetic(input) {
    const session = this.requireSession(input.sessionID)
    this.counter += 1
    const item = {
      id: input.id || 'msg_test_' + this.counter,
      sessionID: session.id,
      type: 'synthetic',
      payload: {
        text: input.text,
        description: input.description,
        metadata: input.metadata,
      },
      delivery: input.delivery || 'queue',
      time: { created: Date.now() },
    }
    this.synthetics.push({ sessionID: session.id, input, item })
    session.inbox.push(item)
    if (input.resume === true && session.status === 'idle') this.startExecution(session, item)
    return item
  }
  async interrupt(input) {
    const session = this.requireSession(input.sessionID)
    this.interrupts.push({ sessionID: session.id, resume: input.resume })
    if (session.status === 'idle') return { interrupted: false }
    session.status = 'idle'
    this.emitExecution(session, 'session.execution.interrupted', { reason: 'user' })
    return { interrupted: true }
  }
  finish(sessionId) {
    const session = this.requireSession(sessionId)
    if (session.status !== 'busy') return false
    session.status = 'idle'
    this.emitExecution(session, 'session.execution.succeeded')
    return true
  }
  startUnrelated(sessionId) {
    const session = this.requireSession(sessionId)
    if (session.status !== 'idle') throw new Error('session is already busy')
    this.startExecution(session, undefined)
  }
  completeToolTurn(sessionId) {
    const session = this.requireSession(sessionId)
    session.status = 'idle'
    this.emitExecution(session, 'session.execution.succeeded')
  }
  cancelInbox(sessionId, inboxId) {
    const session = this.requireSession(sessionId)
    const index = session.inbox.findIndex(item => item.id === inboxId)
    if (index < 0) return false
    session.inbox.splice(index, 1)
    this.emitExecution(session, 'session.inbox.cancelled', { inboxID: inboxId })
    return true
  }
}

class FakeInboxClient {
  constructor(service) { this.service = service }
  async list(sessionId) { return [...this.service.requireSession(sessionId).inbox] }
  async cancel(sessionId, inboxId) { this.service.cancelInbox(sessionId, inboxId) }
}

class FakeContext {
  constructor() {
    this.bus = new FakeEventBus()
    this.service = new FakeSessionService(this.bus)
    this.options = {}
    this.tools = new Map()
    this.session = {
      synthetic: input => this.service.synthetic(input),
      interrupt: input => this.service.interrupt(input),
    }
    this.event = { subscribe: options => this.bus.subscribe(options) }
    this.tool = {
      transform: callback => {
        const editor = {
          add: tool => { this.tools.set(tool.name, tool) },
          update: () => {},
          remove: () => {},
          get: id => this.tools.get(id),
          list: () => [...this.tools.values()],
        }
        callback(editor)
        return { dispose: async () => { this.tools.clear() } }
      },
    }
  }
}

async function setup(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'agents-chat-group-oc-'))
  const ctx = new FakeContext()
  ctx.options = {
    configPath: path.join(directory, 'missing.json'),
    listenHost: '127.0.0.1',
    listenPort: 0,
    advertiseHosts: [],
    sweepIntervalMs: 3_600_000,
    sseHeartbeatMs: 1000,
    idleTimeoutMs: 3_600_000,
    tombstoneTtlMs: 3_600_000,
    batchWindowMs: 80,
    probeTimeoutMs: 300,
    joinRequestsPerMinute: 10000,
    autoStopWhenEmpty: false,
  }
  const inbox = new FakeInboxClient(ctx.service)
  const plugin = createOpenCodePlugin({ createInbox: () => inbox })
  const cleanup = await plugin.setup(ctx)
  assert.equal(typeof cleanup, 'function')
  t.after(async () => {
    await cleanup()
    await fs.rm(directory, { recursive: true, force: true })
  })
  return { ctx, service: ctx.service, inbox }
}

async function callTool(ctx, name, args, sessionID) {
  const tool = ctx.tools.get(name)
  assert.ok(tool, 'missing tool ' + name)
  const result = await tool.execute(args, { sessionID })
  return JSON.parse(result.content)
}

function pageRef(pageUrl, groupId) {
  return {
    groupId,
    pageUrl,
    origin: new URL(pageUrl).origin,
    token: pageTokenFromUrl(pageUrl),
  }
}

async function humanRequest(ref, suffix, options = {}) {
  const headers = { Authorization: 'Bearer ' + ref.token, Accept: 'application/json' }
  const init = { method: options.method || 'GET', headers, cache: 'no-store' }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(options.body)
  }
  const response = await fetch(ref.origin + '/v1/groups/' + encodeURIComponent(ref.groupId) + suffix, init)
  let payload
  try { payload = await response.json() } catch { payload = undefined }
  return { response, payload }
}

async function waitOnline(ref, handles) {
  await waitFor(async () => {
    const { response, payload } = await humanRequest(ref, '')
    if (response.status !== 200) return false
    const members = payload.group.members
    return handles.every(id => members.some(member => member.id === id && member.online))
  })
}

test('OpenCode adapter: tools, mention batching, busy accumulation, and no-mention silence', { timeout: 20000 }, async t => {
  const { ctx, service } = await setup(t)
  assert.equal(ctx.tools.size, 6)
  const ownerId = 'ses_owner'
  const coderId = 'ses_coder'
  service.addSession(ownerId)
  service.addSession(coderId)

  const created = await callTool(ctx, 'chat_group_create', { title: 'OpenCode group' }, ownerId)
  assert.equal(created.ok, true)
  assert.equal(created.your_id, 'owner')
  assert.equal(created.your_display_name, '群主')
  assert.equal(created.token, undefined)
  assert.equal(created.ownerToken, undefined)
  assert.ok(created.join_key.startsWith('acg2.'))
  const ref = pageRef(created.page_urls[0], created.group_id)
  service.completeToolTurn(ownerId)

  const secondCreate = await callTool(ctx, 'chat_group_create', { title: 'Another' }, ownerId)
  assert.equal(secondCreate.ok, false)
  assert.equal(secondCreate.code, 'session_already_in_group')

  const joined = await callTool(ctx, 'chat_group_join', { join_key: created.join_key, display_name: '小码' }, coderId)
  assert.equal(joined.ok, true)
  assert.equal(joined.your_id, 'member-1')
  assert.equal(joined.your_display_name, '小码')
  assert.equal(joined.token, undefined)
  service.completeToolTurn(coderId)
  await waitOnline(ref, ['owner', 'member-1'])

  const noWake = await callTool(ctx, 'chat_group_send', { group_id: created.group_id, text: 'no wake', mentions: [] }, ownerId)
  assert.equal(noWake.ok, true)
  await new Promise(resolve => setTimeout(resolve, 160))
  assert.equal(service.synthetics.length, 0)

  const wake = await callTool(ctx, 'chat_group_send', { group_id: created.group_id, text: 'wake coder', mentions: ['member-1'] }, ownerId)
  assert.equal(wake.ok, true)
  await waitFor(() => service.synthetics.length >= 1)
  assert.equal(service.synthetics.length, 1)
  const first = service.synthetics[0]
  assert.equal(first.sessionID, coderId)
  assert.match(first.input.id, /^msg_/)
  assert.match(first.input.text, /group_title: OpenCode group/)
  assert.match(first.input.text, /from: @owner \(群主\)/)
  assert.match(first.input.text, /mentions: @member-1 \(小码\)/)
  assert.equal(first.input.metadata.agentsChatGroup.groupId, created.group_id)
  assert.equal(first.input.metadata.agentsChatGroup.source, 'agents-chat-group')
  assert.equal(JSON.stringify(first.input.metadata).includes('token'), false)
  assert.equal(service.requireSession(coderId).status, 'busy')
  service.finish(coderId)

  await Promise.all([
    humanRequest(ref, '/messages', { method: 'POST', body: { text: 'batch one', mentions: ['member-1'] } }),
    humanRequest(ref, '/messages', { method: 'POST', body: { text: 'batch two', mentions: ['member-1'] } }),
  ])
  await waitFor(() => service.synthetics.length >= 2)
  assert.equal(service.synthetics.length, 2)
  assert.match(service.synthetics[1].input.text, /batch one/)
  assert.match(service.synthetics[1].input.text, /batch two/)
  assert.match(service.synthetics[1].input.text, /message_count: 2/)
  service.finish(coderId)

  service.startUnrelated(coderId)
  const busy = await callTool(ctx, 'chat_group_send', { group_id: created.group_id, text: 'while busy', mentions: ['member-1'] }, ownerId)
  assert.equal(busy.ok, true)
  await new Promise(resolve => setTimeout(resolve, 160))
  assert.equal(service.synthetics.length, 2)
  service.finish(coderId)
  await waitFor(() => service.synthetics.length >= 3)
  assert.match(service.synthetics[2].input.text, /while busy/)
  service.finish(coderId)
})

async function createGroup(ctx, service, ownerId, title) {
  service.addSession(ownerId)
  const created = await callTool(ctx, 'chat_group_create', { title }, ownerId)
  assert.equal(created.ok, true)
  const ref = pageRef(created.page_urls[0], created.group_id)
  service.completeToolTurn(ownerId)
  await waitOnline(ref, ['owner'])
  return { created, ref, groupId: created.group_id, joinKey: created.join_key }
}

async function addMember(ctx, service, group, sessionId, displayName) {
  service.addSession(sessionId)
  const joined = await callTool(ctx, 'chat_group_join', { join_key: group.joinKey, display_name: displayName }, sessionId)
  assert.equal(joined.ok, true)
  service.completeToolTurn(sessionId)
  await waitOnline(group.ref, ['owner', joined.your_id])
  return joined.your_id
}

test('OpenCode adapter: page stop preserves group queue without waking, a new mention wakes, and leave cleans without interrupting', { timeout: 20000 }, async t => {
  const { ctx, service } = await setup(t)
  const ownerId = 'ses_owner'
  const memberId = 'ses_member'
  const group = await createGroup(ctx, service, ownerId, 'Stop and leave')
  await addMember(ctx, service, group, memberId, '成员')

  service.startUnrelated(memberId)
  const held = await callTool(ctx, 'chat_group_send', { group_id: group.groupId, text: 'held before stop', mentions: ['member-1'] }, ownerId)
  assert.equal(held.ok, true)
  await new Promise(resolve => setTimeout(resolve, 160))
  assert.equal(service.synthetics.length, 0, 'a busy session must not be woken')

  const stop = await humanRequest(group.ref, '/members/member-1/stop', { method: 'POST' })
  assert.equal(stop.response.status, 200)
  await waitFor(() => service.interrupts.length >= 1)
  assert.equal(service.interrupts[0].resume, true)
  assert.equal(service.synthetics.length, 1)
  const preserved = service.synthetics[0]
  assert.equal(preserved.sessionID, memberId)
  assert.equal(preserved.input.resume, false)
  assert.match(preserved.input.text, /held before stop/)
  assert.equal(service.requireSession(memberId).status, 'idle')
  assert.equal(service.requireSession(memberId).inbox.some(item => item.id === preserved.item.id), true)
  await new Promise(resolve => setTimeout(resolve, 160))
  assert.equal(service.requireSession(memberId).status, 'idle', 'preserved group messages must not wake the session')

  const after = await callTool(ctx, 'chat_group_send', { group_id: group.groupId, text: 'after stop', mentions: ['member-1'] }, ownerId)
  assert.equal(after.ok, true)
  await waitFor(() => service.synthetics.length >= 2)
  assert.equal(service.synthetics[1].input.resume, true)
  assert.match(service.synthetics[1].input.text, /after stop/)
  assert.equal(service.requireSession(memberId).status, 'busy')
  assert.equal(service.interrupts.length, 1)

  const leave = await callTool(ctx, 'chat_group_leave', { group_id: group.groupId }, memberId)
  assert.equal(leave.ok, true)
  assert.equal(service.interrupts.length, 1, 'active leave must not interrupt the current execution')
  await waitFor(() => !service.requireSession(memberId).inbox.some(item => item.id === preserved.item.id))
  const afterLeave = await callTool(ctx, 'chat_group_send', { group_id: group.groupId, text: 'still there?', mentions: [] }, memberId)
  assert.equal(afterLeave.ok, false)
  assert.equal(afterLeave.code, 'member_left')
  service.finish(memberId)
})

test('OpenCode adapter: close and removal stop only group-triggered executions', { timeout: 20000 }, async t => {
  const { ctx, service } = await setup(t)

  const selfOwner = 'ses_self_owner'
  const selfGroup = await createGroup(ctx, service, selfOwner, 'Owner self close')
  const selfWake = await humanRequest(selfGroup.ref, '/messages', { method: 'POST', body: { text: 'owner group work', mentions: ['owner'] } })
  assert.equal(selfWake.response.status, 200)
  await waitFor(() => service.synthetics.length >= 1)
  assert.equal(service.requireSession(selfOwner).status, 'busy')
  const selfClose = await callTool(ctx, 'chat_group_close', { group_id: selfGroup.groupId }, selfOwner)
  assert.equal(selfClose.ok, true)
  assert.equal(selfClose.reason, 'owner_closed')
  assert.equal(service.interrupts.length, 0, 'owner self-close must not interrupt the owner')
  const selfAfter = await callTool(ctx, 'chat_group_send', { group_id: selfGroup.groupId, text: 'after close', mentions: [] }, selfOwner)
  assert.equal(selfAfter.ok, false)
  assert.equal(selfAfter.code, 'group_closed')
  assert.equal(selfAfter.reason, 'owner_closed')
  service.finish(selfOwner)

  const humanOwner = 'ses_human_owner'
  const humanGroup = await createGroup(ctx, service, humanOwner, 'Human close')
  const humanWake = await humanRequest(humanGroup.ref, '/messages', { method: 'POST', body: { text: 'human closes this', mentions: ['owner'] } })
  assert.equal(humanWake.response.status, 200)
  await waitFor(() => service.synthetics.length >= 2)
  assert.equal(service.requireSession(humanOwner).status, 'busy')
  const pageClose = await humanRequest(humanGroup.ref, '/close', { method: 'POST' })
  assert.equal(pageClose.response.status, 200)
  assert.equal(pageClose.payload.reason, 'user_closed')
  await waitFor(() => service.interrupts.length >= 1)
  assert.equal(service.interrupts[0].sessionID, humanOwner)
  assert.equal(service.interrupts[0].resume, false)
  const humanAfter = await callTool(ctx, 'chat_group_send', { group_id: humanGroup.groupId, text: 'after human close', mentions: [] }, humanOwner)
  assert.equal(humanAfter.ok, false)
  assert.equal(humanAfter.code, 'group_closed')
  assert.equal(humanAfter.reason, 'user_closed')

  const removeOwner = 'ses_remove_owner'
  const removeMember = 'ses_remove_member'
  const removeGroup = await createGroup(ctx, service, removeOwner, 'Remove member')
  await addMember(ctx, service, removeGroup, removeMember, '移除测试')
  const removeWake = await callTool(ctx, 'chat_group_send', { group_id: removeGroup.groupId, text: 'member group work', mentions: ['member-1'] }, removeOwner)
  assert.equal(removeWake.ok, true)
  await waitFor(() => service.synthetics.length >= 3)
  assert.equal(service.requireSession(removeMember).status, 'busy')
  const remove = await humanRequest(removeGroup.ref, '/members/member-1', { method: 'DELETE' })
  assert.equal(remove.response.status, 200)
  await waitFor(() => service.interrupts.length >= 2)
  assert.equal(service.interrupts[1].sessionID, removeMember)
  assert.equal(service.interrupts[1].resume, false)
  const removedAfter = await callTool(ctx, 'chat_group_send', { group_id: removeGroup.groupId, text: 'still here?', mentions: [] }, removeMember)
  assert.equal(removedAfter.ok, false)
  assert.equal(removedAfter.code, 'member_removed')

  const idleOwner = 'ses_idle_owner'
  const idleMember = 'ses_idle_member'
  const idleGroup = await createGroup(ctx, service, idleOwner, 'Unrelated member work')
  await addMember(ctx, service, idleGroup, idleMember, '空闲成员')
  service.startUnrelated(idleMember)
  const idleClose = await humanRequest(idleGroup.ref, '/close', { method: 'POST' })
  assert.equal(idleClose.response.status, 200)
  const idleAfter = await callTool(ctx, 'chat_group_send', { group_id: idleGroup.groupId, text: 'after unrelated close', mentions: [] }, idleMember)
  assert.equal(idleAfter.ok, false)
  assert.equal(idleAfter.code, 'group_closed')
  assert.equal(idleAfter.reason, 'user_closed')
  assert.equal(service.interrupts.length, 2, 'closing a group must not interrupt unrelated member work')
  service.finish(idleMember)
})

test('OpenCode adapter: close cleanup cancels only queued group items and keeps unrelated inbox work', { timeout: 20000 }, async t => {
  const { ctx, service } = await setup(t)
  const ownerId = 'ses_cleanup_owner'
  const memberId = 'ses_cleanup_member'
  const group = await createGroup(ctx, service, ownerId, 'Close cleanup')
  await addMember(ctx, service, group, memberId, '清理成员')

  service.startUnrelated(memberId)
  const send = await callTool(ctx, 'chat_group_send', { group_id: group.groupId, text: 'queued group item', mentions: ['member-1'] }, ownerId)
  assert.equal(send.ok, true)
  await new Promise(resolve => setTimeout(resolve, 160))
  const stop = await humanRequest(group.ref, '/members/member-1/stop', { method: 'POST' })
  assert.equal(stop.response.status, 200)
  await waitFor(() => service.interrupts.length >= 1)
  await waitFor(() => service.synthetics.length >= 1)
  const queuedGroup = service.synthetics[0]
  assert.equal(queuedGroup.input.resume, false)
  const unrelated = {
    id: 'msg_unrelated_survives',
    sessionID: memberId,
    type: 'synthetic',
    payload: { text: 'unrelated survives', metadata: { otherSource: true } },
    delivery: 'queue',
    time: { created: Date.now() },
  }
  service.requireSession(memberId).inbox.push(unrelated)
  const close = await callTool(ctx, 'chat_group_close', { group_id: group.groupId }, ownerId)
  assert.equal(close.ok, true)
  await waitFor(() => !service.requireSession(memberId).inbox.some(item => item.id === queuedGroup.item.id))
  assert.equal(service.requireSession(memberId).inbox.some(item => item.id === unrelated.id), true)
  assert.equal(service.interrupts.length, 1, 'a queued group item is not a confirmed group execution')
})
