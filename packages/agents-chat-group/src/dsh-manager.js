import { randomUUID } from 'node:crypto'
import { GroupHost } from './core/group-host.js'
import { GroupClient, joinViaJoinKey } from './core/group-client.js'
import { buildWakeEnvelope, closedMessage } from './core/protocol.js'
import { GroupError, groupError, errorText } from './core/util.js'

const SOURCE_KIND = 'agent-group'
const HISTORY_DEFAULT = 50
const HISTORY_MAX = 200
const MAX_ENDED_PER_SESSION = 40

function fallbackUserMessage(text) {
  const content = Object.freeze([Object.freeze({ type: 'text', text })])
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content,
    source: Object.freeze({ kind: SOURCE_KIND, form: 'relay' }),
  })
}

function endedInfo(code, groupId, input = {}) {
  switch (code) {
    case 'group_closed':
      return {
        code,
        status: 410,
        message: closedMessage(),
        extra: {
          groupId,
          reason: input.reason,
          closedAt: input.closedAt,
          retryable: false,
        },
      }
    case 'member_removed':
      return { code, status: 403, message: 'This session was removed from the temporary group.', extra: { groupId } }
    case 'member_left':
      return { code, status: 403, message: 'This session already left the temporary group.', extra: { groupId } }
    case 'group_unknown':
      return { code, status: 404, message: 'The temporary group does not exist, or this session never joined it.', extra: { groupId } }
    case 'unauthorized':
      return { code, status: 401, message: 'This session no longer has access to the temporary group.', extra: { groupId } }
    default:
      return { code: code || 'group_closed', status: 410, message: 'The temporary group binding ended.', extra: { groupId } }
  }
}

export class DshGroupManager {
  constructor(input = {}) {
    if (!input.ctx) throw new Error('agents-chat-group: DSH manager requires ctx')
    if (!input.config) throw new Error('agents-chat-group: DSH manager requires config')
    this.ctx = input.ctx
    this.config = input.config
    this.logger = input.logger || console
    this.host = input.host || new GroupHost({ config: this.config, logger: this.logger })
    this.fetchImpl = input.fetchImpl || globalThis.fetch
    this.createUserMessage = input.createUserMessage
    this.active = new Map()
    this.reserved = new Set()
    this.endedBySession = new Map()
    this.disposed = false
  }

  warn(message) {
    try {
      const logger = this.logger
      const write = logger && typeof logger.warn === 'function' ? logger.warn : console.warn
      write.call(logger, '[agents-chat-group] ' + message)
    } catch {}
  }

  error(message, error) {
    try {
      const logger = this.logger
      const write = logger && typeof logger.error === 'function' ? logger.error : console.error
      write.call(logger, '[agents-chat-group] ' + message, error)
    } catch {}
  }

  liveAgent(sessionId) {
    try {
      const agents = this.ctx.agents || (typeof this.ctx.get === 'function' ? this.ctx.get('agents') : undefined)
      if (agents && typeof agents.get === 'function') {
        const agent = agents.get(sessionId)
        if (agent) return agent
      }
    } catch {}
    return undefined
  }

  async resolveAgent(sessionId) {
    const live = this.liveAgent(sessionId)
    if (live) return live
    try {
      const controller = typeof this.ctx.get === 'function' ? this.ctx.get('sessionController') : undefined
      if (!controller || typeof controller.resolveAgent !== 'function') return undefined
      const resolved = await controller.resolveAgent(sessionId)
      if (resolved && resolved.agent) return resolved.agent
      if (resolved && resolved.id) return resolved
    } catch {}
    return undefined
  }

  endedMarker(sessionId, groupId) {
    const entries = this.endedBySession.get(sessionId)
    return entries ? entries.get(groupId) : undefined
  }

  recordEnded(sessionId, groupId, marker) {
    let entries = this.endedBySession.get(sessionId)
    if (!entries) {
      entries = new Map()
      this.endedBySession.set(sessionId, entries)
    }
    entries.set(groupId, marker)
    while (entries.size > MAX_ENDED_PER_SESSION) entries.delete(entries.keys().next().value)
  }

  throwMarker(marker) {
    throw new GroupError(marker.code, marker.message, { status: marker.status, extra: marker.extra })
  }

