import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../src/dsh.js'
import { waitFor, pageTokenFromUrl } from './helpers.js'

class FakeBus {
  constructor() { this.listeners = new Map() }
  on(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set())
    this.listeners.get(name).add(fn)
    return () => this.listeners.get(name)?.delete(fn)
  }
  emit(name, ...args) {
    for (const fn of [...(this.listeners.get(name) || [])]) fn(...args)
  }
}

class FakeInbox {
  constructor(agent) {
    this.agent = agent
    this.queues = { 'next-turn': [], 'next-step': [] }
  }
  append(target, message) {
    if (!this.queues[target]) throw new Error('bad inbox target: ' + target)
    this.queues[target].push(message)
  }
  remove(id) {
    for (const target of Object.keys(this.queues)) {
      const queue = this.queues[target]
      const index = queue.findIndex(message => message.id === id)
      if (index < 0) continue
      const [message] = queue.splice(index, 1)
      this.agent.bus.emit('agent/inbox/discarded', { agent: this.agent, message })
      return true
    }
    return false
  }
  all() { return [...this.queues['next-turn'], ...this.queues['next-step']] }
  has(id) { return this.all().some(message => message.id === id) }
}

class FakeAgent {
  constructor(id, bus) {
    this.id = id
    this.bus = bus
    this.status = 'idle'
    this.session = { id }
    this.inbox = new FakeInbox(this)
    this.followups = []
    this.sends = []
    this.cancels = []
    this.claimed = []
    this.currentTurn = null
    this.turnCounter = 0
    this.autoClaim = true
  }
  followup(message) {
    if (this.status !== 'idle') throw new Error('followup while not idle')
    this.followups.push(message)
    this.beginTurn()
    if (this.autoClaim) {
      this.claimed.push({ id: message.id, turn: this.currentTurn })
      this.bus.emit('agent/inbox/claimed', { agent: this, message, turn: this.currentTurn })
    } else {
      this.inbox.append('next-turn', message)
    }
  }
  send(message, target, wakeup) {
    this.sends.push({ message, target, wakeup })
    if (wakeup) this.followup(message)
    else this.inbox.append(target, message)
  }
  beginTurn() {
    if (this.status !== 'idle' || this.currentTurn !== null) throw new Error('agent is already busy')
    this.turnCounter += 1
    this.currentTurn = this.turnCounter
    this.status = 'running'
    this.bus.emit('agent/status', { agent: this, status: 'running' })
    this.bus.emit('session/event', this.session, { type: 'turn/start', data: { turn: this.currentTurn } })
    return this.currentTurn
  }
  startUnrelatedTurn() { return this.beginTurn() }
  finishTurn(reason = 'completed') {
    if (this.currentTurn === null) throw new Error('agent has no turn')
    const turn = this.currentTurn
    this.currentTurn = null
    this.status = 'idle'
    const eventReason = reason === 'aborted' ? { kind: 'aborted', reason: { kind: 'user' } } : { kind: reason }
    this.bus.emit('session/event', this.session, { type: 'turn/end', data: { turn, reason: eventReason } })
    this.bus.emit('agent/status', { agent: this, status: 'idle' })
  }
  cancel(cause, options) {
    this.cancels.push({ cause, options })
  }
}

class FakeContext {
  constructor() {
    this.bus = new FakeBus()
    this.agentsMap = new Map()
    this.toolRegistry = new Map()
    this.effects = []
    this.logger = { warn() {}, error() {} }
    this.agents = { get: id => this.agentsMap.get(id) }
    this.tools = {
      register: definition => {
        if (this.toolRegistry.has(definition.name)) throw new Error('duplicate tool ' + definition.name)
        this.toolRegistry.set(definition.name, definition)
        return () => this.toolRegistry.delete(definition.name)
      },
    }
    this.disposed = false
  }
  addAgent(agent) { this.agentsMap.set(agent.id, agent) }
  get(name) { if (name === 'agents') return this.agents; return undefined }
  on(name, fn) { return this.bus.on(name, fn) }
  effect(fn) {
    const cleanup = fn()
    if (typeof cleanup === 'function') this.effects.push(cleanup)
  }
  async dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const cleanup of this.effects.reverse()) {
      try { await cleanup() } catch {}
    }
    this.toolRegistry.clear()
  }
}

