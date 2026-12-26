import { randomUUID } from 'node:crypto'
import { GroupHost } from './core/group-host.js'
import { GroupClient, joinViaJoinKey } from './core/group-client.js'
import { buildWakeEnvelope, closedMessage } from './core/protocol.js'
import { GroupError, groupError, errorText } from './core/util.js'

const HISTORY_DEFAULT = 50
const HISTORY_MAX = 200
const MAX_ENDED_PER_SESSION = 40
const SOURCE_KIND = 'agents-chat-group'
const EVENT_TYPES = [
  'session.status',
  'session.idle',
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.inbox.delivered',
  'session.inbox.cancelled',
]
function newMessageId() {
  return 'msg_acg_' + randomUUID().replace(/-/g, '')
}

function endInfo(code, groupId, input = {}) {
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

export class OpenCodeGroupManager {
  constructor(input = {}) {
    if (!input.ctx) throw new Error('agents-chat-group: OpenCode manager requires ctx')
    if (!input.config) throw new Error('agents-chat-group: OpenCode manager requires config')
    this.ctx = input.ctx
    this.config = input.config
    this.logger = input.logger || console
    this.host = input.host || new GroupHost({ config: this.config, logger: this.logger })
    this.fetchImpl = input.fetchImpl || globalThis.fetch
    this.inbox = input.inbox
    this.active = new Map()
    this.reserved = new Set()
    this.endedBySession = new Map()
    this.disposed = false
    this.eventController = null
    this.eventTask = null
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
    this.throwMarker(endInfo('group_unknown', groupId))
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
      status: 'busy',
      groupExecution: false,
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
      await this.endFromError(membership, error)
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
      await this.endFromError(membership, error)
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
      await this.endFromError(membership, error)
      throw error
    }
    await this.endMembership(membership, { code: 'member_left', cancel: false })
    return { ok: true, group_id: groupId }
  }

  async close(sessionId, groupId) {
    const membership = this.ownerMembership(sessionId, groupId)
    try {
      const result = this.host.closeOwnedGroup(groupId, sessionId)
      await this.endMembership(membership, {
        code: 'group_closed',
        reason: result.reason,
        closedAt: result.closedAt,
        cancel: false,
      })
      return { ok: true, group_id: groupId, reason: result.reason, closed_at: result.closedAt }
    } catch (error) {
      await this.endFromError(membership, error)
      throw error
    }
  }

  async endFromError(membership, error) {
    if (!(error instanceof GroupError) || membership.ended) return
    if (error.code === 'group_closed') {
      await this.endMembership(membership, {
        code: 'group_closed',
        reason: error.extra?.reason,
        closedAt: error.extra?.closedAt,
        cancel: false,
      })
    } else if (error.code === 'member_removed' || error.code === 'member_left') {
      await this.endMembership(membership, { code: error.code, cancel: false })
    } else if (error.code === 'group_unknown') {
      await this.endMembership(membership, { code: 'group_unknown', cancel: false })
    } else if (error.code === 'unauthorized') {
      await this.endMembership(membership, { code: 'unauthorized', cancel: false })
    }
  }

  async endMembership(membership, input = {}) {
    if (!membership || membership.ended) return
    const isGroupTurn = membership.groupExecution
    membership.ended = true
    this.clearFlushTimer(membership)
    membership.pending.splice(0)
    this.active.delete(membership.sessionId)
    const marker = endInfo(input.code || 'group_closed', membership.groupId, input)
    this.recordEnded(membership.sessionId, membership.groupId, marker)
    try { membership.client.stop() } catch {}
    try {
      await this.cancelGroupInboxItems(membership.sessionId, membership.groupId)
    } catch (error) {
      this.warn('could not clean queued OpenCode group messages: ' + errorText(error))
    }
    membership.groupExecution = false
    membership.injections.clear()
    if (input.cancel === true && isGroupTurn) {
      try {
        await this.ctx.session.interrupt({ sessionID: membership.sessionId, resume: false })
      } catch (error) {
        this.error('could not interrupt a group-triggered OpenCode execution:', error)
      }
    }
  }

  onClientMessage(membership, message) {
    if (membership.ended) return
    if (!message || !Array.isArray(message.wakes) || !message.wakes.includes(membership.handle)) return
    membership.pending.push(message)
    this.scheduleFlush(membership)
  }

  onClientControl(membership, control) {
    void this.handleControl(membership, control).catch(error => this.error('could not apply a group control:', error))
  }

  async handleControl(membership, control) {
    if (membership.ended || !control) return
    if (control.type === 'member_stop') {
      if (control.handle === membership.handle) await this.humanStop(membership)
      return
    }
    if (control.type === 'member_removed') {
      if (control.handle === membership.handle) await this.endMembership(membership, { code: 'member_removed', cancel: true })
      return
    }
    if (control.type === 'member_left') {
      if (control.handle === membership.handle) await this.endMembership(membership, { code: 'member_left', cancel: false })
      return
    }
    if (control.type === 'group_closed') {
      const skipOwner = membership.role === 'owner' && control.reason === 'owner_closed'
      await this.endMembership(membership, {
        code: 'group_closed',
        reason: control.reason,
        closedAt: control.closedAt,
        cancel: !skipOwner,
      })
    }
  }

  onClientTerminal(membership, terminal) {
    void this.handleTerminal(membership, terminal).catch(error => this.error('could not apply a group terminal status:', error))
  }

  async handleTerminal(membership, terminal) {
    if (membership.ended || !terminal) return
    if (terminal.code === 'group_closed') {
      await this.endMembership(membership, {
        code: 'group_closed',
        reason: terminal.reason,
        closedAt: terminal.closedAt,
        cancel: false,
      })
    } else if (terminal.code === 'member_removed' || terminal.code === 'member_left') {
      await this.endMembership(membership, { code: terminal.code, cancel: false })
    } else if (terminal.code === 'group_unknown') {
      await this.endMembership(membership, { code: 'group_unknown', cancel: false })
    } else if (terminal.code === 'unauthorized') {
      await this.endMembership(membership, { code: 'unauthorized', cancel: false })
    }
  }

  scheduleFlush(membership) {
    if (membership.ended || membership.flushTimer || membership.flushing) return
    if (membership.status !== 'idle' || membership.pending.length === 0) return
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

  buildText(membership, messages) {
    return buildWakeEnvelope({
      group: { id: membership.groupId, title: membership.title },
      messages,
    })
  }

  metadataFor(membership, messages) {
    return {
      agentsChatGroup: {
        version: 1,
        source: SOURCE_KIND,
        groupId: membership.groupId,
        groupTitle: membership.title,
        memberId: membership.handle,
        memberDisplayName: membership.displayName,
        messageIds: messages.map(message => message.id),
      },
    }
  }

  async flush(membership) {
    if (membership.ended || membership.flushing || membership.pending.length === 0 || membership.status !== 'idle') return
    membership.flushing = true
    let record
    let batch = []
    try {
      if (membership.ended) return
      batch = membership.pending.splice(0)
      if (batch.length === 0) return
      const id = newMessageId()
      record = { id, messageIds: batch.map(message => message.id), delivered: false }
      membership.injections.set(id, record)
      try {
        await this.ctx.session.synthetic({
          sessionID: membership.sessionId,
          id,
          text: this.buildText(membership, batch),
          description: 'Chat group @mention: ' + membership.title,
          metadata: this.metadataFor(membership, batch),
          delivery: 'queue',
          resume: true,
        })
      } catch (error) {
        membership.injections.delete(id)
        membership.pending = batch.concat(membership.pending)
        this.warn('could not inject a group batch: ' + errorText(error))
        return
      }
      if (membership.ended) {
        membership.injections.delete(id)
        try { await this.inbox?.cancel?.(membership.sessionId, id) } catch {}
        return
      }
      membership.status = 'busy'
      membership.groupExecution = true
    } finally {
      membership.flushing = false
      if (!membership.ended && membership.status === 'idle' && membership.pending.length > 0 && !membership.flushTimer) {
        this.scheduleFlush(membership)
      }
    }
  }

  async preserveHeld(membership) {
    if (membership.ended || membership.pending.length === 0) return
    this.clearFlushTimer(membership)
    const batch = membership.pending.splice(0)
    if (batch.length === 0) return
    const id = newMessageId()
    const record = { id, messageIds: batch.map(message => message.id), delivered: false }
    membership.injections.set(id, record)
    try {
      await this.ctx.session.synthetic({
        sessionID: membership.sessionId,
        id,
        text: this.buildText(membership, batch),
        description: 'Chat group @mention: ' + membership.title,
        metadata: this.metadataFor(membership, batch),
        delivery: 'queue',
        resume: false,
      })
    } catch (error) {
      membership.injections.delete(id)
      membership.pending = batch.concat(membership.pending)
      this.warn('could not preserve queued group messages: ' + errorText(error))
      return
    }
    if (membership.ended) {
      membership.injections.delete(id)
      try { await this.inbox?.cancel?.(membership.sessionId, id) } catch {}
    }
  }

  async humanStop(membership) {
    if (membership.ended) return
    await this.preserveHeld(membership)
    try {
      await this.ctx.session.interrupt({ sessionID: membership.sessionId, resume: true })
    } catch (error) {
      this.error('could not interrupt the OpenCode session for a human stop:', error)
    }
    membership.groupExecution = false
  }

  async cancelGroupInboxItems(sessionId, groupId) {
    if (!this.inbox || typeof this.inbox.list !== 'function' || typeof this.inbox.cancel !== 'function') return
    let items
    try {
      items = await this.inbox.list(sessionId)
    } catch (error) {
      this.warn('could not list the OpenCode inbox for group cleanup: ' + errorText(error))
      return
    }
    for (const item of Array.isArray(items) ? items : []) {
      if (!item || item.type !== 'synthetic' || typeof item.id !== 'string') continue
      const marker = item.payload?.metadata?.agentsChatGroup
      if (!marker || marker.source !== SOURCE_KIND || marker.groupId !== groupId) continue
      try {
        await this.inbox.cancel(sessionId, item.id)
      } catch (error) {
        this.warn('could not cancel a queued group message: ' + errorText(error))
      }
    }
  }

  onEvent(event) {
    if (!event || typeof event.type !== 'string') return
    const data = event.data
    if (!data || typeof data.sessionID !== 'string') return
    const membership = this.active.get(data.sessionID)
    if (!membership || membership.ended) return
    if (event.type === 'session.status') {
      const type = data.status && data.status.type
      if (type === 'idle') {
        membership.status = 'idle'
        membership.groupExecution = false
        this.scheduleFlush(membership)
      } else if (type === 'busy' || type === 'retry') {
        membership.status = 'busy'
      }
      return
    }
    if (event.type === 'session.idle') {
      membership.status = 'idle'
      membership.groupExecution = false
      this.scheduleFlush(membership)
      return
    }
    if (event.type === 'session.execution.started') {
      membership.status = 'busy'
      return
    }
    if (event.type === 'session.execution.succeeded' || event.type === 'session.execution.failed' || event.type === 'session.execution.interrupted') {
      membership.status = 'idle'
      membership.groupExecution = false
      this.scheduleFlush(membership)
      return
    }
    if (event.type === 'session.inbox.delivered') {
      const record = membership.injections.get(data.inboxID)
      if (record) record.delivered = true
      return
    }
    if (event.type === 'session.inbox.cancelled') {
      if (this.active.get(membership.sessionId) === membership) membership.injections.delete(data.inboxID)
    }
  }

  start() {
    if (this.eventTask || this.disposed) return
    const domain = this.ctx.event
    if (!domain || typeof domain.subscribe !== 'function') {
      this.warn('OpenCode event API is unavailable; group members will not wake automatically')
      return
    }
    const controller = new AbortController()
    this.eventController = controller
    const run = async () => {
      try {
        for await (const event of domain.subscribe({ types: EVENT_TYPES, signal: controller.signal })) {
          if (this.disposed || controller.signal.aborted) break
          try {
            this.onEvent(event)
          } catch (error) {
            this.error('OpenCode event handler failed:', error)
          }
        }
      } catch (error) {
        if (!this.disposed && !controller.signal.aborted) this.warn('OpenCode event subscription ended: ' + errorText(error))
      }
    }
    this.eventTask = run()
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    this.eventController?.abort()
    const eventTask = this.eventTask
    this.eventTask = null
    if (eventTask) {
      await Promise.race([
        eventTask.catch(() => {}),
        new Promise(resolve => setTimeout(resolve, 500)),
      ])
    }
    const memberships = [...this.active.values()]
    for (const membership of memberships) {
      membership.ended = true
      this.clearFlushTimer(membership)
      membership.pending.splice(0)
      try { membership.client.stop() } catch {}
    }
    for (const membership of memberships) {
      try { await this.cancelGroupInboxItems(membership.sessionId, membership.groupId) } catch {}
    }
    this.active.clear()
    this.reserved.clear()
    this.endedBySession.clear()
    try { await this.host.dispose() } catch (error) {
      this.error('could not dispose the group host:', error)
    }
  }
}