  missingGroupError(groupId) {
    const marker = endedInfo('group_unknown', groupId)
    this.throwMarker(marker)
  }

  assertCanJoin(sessionId) {
    if (this.disposed) throw groupError('plugin_disposed', 'The agents-chat-group plugin is disposed.', 503)
    if (this.active.has(sessionId) || this.reserved.has(sessionId)) {
      throw groupError('session_already_in_group', 'This session is already in a temporary group; leave it or close it before joining another.', 409)
    }
  }

  activeMembership(sessionId, groupId) {
    const membership = this.active.get(sessionId)
    if (membership && membership.groupId === groupId) return membership
    if (membership) {
      const marker = this.endedMarker(sessionId, groupId)
      if (marker) this.throwMarker(marker)
      this.missingGroupError(groupId)
    }
    const marker = this.endedMarker(sessionId, groupId)
    if (marker) this.throwMarker(marker)
    this.missingGroupError(groupId)
  }

  ownerMembership(sessionId, groupId) {
    const membership = this.activeMembership(sessionId, groupId)
    if (membership.role !== 'owner') {
      throw groupError('forbidden', 'Only the group owner session can perform that action.', 403)
    }
    return membership
  }

  makeMessage(text) {
    if (typeof this.createUserMessage === 'function') {
      try {
        const message = this.createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: SOURCE_KIND, form: 'relay' },
        })
        if (message && typeof message.id === 'string') return message
      } catch (error) {
        this.warn('createUserMessage failed; using a fallback user message: ' + errorText(error))
      }
    }
    return fallbackUserMessage(text)
  }

  buildMessage(membership, messages) {
    const text = buildWakeEnvelope({
      group: { id: membership.groupId, title: membership.title },
      messages,
    })
    return this.makeMessage(text)
  }

  startMembership(input) {
    const membership = {
      sessionId: input.sessionId,
      groupId: input.groupId,
      title: input.title,
      handle: input.handle,
      displayName: input.displayName,
      role: input.role,
      ownerToken: input.ownerToken,
      pageUrls: input.pageUrls || [],
      hostOwned: input.hostOwned === true,
      client: null,
      pending: [],
      flushTimer: null,
      flushing: false,
      injections: new Map(),
      rehandling: new Set(),
      activeTurns: new Set(),
      currentTurn: null,
      skipAbortPreserveTurn: null,
      ended: false,
    }
    const client = new GroupClient({
      groupId: input.groupId,
      title: input.title,
      handle: input.handle,
      role: input.role,
      token: input.token,
      baseUrl: input.baseUrl,
      latestSeq: input.latestSeq,
      fetchImpl: this.fetchImpl,
      logger: this.logger,
      onMessage: message => this.onClientMessage(membership, message),
      onControl: control => this.onClientControl(membership, control),
      onTerminal: terminal => this.onClientTerminal(membership, terminal),
    })
    membership.client = client
    this.active.set(membership.sessionId, membership)
    client.start()
    return membership
  }

  async createGroup(sessionId, title, displayName) {
    this.assertCanJoin(sessionId)
    this.reserved.add(sessionId)
    let created
    let membership
    try {
      created = await this.host.createGroup({ title, ownerSessionId: sessionId, ownerDisplayName: displayName })
      if (this.disposed) throw groupError('plugin_disposed', 'The agents-chat-group plugin is disposed.', 503)
      membership = this.startMembership({
        sessionId,
        groupId: created.group.id,
        title: created.group.title,
        handle: created.member.id,
        displayName: created.member.displayName,
        role: 'owner',
        token: created.token,
        baseUrl: created.localBaseUrl,
        latestSeq: created.latestSeq,
        ownerToken: created.ownerToken,
        pageUrls: created.pageUrls,
        hostOwned: true,
      })
      return {
        ok: true,
        group_id: created.group.id,
        title: created.group.title,
        your_id: created.member.id,
        your_display_name: created.member.displayName,
        role: 'owner',
        page_urls: [...created.pageUrls],
        server_urls: [...created.serverUrls],
        join_key: created.joinKey,
        members: created.group.members,
      }
    } catch (error) {
      if (!membership && created) {
        try { this.host.closeOwnedGroup(created.group.id, sessionId) } catch {}
      }
      throw error
    } finally {
      this.reserved.delete(sessionId)
    }
  }

  async join(sessionId, joinKey, displayName) {
    this.assertCanJoin(sessionId)
    this.reserved.add(sessionId)
    let joined
    let membership
    try {
      joined = await joinViaJoinKey({
        joinKey,
        displayName,
        fetchImpl: this.fetchImpl,
        probeTimeoutMs: this.config.probeTimeoutMs,
        logger: this.logger,
      })
      if (this.disposed) throw groupError('plugin_disposed', 'The agents-chat-group plugin is disposed.', 503)
      membership = this.startMembership({
        sessionId,
        groupId: joined.group.id,
        title: joined.group.title,
        handle: joined.member.id,
        displayName: joined.member.displayName,
        role: 'member',
        token: joined.token,
        baseUrl: joined.baseUrl,
        latestSeq: joined.latestSeq,
        hostOwned: false,
      })
      return {
        ok: true,
        group_id: joined.group.id,
        title: joined.group.title,
        your_id: joined.member.id,
        your_display_name: joined.member.displayName,
        role: 'member',
        members: joined.group.members,
        history: joined.history,
      }
    } finally {
      this.reserved.delete(sessionId)
    }
  }

  async send(sessionId, groupId, text, mentions = []) {
    const membership = this.activeMembership(sessionId, groupId)
    try {
      const result = await membership.client.send(text, mentions)
      return {
        ok: true,
        group_id: groupId,
        message_id: result.message && result.message.id,
        seq: result.message && result.message.seq,
        notifications: Array.isArray(result.notifications) ? result.notifications : [],
        warnings: Array.isArray(result.warnings) ? result.warnings : [],
      }
    } catch (error) {
      this.endFromError(membership, error)
      throw error
    }
  }

  async history(sessionId, groupId, limit) {
    const membership = this.activeMembership(sessionId, groupId)
    let effective = HISTORY_DEFAULT
    if (limit !== undefined && limit !== null) {
      if (!Number.isInteger(limit) || limit < 1) throw groupError('invalid_limit', 'limit must be an integer from 1 to 200', 400)
      effective = Math.min(limit, HISTORY_MAX)
    }
    try {
      const result = await membership.client.history(effective)
      return {
        ok: true,
        group_id: groupId,
        messages: result.messages,
        latest_seq: result.latestSeq,
        members: result.members,
      }
    } catch (error) {
      this.endFromError(membership, error)
      throw error
    }
  }

  async leave(sessionId, groupId) {
    const membership = this.activeMembership(sessionId, groupId)
    if (membership.role === 'owner') {
      throw groupError('owner_cannot_leave', 'The group owner must close the group instead of leaving.', 409)
    }
    try {
      await membership.client.leave()
    } catch (error) {
      this.endFromError(membership, error)
      throw error
    }
    this.endMembership(membership, { code: 'member_left', cancel: false })
    return { ok: true, group_id: groupId }
  }

  close(sessionId, groupId) {
    const membership = this.ownerMembership(sessionId, groupId)
    try {
      const result = this.host.closeOwnedGroup(groupId, sessionId)
      this.endMembership(membership, {
        code: 'group_closed',
        reason: result.reason,
        closedAt: result.closedAt,
        cancel: false,
      })
      return { ok: true, group_id: groupId, reason: result.reason, closed_at: result.closedAt }
    } catch (error) {
      this.endFromError(membership, error)
      throw error
    }
  }

  endFromError(membership, error) {
    if (!(error instanceof GroupError) || membership.ended) return
    if (error.code === 'group_closed') {
      this.endMembership(membership, {
        code: 'group_closed',
        reason: error.extra?.reason,
        closedAt: error.extra?.closedAt,
        cancel: false,
      })
    } else if (error.code === 'member_removed' || error.code === 'member_left') {
      this.endMembership(membership, { code: error.code, cancel: false })
    } else if (error.code === 'group_unknown') {
      this.endMembership(membership, { code: 'group_unknown', cancel: false })
    } else if (error.code === 'unauthorized') {
      this.endMembership(membership, { code: 'unauthorized', cancel: false })
    }
  }

  endMembership(membership, input = {}) {
    if (!membership || membership.ended) return
    const agent = this.liveAgent(membership.sessionId)
    const currentTurn = membership.currentTurn
    const isGroupTurn = currentTurn !== null && membership.activeTurns.has(currentTurn)
    membership.ended = true
    this.clearFlushTimer(membership)
    membership.pending.splice(0)
    this.active.delete(membership.sessionId)
    const marker = endedInfo(input.code || 'group_closed', membership.groupId, input)
    this.recordEnded(membership.sessionId, membership.groupId, marker)
    try { membership.client.stop() } catch {}
    if (agent) {
      for (const record of [...membership.injections.values()]) {
        if (record.turn !== null) continue
        try { agent.inbox?.remove?.(record.message.id) } catch {}
      }
      if (input.cancel === true && isGroupTurn && agent.status === 'running') {
        try {
          agent.cancel({ kind: 'user' }, { keepInbox: true })
        } catch (error) {
          this.error('could not cancel a group-triggered turn:', error)
        }
      }
    }
    membership.injections.clear()
    membership.activeTurns.clear()
    membership.currentTurn = null
    membership.skipAbortPreserveTurn = null
    membership.rehandling.clear()
  }

  onClientMessage(membership, message) {
    if (membership.ended) return
    if (!message || !Array.isArray(message.wakes) || !message.wakes.includes(membership.handle)) return
    membership.pending.push(message)
    this.scheduleFlush(membership)
  }

  onClientControl(membership, control) {
    if (membership.ended || !control) return
    if (control.type === 'member_stop') {
      if (control.handle === membership.handle) this.humanStop(membership)
      return
    }
    if (control.type === 'member_removed') {
      if (control.handle === membership.handle) this.endMembership(membership, { code: 'member_removed', cancel: true })
      return
    }
    if (control.type === 'member_left') {
      if (control.handle === membership.handle) this.endMembership(membership, { code: 'member_left', cancel: false })
      return
    }
    if (control.type === 'group_closed') {
      const skipOwner = membership.role === 'owner' && control.reason === 'owner_closed'
      this.endMembership(membership, {
        code: 'group_closed',
        reason: control.reason,
        closedAt: control.closedAt,
        cancel: !skipOwner,
      })
    }
  }

  onClientTerminal(membership, terminal) {
    if (membership.ended || !terminal) return
    if (terminal.code === 'group_closed') {
      this.endMembership(membership, {
        code: 'group_closed',
        reason: terminal.reason,
        closedAt: terminal.closedAt,
        cancel: false,
      })
    } else if (terminal.code === 'member_removed' || terminal.code === 'member_left') {
      this.endMembership(membership, { code: terminal.code, cancel: false })
    } else if (terminal.code === 'group_unknown') {
      this.endMembership(membership, { code: 'group_unknown', cancel: false })
    } else if (terminal.code === 'unauthorized') {
      this.endMembership(membership, { code: 'unauthorized', cancel: false })
    }
  }

  scheduleFlush(membership) {
    if (membership.ended || membership.flushTimer || membership.flushing) return
    membership.flushTimer = setTimeout(() => {
      membership.flushTimer = null
      void this.flush(membership)
    }, this.config.batchWindowMs)
    membership.flushTimer.unref?.()
  }

  clearFlushTimer(membership) {
    if (!membership.flushTimer) return
    clearTimeout(membership.flushTimer)
    membership.flushTimer = null
  }

  async flush(membership) {
    if (membership.ended || membership.flushing || membership.pending.length === 0) return
    membership.flushing = true
    let agent
    try {
      agent = await this.resolveAgent(membership.sessionId)
      if (!agent || agent.status !== 'idle') return
      if (membership.ended || this.active.get(membership.sessionId) !== membership) return
      if (membership.pending.length === 0) return
      const batch = membership.pending.splice(0)
      const message = this.buildMessage(membership, batch)
      const record = { message, turn: null }
      membership.injections.set(message.id, record)
      try {
        agent.followup(message)
      } catch (error) {
        membership.injections.delete(message.id)
        membership.pending = batch.concat(membership.pending)
        this.warn('could not inject a group batch: ' + errorText(error))
      }
    } catch (error) {
      this.warn('could not resolve the agent for a group batch: ' + errorText(error))
    } finally {
      membership.flushing = false
      if (!membership.ended && membership.pending.length > 0 && !membership.flushTimer && agent && agent.status === 'idle') {
        this.scheduleFlush(membership)
      }
    }
  }

  preserveHeld(membership, agent) {
    if (membership.ended || membership.pending.length === 0) return
    this.clearFlushTimer(membership)
    const batch = membership.pending.splice(0)
    const message = this.buildMessage(membership, batch)
    const record = { message, turn: null }
    membership.injections.set(message.id, record)
    try {
      agent.send(message, 'next-turn', false)
    } catch (error) {
      membership.injections.delete(message.id)
      membership.pending = batch.concat(membership.pending)
      this.warn('could not preserve queued group messages: ' + errorText(error))
    }
  }

  requeueUnclaimed(membership, agent) {
    for (const [id, record] of [...membership.injections.entries()]) {
      if (record.turn !== null) continue
      if (!agent.inbox || typeof agent.inbox.remove !== 'function') continue
      let removed = false
      membership.rehandling.add(id)
      try {
        removed = agent.inbox.remove(id)
      } catch {}
      finally {
        membership.rehandling.delete(id)
      }
      if (!removed) continue
      try {
        agent.send(record.message, 'next-turn', false)
      } catch (error) {
        this.warn('could not requeue a group injection without wakeup: ' + errorText(error))
      }
    }
  }

  preserveAfterStop(membership) {
    if (membership.ended) return
    const agent = this.liveAgent(membership.sessionId)
    if (!agent) return
    this.requeueUnclaimed(membership, agent)
    this.preserveHeld(membership, agent)
  }

  humanStop(membership) {
    if (membership.ended) return
    const agent = this.liveAgent(membership.sessionId)
    if (!agent) return
    this.requeueUnclaimed(membership, agent)
    this.preserveHeld(membership, agent)
    membership.skipAbortPreserveTurn = membership.currentTurn
    try {
      agent.cancel({ kind: 'user' }, { keepInbox: true })
    } catch (error) {
      this.error('could not cancel the session for a human stop:', error)
    }
  }

  onAgentStatus(agent, status) {
    if (!agent || status !== 'idle') return
    const membership = this.active.get(agent.id)
    if (!membership || membership.ended) return
    this.scheduleFlush(membership)
  }

  onInboxClaimed(agent, message, turn) {
    if (!agent || !message) return
    const membership = this.active.get(agent.id)
    if (!membership || membership.ended) return
    const record = membership.injections.get(message.id)
    if (!record) return
    record.turn = turn
    membership.activeTurns.add(turn)
    membership.currentTurn = turn
  }

  onInboxDiscarded(agent, message) {
    if (!agent || !message) return
    const membership = this.active.get(agent.id)
    if (!membership || membership.ended) return
    if (membership.rehandling.has(message.id)) return
    membership.injections.delete(message.id)
  }

  onSessionEvent(session, event) {
    if (!session || !event) return
    const membership = this.active.get(session.id)
    if (!membership || membership.ended) return
    if (event.type === 'turn/start') {
      const turn = event.data?.turn
      if (turn !== undefined) membership.currentTurn = turn
      return
    }
    if (event.type !== 'turn/end') return
    const turn = event.data?.turn
    const reason = event.data?.reason
    if (membership.currentTurn === turn) membership.currentTurn = null
    if (turn !== undefined) membership.activeTurns.delete(turn)
    for (const [id, record] of [...membership.injections.entries()]) {
      if (record.turn === turn) membership.injections.delete(id)
    }
    const suppressed = membership.skipAbortPreserveTurn === turn
    if (suppressed) membership.skipAbortPreserveTurn = null
    if (reason?.kind === 'aborted' && !suppressed) {
      this.preserveAfterStop(membership)
    }
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const membership of this.active.values()) {
      membership.ended = true
      this.clearFlushTimer(membership)
      membership.pending.splice(0)
      const agent = this.liveAgent(membership.sessionId)
      if (agent) {
        for (const record of membership.injections.values()) {
          if (record.turn !== null) continue
          try { agent.inbox?.remove?.(record.message.id) } catch {}
        }
      }
      try { membership.client.stop() } catch {}
      membership.injections.clear()
      membership.activeTurns.clear()
    }
    this.active.clear()
    this.reserved.clear()
    this.endedBySession.clear()
    try { await this.host.dispose() } catch (error) {
      this.error('could not dispose the group host:', error)
    }
  }
}