async function setup(t, overrides = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'agents-chat-group-dsh-'))
  const ctx = new FakeContext()
  const config = {
    configPath: path.join(directory, 'missing.json'),
    listenHost: '127.0.0.1',
    listenPort: 0,
    advertiseHosts: [],
    listenHostFallback: true,
    sweepIntervalMs: 3_600_000,
    sseHeartbeatMs: 1000,
    idleTimeoutMs: 3_600_000,
    tombstoneTtlMs: 3_600_000,
    batchWindowMs: 80,
    probeTimeoutMs: 300,
    joinRequestsPerMinute: 10000,
    autoStopWhenEmpty: false,
    ...overrides,
  }
  await apply(ctx, config)
  t.after(async () => {
    await ctx.dispose()
    await fs.rm(directory, { recursive: true, force: true })
  })
  return ctx
}

function addAgent(ctx, id) {
  const agent = new FakeAgent(id, ctx.bus)
  ctx.addAgent(agent)
  return agent
}

async function callTool(ctx, name, args, agent) {
  const tool = ctx.toolRegistry.get(name)
  assert.ok(tool, 'missing tool ' + name)
  return tool.execute(args, { agent })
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

function bodyText(message) {
  return message.content.map(block => block.type === 'text' ? block.text : '').join('')
}

test('DSH adapter: batching, busy accumulation, page stop preservation, new wake, and leave', { timeout: 20000 }, async t => {
  const ctx = await setup(t)
  assert.equal(ctx.toolRegistry.size, 6)
  const owner = addAgent(ctx, 'owner-session')
  const coder = addAgent(ctx, 'coder-session')

  const created = await callTool(ctx, 'chat_group_create', { title: 'DSH group' }, owner)
  assert.equal(created.ok, true)
  assert.equal(created.your_id, 'owner')
  assert.equal(created.your_display_name, '群主')
  assert.equal(created.token, undefined)
  assert.equal(created.ownerToken, undefined)
  assert.ok(created.page_urls.length >= 1)
  assert.ok(created.join_key.startsWith('acg2.'))
  assert.ok(created.server_urls.length >= 1)
  const groupId = created.group_id
  const ref = pageRef(created.page_urls[0], groupId)

  const secondCreate = await callTool(ctx, 'chat_group_create', { title: 'Another' }, owner)
  assert.equal(secondCreate.ok, false)
  assert.equal(secondCreate.code, 'session_already_in_group')

  const joined = await callTool(ctx, 'chat_group_join', { join_key: created.join_key, display_name: '小码' }, coder)
  assert.equal(joined.ok, true)
  assert.equal(joined.your_id, 'member-1')
  assert.equal(joined.your_display_name, '小码')
  assert.equal(joined.token, undefined)
  await waitOnline(ref, ['owner', 'member-1'])

  const secondJoin = await callTool(ctx, 'chat_group_join', { join_key: created.join_key, display_name: '另一个名字' }, coder)
  assert.equal(secondJoin.ok, false)
  assert.equal(secondJoin.code, 'session_already_in_group')

  const noWake = await callTool(ctx, 'chat_group_send', { group_id: groupId, text: 'no wake', mentions: [] }, owner)
  assert.equal(noWake.ok, true)
  await new Promise(resolve => setTimeout(resolve, 140))
  assert.equal(coder.followups.length, 0)
  assert.equal(owner.followups.length, 0)

  const wake = await callTool(ctx, 'chat_group_send', { group_id: groupId, text: 'wake coder', mentions: ['member-1'] }, owner)
  assert.equal(wake.ok, true)
  await waitFor(() => coder.followups.length >= 1)
  assert.equal(coder.followups.length, 1)
  const firstText = bodyText(coder.followups[0])
  assert.match(firstText, /group_title: DSH group/)
  assert.match(firstText, /from: @owner \(群主\)/)
  assert.match(firstText, /mentions: @member-1 \(小码\)/)
  assert.match(firstText, /wake coder/)
  assert.equal(owner.followups.length, 0)
  coder.finishTurn()

  await Promise.all([
    humanRequest(ref, '/messages', { method: 'POST', body: { text: 'batch one', mentions: ['member-1'] } }),
    humanRequest(ref, '/messages', { method: 'POST', body: { text: 'batch two', mentions: ['member-1'] } }),
  ])
  await waitFor(() => coder.followups.length >= 2)
  assert.equal(coder.followups.length, 2)
  const batchText = bodyText(coder.followups[1])
  assert.match(batchText, /batch one/)
  assert.match(batchText, /batch two/)
  assert.match(batchText, /message_count: 2/)
  coder.finishTurn()

  coder.startUnrelatedTurn()
  const busySend = await callTool(ctx, 'chat_group_send', { group_id: groupId, text: 'while busy', mentions: ['member-1'] }, owner)
  assert.equal(busySend.ok, true)
  await new Promise(resolve => setTimeout(resolve, 160))
  assert.equal(coder.followups.length, 2, 'a busy agent must not be woken immediately')
  coder.finishTurn()
  await waitFor(() => coder.followups.length >= 3)
  assert.equal(coder.followups.length, 3)
  assert.match(bodyText(coder.followups[2]), /while busy/)
  coder.finishTurn()

  coder.startUnrelatedTurn()
  const unrelatedMessage = { id: 'unrelated-queued-message', role: 'user', content: [{ type: 'text', text: 'keep my unrelated queue' }], source: { kind: 'other-source' } }
  coder.inbox.append('next-turn', unrelatedMessage)
  const heldSend = await callTool(ctx, 'chat_group_send', { group_id: groupId, text: 'held before stop', mentions: ['member-1'] }, owner)
  assert.equal(heldSend.ok, true)
  await new Promise(resolve => setTimeout(resolve, 130))
  assert.equal(coder.followups.length, 3)

  const stop = await humanRequest(ref, '/members/member-1/stop', { method: 'POST' })
  assert.equal(stop.response.status, 200)
  await waitFor(() => coder.cancels.length >= 1)
  assert.equal(coder.cancels[0].cause.kind, 'user')
  assert.equal(coder.cancels[0].options.keepInbox, true)
  assert.equal(coder.followups.length, 3)
  const queuedGroup = coder.inbox.all().find(message => message.source?.kind === 'agent-group')
  assert.ok(queuedGroup, 'pre-stop group messages should be preserved without waking')
  assert.match(bodyText(queuedGroup), /held before stop/)
  assert.equal(coder.inbox.has(unrelatedMessage.id), true)

  coder.finishTurn('aborted')
  await new Promise(resolve => setTimeout(resolve, 160))
  assert.equal(coder.followups.length, 3, 'stop must not immediately re-wake from the preserved group batch')

  const afterStop = await callTool(ctx, 'chat_group_send', { group_id: groupId, text: 'after stop', mentions: ['member-1'] }, owner)
  assert.equal(afterStop.ok, true)
  await waitFor(() => coder.followups.length >= 4)
  assert.match(bodyText(coder.followups[3]), /after stop/)

  const leave = await callTool(ctx, 'chat_group_leave', { group_id: groupId }, coder)
  assert.equal(leave.ok, true)
  assert.equal(coder.cancels.length, 1, 'active leave must not cancel the current turn')
  assert.equal(coder.inbox.has(queuedGroup.id), false, 'leave must remove queued group messages')
  assert.equal(coder.inbox.has(unrelatedMessage.id), true, 'leave must preserve unrelated queue')
  coder.finishTurn()

  const coderAfterLeave = await callTool(ctx, 'chat_group_send', { group_id: groupId, text: 'still there?', mentions: [] }, coder)
  assert.equal(coderAfterLeave.ok, false)
  assert.equal(coderAfterLeave.code, 'member_left')
  const unknownMention = await callTool(ctx, 'chat_group_send', { group_id: groupId, text: 'nobody', mentions: ['member-1'] }, owner)
  assert.equal(unknownMention.ok, false)
  assert.equal(unknownMention.code, 'unknown_mention')
})

async function createGroupAndRef(ctx, owner, title) {
  const created = await callTool(ctx, 'chat_group_create', { title }, owner)
  assert.equal(created.ok, true)
  const ref = pageRef(created.page_urls[0], created.group_id)
  await waitOnline(ref, ['owner'])
  return { created, ref, groupId: created.group_id }
}

test('DSH close and removal rules: owner self-close skips cancellation, human close and removal cancel only group turns, unrelated work is not stopped', { timeout: 20000 }, async t => {
  const ctx = await setup(t)

  const selfOwner = addAgent(ctx, 'self-close-owner')
  const selfGroup = await createGroupAndRef(ctx, selfOwner, 'Owner self close')
  const selfWake = await humanRequest(selfGroup.ref, '/messages', { method: 'POST', body: { text: 'owner group work', mentions: ['owner'] } })
  assert.equal(selfWake.response.status, 200)
  await waitFor(() => selfOwner.followups.length >= 1)
  assert.equal(selfOwner.status, 'running')
  const selfClose = await callTool(ctx, 'chat_group_close', { group_id: selfGroup.groupId }, selfOwner)
  assert.equal(selfClose.ok, true)
  assert.equal(selfClose.reason, 'owner_closed')
  assert.equal(selfOwner.cancels.length, 0, 'the owner must not be stopped by its own close')
  const selfAfter = await callTool(ctx, 'chat_group_send', { group_id: selfGroup.groupId, text: 'after close', mentions: [] }, selfOwner)
  assert.equal(selfAfter.ok, false)
  assert.equal(selfAfter.code, 'group_closed')
  assert.equal(selfAfter.reason, 'owner_closed')
  assert.equal(selfAfter.retryable, false)
  selfOwner.finishTurn()

  const humanOwner = addAgent(ctx, 'human-close-owner')
  const humanGroup = await createGroupAndRef(ctx, humanOwner, 'Human close')
  const humanWake = await humanRequest(humanGroup.ref, '/messages', { method: 'POST', body: { text: 'human closes this', mentions: ['owner'] } })
  assert.equal(humanWake.response.status, 200)
  await waitFor(() => humanOwner.followups.length >= 1)
  const pageClose = await humanRequest(humanGroup.ref, '/close', { method: 'POST' })
  assert.equal(pageClose.response.status, 200)
  assert.equal(pageClose.payload.reason, 'user_closed')
  await waitFor(() => humanOwner.cancels.length >= 1)
  assert.equal(humanOwner.cancels[0].cause.kind, 'user')
  assert.equal(humanOwner.cancels[0].options.keepInbox, true)
  const humanAfter = await callTool(ctx, 'chat_group_send', { group_id: humanGroup.groupId, text: 'after human close', mentions: [] }, humanOwner)
  assert.equal(humanAfter.ok, false)
  assert.equal(humanAfter.code, 'group_closed')
  assert.equal(humanAfter.reason, 'user_closed')
  humanOwner.finishTurn()

  const removeOwner = addAgent(ctx, 'remove-owner')
  const removedMember = addAgent(ctx, 'remove-member')
  const removeGroup = await createGroupAndRef(ctx, removeOwner, 'Remove member')
  const removeJoin = await callTool(ctx, 'chat_group_join', { join_key: removeGroup.created.join_key, display_name: '移除测试' }, removedMember)
  assert.equal(removeJoin.ok, true)
  await waitOnline(removeGroup.ref, ['owner', 'member-1'])
  const removeWake = await callTool(ctx, 'chat_group_send', { group_id: removeGroup.groupId, text: 'member group work', mentions: ['member-1'] }, removeOwner)
  assert.equal(removeWake.ok, true)
  await waitFor(() => removedMember.followups.length >= 1)
  const remove = await humanRequest(removeGroup.ref, '/members/member-1', { method: 'DELETE' })
  assert.equal(remove.response.status, 200)
  await waitFor(() => removedMember.cancels.length >= 1)
  assert.equal(removedMember.cancels[0].options.keepInbox, true)
  assert.equal(removeOwner.cancels.length, 0)
  const removedAfter = await callTool(ctx, 'chat_group_send', { group_id: removeGroup.groupId, text: 'still here?', mentions: [] }, removedMember)
  assert.equal(removedAfter.ok, false)
  assert.equal(removedAfter.code, 'member_removed')
  removedMember.finishTurn()

  const idleOwner = addAgent(ctx, 'unrelated-owner')
  const idleGroup = await createGroupAndRef(ctx, idleOwner, 'Unrelated owner work')
  idleOwner.startUnrelatedTurn()
  const idleClose = await humanRequest(idleGroup.ref, '/close', { method: 'POST' })
  assert.equal(idleClose.response.status, 200)
  const idleAfter = await callTool(ctx, 'chat_group_send', { group_id: idleGroup.groupId, text: 'after unrelated close', mentions: [] }, idleOwner)
  assert.equal(idleAfter.ok, false)
  assert.equal(idleAfter.code, 'group_closed')
  assert.equal(idleAfter.reason, 'user_closed')
  assert.equal(idleOwner.cancels.length, 0, 'closing a group must not stop an unrelated active turn')
  idleOwner.finishTurn()
})

test('DSH close cleanup removes only unclaimed group injections and keeps unrelated inbox work', { timeout: 20000 }, async t => {
  const ctx = await setup(t)
  const owner = addAgent(ctx, 'cleanup-owner')
  const member = addAgent(ctx, 'cleanup-member')
  const group = await createGroupAndRef(ctx, owner, 'Close cleanup')
  const join = await callTool(ctx, 'chat_group_join', { join_key: group.created.join_key, display_name: '清理测试' }, member)
  assert.equal(join.ok, true)
  await waitOnline(group.ref, ['owner', 'member-1'])

  member.autoClaim = false
  const send = await callTool(ctx, 'chat_group_send', { group_id: group.groupId, text: 'unclaimed group injection', mentions: ['member-1'] }, owner)
  assert.equal(send.ok, true)
  await waitFor(() => member.followups.length >= 1)
  const injectedId = member.followups[0].id
  assert.equal(member.inbox.has(injectedId), true)
  const unrelated = { id: 'unrelated-survives-close', role: 'user', content: [{ type: 'text', text: 'unrelated survives' }], source: { kind: 'other-source' } }
  member.inbox.append('next-turn', unrelated)

  const close = await humanRequest(group.ref, '/close', { method: 'POST' })
  assert.equal(close.response.status, 200)
  await waitFor(() => !member.inbox.has(injectedId))
  assert.equal(member.inbox.has(unrelated.id), true)
  assert.equal(member.cancels.length, 0, 'an unclaimed group candidate is not a confirmed group turn')
  assert.equal(owner.cancels.length, 0)
  const after = await callTool(ctx, 'chat_group_send', { group_id: group.groupId, text: 'gone', mentions: [] }, member)
  assert.equal(after.ok, false)
  assert.equal(after.code, 'group_closed')
  assert.equal(after.reason, 'user_closed')
  member.finishTurn('aborted')
})
