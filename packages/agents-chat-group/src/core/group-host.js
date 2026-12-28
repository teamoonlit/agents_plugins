import http from 'node:http'
import os from 'node:os'
import { readFileSync } from 'node:fs'
import { normalizeConfig, HOUR_MS } from './config.js'
import {
  GroupError,
  groupError,
  randomToken,
  hashToken,
  randomId,
  newGroupId,
  clampInteger,
  formatSseEvent,
  parseBearer,
  readJsonBody,
  writeJson,
  formatBaseUrl,
  parsePathSegments,
} from './util.js'
import {
  PROTOCOL_VERSION,
  normalizeHandle,
  normalizeTitle,
  normalizeDisplayName,
  normalizeMessageText,
  normalizeMentions,
  encodeJoinKey,
  decodeJoinKey,
  publicMessage,
  closedMessage,
} from './protocol.js'

const PAGE_HTML = readFileSync(new URL('./page/index.html', import.meta.url), 'utf8')
const PAGE_JS = readFileSync(new URL('./page/group-page.js', import.meta.url), 'utf8')
const PAGE_CSS = readFileSync(new URL('./page/group-page.css', import.meta.url), 'utf8')

const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
function closedPayload(tombstone) {
  return {
    ok: false,
    code: 'group_closed',
    groupId: tombstone.id,
    reason: tombstone.reason,
    closedAt: tombstone.closedAt,
    retryable: false,
    message: closedMessage(tombstone.reason),
  }
}

function newBucket(capacity, now) {
  return { tokens: capacity, updatedAt: now }
}

function takeToken(bucket, capacity, refillPerMs, now) {
  const elapsed = Math.max(0, now - bucket.updatedAt)
  bucket.tokens = Math.min(capacity, bucket.tokens + elapsed * refillPerMs)
  bucket.updatedAt = now
  if (bucket.tokens < 1) return false
  bucket.tokens -= 1
  return true
}

function isWildcardHost(host) {
  return host === '0.0.0.0' || host === '::'
}

function isIPv4Address(value) {
  const parts = String(value).split('.')
  if (parts.length !== 4) return false
  return parts.every(part => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255)
}

export function discoverAdvertiseHosts(interfaces = os.networkInterfaces()) {
  const hosts = []
  for (const entries of Object.values(interfaces || {})) {
    for (const entry of entries || []) {
      if (!entry || entry.internal) continue
      const family = typeof entry.family === 'string' ? entry.family : (entry.family === 4 ? 'IPv4' : '')
      if (family !== 'IPv4') continue
      const address = String(entry.address || '')
      if (!isIPv4Address(address) || address === '0.0.0.0' || address.startsWith('169.254.')) continue
      if (!hosts.includes(address)) hosts.push(address)
    }
  }
  return [...hosts.slice(0, 15), '127.0.0.1']
}

function methodNotAllowed(allowed) {
  return groupError('method_not_allowed', 'method not allowed', 405, { allowed })
}

function parseLimit(raw, fallback, maximum) {
  if (raw === null || raw === undefined || raw === '') return fallback
  if (!/^\d+$/.test(raw)) throw groupError('invalid_limit', 'limit must be a positive integer')
  return clampInteger(Number(raw), 1, maximum, fallback)
}

function clampAfter(raw, currentSeq) {
  if (raw === null || raw === undefined || raw === '') return currentSeq
  if (!/^\d+$/.test(raw)) throw groupError('invalid_after', 'after must be a non-negative integer')
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) throw groupError('invalid_after', 'after is too large')
  return Math.min(value, currentSeq)
}

export class GroupHost {
  constructor(options = {}) {
    const { config = normalizeConfig({}), logger = console, clock = () => Date.now() } = options
    this.config = config
    this.logger = logger
    this.clock = clock
    this.groups = new Map()
    this.tombstones = new Map()
    this.authTokens = new Map()
    this.joinBuckets = new Map()
    this.server = null
    this.serverInfo = null
    this.startingServer = null
    this.serverClosing = null
    this.sweepTimer = null
    this.heartbeatTimer = null
    this.pendingCreates = 0
    this.disposed = false
  }

  serverBaseUrls() {
    return this.serverInfo ? [...this.serverInfo.baseUrls] : []
  }

  localBaseUrl() {
    return this.serverInfo ? this.serverInfo.localBaseUrl : undefined
  }

  async ensureServer() {
    if (this.disposed) throw groupError('host_disposed', 'group host is disposed', 503)
    if (this.serverClosing) await this.serverClosing
    if (this.server) return this.serverInfo
    if (this.startingServer) return this.startingServer
    this.startingServer = this.startHttpServer()
    try {
      return await this.startingServer
    } finally {
      this.startingServer = null
    }
  }

  async startHttpServer() {
    const server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch(error => {
        if (!res.headersSent) {
          if (error instanceof GroupError) writeJson(res, error.status, { ok: false, code: error.code, message: error.message, ...error.extra })
          else {
            this.logger.error('[agents-chat-group] request failed:', error)
            writeJson(res, 500, { ok: false, code: 'internal_error', message: 'internal error' })
          }
        } else if (!res.writableEnded) {
          try { res.destroy() } catch {}
        }
      })
    })
    server.on('clientError', (_error, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    })
    try {
      await new Promise((resolve, reject) => {
        const onError = error => reject(error)
        server.once('error', onError)
        server.listen(this.config.listenPort, this.config.listenHost, () => {
          server.off('error', onError)
          resolve()
        })
      })
    } catch (error) {
      throw groupError('server_start_failed', 'cannot start group HTTP service: ' + (error instanceof Error ? error.message : String(error)), 500)
    }
    const address = server.address()
    const port = address && typeof address === 'object' ? address.port : undefined
    if (!port) {
      try { server.close() } catch {}
      throw groupError('server_start_failed', 'group HTTP service did not report a port', 500)
    }
    let baseUrls
    let localBaseUrl
    try {
      baseUrls = this.buildBaseUrls(port)
      localBaseUrl = this.buildLocalBaseUrl(port)
    } catch (error) {
      try { server.close() } catch {}
      throw error
    }
    this.server = server
    this.serverInfo = { port, baseUrls, localBaseUrl }
    server.on('error', error => this.logger.error('[agents-chat-group] HTTP server error:', error))
    this.startTicking()
    return this.serverInfo
  }

  buildBaseUrls(port) {
    if (this.config.advertiseHosts.length > 0) {
      return this.config.advertiseHosts.map(host => formatBaseUrl(host, port))
    }
    if (isWildcardHost(this.config.listenHost)) {
      return discoverAdvertiseHosts().map(host => formatBaseUrl(host, port))
    }
    return [formatBaseUrl(this.config.listenHost, port)]
  }

  buildLocalBaseUrl(port) {
    let host = this.config.listenHost
    if (host === '0.0.0.0') host = '127.0.0.1'
    else if (host === '::') host = '::1'
    return formatBaseUrl(host, port)
  }

  startTicking() {
    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => this.sweep(), this.config.sweepIntervalMs)
      this.sweepTimer.unref?.()
    }
    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => this.heartbeat(), this.config.sseHeartbeatMs)
      this.heartbeatTimer.unref?.()
    }
  }

  stopTicking() {
    if (this.sweepTimer) clearInterval(this.sweepTimer)
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.sweepTimer = null
    this.heartbeatTimer = null
  }

  heartbeat() {
    for (const group of this.groups.values()) {
      for (const conn of group.connections) this.writeSse(conn, ': ping\n\n')
    }
  }

  sweep() {
    if (this.disposed) return
    const now = this.clock()
    for (const group of [...this.groups.values()]) {
      if (group.state === 'active' && now - group.lastActivityAt >= this.config.idleTimeoutMs) {
        this.closeGroupInternal(group, 'expired')
      }
    }
    for (const [groupId, tombstone] of [...this.tombstones]) {
      if (now - tombstone.closedAt >= this.config.tombstoneTtlMs) this.tombstones.delete(groupId)
    }
    for (const [address, bucket] of [...this.joinBuckets]) {
      if (now - bucket.updatedAt > 10 * 60_000) this.joinBuckets.delete(address)
    }
    if (this.config.autoStopWhenEmpty && this.groups.size === 0 && this.tombstones.size === 0 && this.pendingCreates === 0) {
      void this.closeServerIfIdle()
    }
  }

  async closeServerIfIdle() {
    if (!this.server || this.serverClosing) return
    if (this.groups.size > 0 || this.tombstones.size > 0 || this.pendingCreates > 0) return
    const server = this.server
    this.server = null
    this.serverInfo = null
    this.stopTicking()
    this.serverClosing = new Promise(resolve => {
      try {
        server.close(() => resolve())
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
      } catch {
        resolve()
      }
    }).finally(() => {
      this.serverClosing = null
    })
    await this.serverClosing
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    this.stopTicking()
    for (const group of this.groups.values()) {
      for (const conn of [...group.connections]) this.dropConnection(group, conn, { broadcastPresence: false })
    }
    this.groups.clear()
    this.tombstones.clear()
    this.authTokens.clear()
    this.joinBuckets.clear()
    if (this.serverClosing) {
      try { await this.serverClosing } catch {}
    }
    const server = this.server
    this.server = null
    this.serverInfo = null
    if (server) {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
      await new Promise(resolve => server.close(() => resolve()))
    }
  }

  async createGroup(input = {}) {
    if (this.disposed) throw groupError('host_disposed', 'group host is disposed', 503)
    if (typeof input.ownerSessionId !== 'string' || input.ownerSessionId === '') {
      throw groupError('invalid_session', 'ownerSessionId is required')
    }
    const title = normalizeTitle(input.title, { maxChars: this.config.maxTitleChars })
    const ownerDisplayName = normalizeDisplayName(
      input.ownerDisplayName === undefined || input.ownerDisplayName === null || input.ownerDisplayName === '' ? '群主' : input.ownerDisplayName,
      { maxChars: this.config.maxDisplayNameChars },
    )
    const owned = () => [...this.groups.values()].some(group => group.ownerSessionId === input.ownerSessionId)
    if (owned()) throw groupError('session_already_in_group', 'this session already owns a temporary group; close it before creating another', 409)
    this.pendingCreates += 1
    try {
      await this.ensureServer()
      if (owned()) throw groupError('session_already_in_group', 'this session already owns a temporary group; close it before creating another', 409)
      let groupId = newGroupId()
      while (this.groups.has(groupId) || this.tombstones.has(groupId)) groupId = newGroupId()
      const now = this.clock()
      const pageToken = randomToken(32)
      const ownerToken = randomToken(32)
      const joinKeyToken = randomToken(24)
      const group = {
        id: groupId,
        title,
        ownerSessionId: input.ownerSessionId,
        ownerTokenHash: hashToken(ownerToken),
        state: 'active',
        createdAt: now,
        lastActivityAt: now,
        members: new Map(),
        memberSeq: 0,
        joinKeyHash: hashToken(joinKeyToken),
        revokedTokens: new Map(),
        messages: [],
        seq: 0,
        autoWakeEvents: [],
        connections: new Set(),
        human: {
          tokenHash: hashToken(pageToken),
          joinedAt: now,
          rateBucket: newBucket(this.config.messageBurst, now),
          connections: new Set(),
        },
      }
      const owner = this.addMember(group, { handle: 'owner', displayName: ownerDisplayName, role: 'owner' }, now)
      this.authTokens.set(group.ownerTokenHash, { groupId, kind: 'owner' })
      this.authTokens.set(group.human.tokenHash, { groupId, kind: 'human' })
      this.groups.set(groupId, group)
      const urls = this.serverBaseUrls()
      return {
        group: this.publicGroupInfo(group),
        member: { id: owner.handle, displayName: owner.displayName, role: 'owner' },
        token: owner.token,
        ownerToken,
        baseUrls: urls,
        serverUrls: [...urls],
        localBaseUrl: this.localBaseUrl(),
        pageUrls: this.pageUrls(group, pageToken),
        joinKey: encodeJoinKey({ groupId, token: joinKeyToken, urls }),
        latestSeq: group.seq,
      }
    } finally {
      this.pendingCreates -= 1
      if (!this.disposed && this.config.autoStopWhenEmpty && this.groups.size === 0 && this.tombstones.size === 0 && this.pendingCreates === 0) {
        void this.closeServerIfIdle()
      }
    }
  }

  nextMemberId(group) {
    let seq = Number.isSafeInteger(group.memberSeq) ? group.memberSeq : 0
    let handle
    do {
      seq += 1
      handle = 'member-' + seq
    } while (group.members.has(handle))
    group.memberSeq = seq
    return handle
  }

  addMember(group, input, now) {
    const handle = input.handle ?? this.nextMemberId(group)
    const token = randomToken(32)
    const tokenHash = hashToken(token)
    const member = {
      handle,
      displayName: input.displayName,
      role: input.role,
      joinedAt: now,
      tokenHash,
      connections: new Set(),
      rateBucket: newBucket(this.config.messageBurst, now),
    }
    group.members.set(handle, member)
    this.authTokens.set(tokenHash, { groupId: group.id, kind: 'member', handle })
    return { handle, displayName: member.displayName, role: member.role, token }
  }

  findMemberByDisplayName(group, displayName) {
    const needle = displayName.toLowerCase()
    for (const member of group.members.values()) {
      if (member.displayName.toLowerCase() === needle) return member
    }
    return undefined
  }

  joinGroup(group, joinKeyCode, displayNameRaw) {
    const now = this.clock()
    const joinKey = decodeJoinKey(joinKeyCode)
    if (joinKey.groupId !== group.id) throw groupError('invalid_join_key', 'join key belongs to a different group')
    if (hashToken(joinKey.token) !== group.joinKeyHash) throw groupError('invalid_join_key', 'join key is unknown or no longer valid')
    if (group.members.size >= this.config.maxMembers) {
      throw groupError('group_full', 'the group is full', 409)
    }
    const displayName = normalizeDisplayName(displayNameRaw, { maxChars: this.config.maxDisplayNameChars })
    if (this.findMemberByDisplayName(group, displayName)) {
      throw groupError('display_name_taken', 'that display name is already used by a member; choose another', 409, { displayName })
    }
    const member = this.addMember(group, { displayName, role: 'member' }, now)
    this.broadcastControl(group, { type: 'member_joined', handle: member.handle, members: this.publicMembers(group) })
    const history = group.messages.slice(-this.config.joinHistoryLimit).map(publicMessage)
    return {
      group: this.publicGroupInfo(group),
      member: { id: member.handle, displayName: member.displayName, role: 'member' },
      token: member.token,
      latestSeq: group.seq,
      history,
      baseUrls: this.serverBaseUrls(),
    }
  }

  publicMembers(group) {
    return [...group.members.values()].map(member => ({
      id: member.handle,
      displayName: member.displayName,
      role: member.role,
      online: member.connections.size > 0,
      joinedAt: member.joinedAt,
    }))
  }

  publicGroupInfo(group) {
    return {
      id: group.id,
      title: group.title,
      state: group.state,
      createdAt: group.createdAt,
      lastActivityAt: group.lastActivityAt,
      idleTimeoutMs: this.config.idleTimeoutMs,
      expiresAt: group.lastActivityAt + this.config.idleTimeoutMs,
      latestSeq: group.seq,
      humanName: this.config.humanName,
      members: this.publicMembers(group),
    }
  }

  pageUrls(group, pageToken) {
    const baseUrls = this.serverBaseUrls()
    return baseUrls.map(base => base + '/g/' + encodeURIComponent(group.id) + '#token=' + encodeURIComponent(pageToken))
  }

  connectMember(group, handle) {
    const member = group.members.get(handle)
    if (!member) throw groupError('unauthorized', 'member is not in this group', 401)
    return member
  }

  authenticate(req, group, allowedKinds = ['member', 'human']) {
    const token = parseBearer(req)
    if (!token) throw groupError('unauthorized', 'missing group token', 401)
    const tokenHash = hashToken(token)
    const entry = this.authTokens.get(tokenHash)
    if (!entry || entry.groupId !== group.id) {
      const revoked = group.revokedTokens.get(tokenHash)
      if (revoked === 'member_removed') throw groupError('member_removed', 'this session was removed from the group', 403)
      if (revoked === 'member_left') throw groupError('member_left', 'this session already left the group', 403)
      throw groupError('unauthorized', 'invalid group token', 401)
    }
    if (!allowedKinds.includes(entry.kind)) throw groupError('forbidden', 'this token cannot perform that action', 403)
    if (entry.kind === 'member') this.connectMember(group, entry.handle)
    return { ...entry, tokenHash }
  }

  takeJoinToken(req) {
    const address = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : 'unknown'
    const now = this.clock()
    const limit = this.config.joinRequestsPerMinute
    let bucket = this.joinBuckets.get(address)
    if (!bucket) {
      bucket = newBucket(limit, now)
      this.joinBuckets.set(address, bucket)
    }
    if (!takeToken(bucket, limit, limit / 60_000, now)) throw groupError('join_rate_limited', 'too many join attempts from this address', 429)
  }

  sendMessage(group, auth, body = {}) {
    const now = this.clock()
    const isHuman = auth.kind === 'human'
    const sender = isHuman ? group.human : group.members.get(auth.handle)
    if (!sender) throw groupError('unauthorized', 'sender is not in this group', 401)
    const text = normalizeMessageText(body.text, { maxBytes: this.config.maxMessageBytes })
    const mentions = normalizeMentions(body.mentions, {
      maxLength: this.config.maxHandleChars,
      selfHandle: isHuman ? undefined : auth.handle,
      maxCount: Math.max(64, this.config.maxMembers),
    })
    for (const handle of mentions) {
      if (!group.members.has(handle)) throw groupError('unknown_mention', 'unknown group member id: @' + handle, 400, { handle })
    }
    const bucket = sender.rateBucket
    if (!takeToken(bucket, this.config.messageBurst, this.config.messageRatePerMinute / 60_000, now)) {
      throw groupError('rate_limited', 'message rate limit exceeded; do not retry immediately', 429)
    }
    const wakes = []
    const suppressed = []
    if (isHuman) {
      wakes.push(...mentions)
    } else {
      while (group.autoWakeEvents.length > 0 && group.autoWakeEvents[0] <= now - HOUR_MS) group.autoWakeEvents.shift()
      for (const handle of mentions) {
        if (group.autoWakeEvents.length < this.config.autoWakeLimitPerHour) {
          wakes.push(handle)
          group.autoWakeEvents.push(now)
        } else {
          suppressed.push(handle)
        }
      }
    }
    const message = {
      id: randomId(),
      seq: ++group.seq,
      groupId: group.id,
      from: isHuman
        ? { kind: 'human', name: this.config.humanName }
        : { kind: 'agent', id: auth.handle, displayName: sender.displayName, role: sender.role },
      text,
      mentions,
      mentionDetails: mentions.map(handle => ({ id: handle, displayName: group.members.get(handle).displayName })),
      wakes,
      createdAt: now,
    }
    group.messages.push(message)
    while (group.messages.length > this.config.maxHistory) group.messages.shift()
    group.lastActivityAt = now
    this.broadcastMessage(group, message)
    const notifications = mentions.map(handle => {
      const member = group.members.get(handle)
      if (suppressed.includes(handle)) return { id: handle, displayName: member.displayName, status: 'wake_budget_exceeded' }
      return { id: handle, displayName: member.displayName, status: member.connections.size > 0 ? 'notified' : 'offline' }
    })
    const warnings = []
    const label = handle => '@' + handle + ' (' + group.members.get(handle).displayName + ')'
    if (suppressed.length > 0) warnings.push('agent wake budget exhausted; not woken: ' + suppressed.map(label).join(', '))
    if (notifications.some(item => item.status === 'offline')) warnings.push('some mentioned members are offline; they may see the message later if they reconnect')
    return { message: publicMessage(message), notifications, warnings }
  }

  history(group, limitRaw) {
    const limit = parseLimit(limitRaw, this.config.historyDefault, this.config.maxHistory)
    return { messages: group.messages.slice(-limit).map(publicMessage), latestSeq: group.seq, members: this.publicMembers(group) }
  }

  broadcastMessage(group, message) {
    const frame = formatSseEvent({ id: message.seq, event: 'message', data: publicMessage(message) })
    for (const conn of group.connections) this.writeSse(conn, frame)
  }

  broadcastControl(group, payload) {
    const frame = formatSseEvent({ event: 'control', data: payload })
    for (const conn of group.connections) this.writeSse(conn, frame)
  }

  broadcastPresence(group) {
    if (group.state !== 'active') return
    this.broadcastControl(group, { type: 'presence', members: this.publicMembers(group) })
  }

  writeSse(conn, frame) {
    if (conn.closed || conn.res.writableEnded || conn.res.destroyed) return false
    try {
      conn.res.write(frame)
      return true
    } catch {
      return false
    }
  }

  dropConnection(group, conn, options = {}) {
    if (conn.closed) return
    conn.closed = true
    group.connections.delete(conn)
    const set = conn.kind === 'member' ? conn.member?.connections : group.human.connections
    set?.delete(conn)
    if (options.end !== false && !conn.res.writableEnded && !conn.res.destroyed) {
      try { conn.res.end() } catch {}
    }
    if (options.broadcastPresence !== false && conn.kind === 'member' && group.state === 'active') {
      const member = group.members.get(conn.member.handle)
      if (member === conn.member && member.connections.size === 0) this.broadcastPresence(group)
    }
  }

  openSse(group, auth, req, res, url) {
    const now = this.clock()
    const after = clampAfter(url.searchParams.get('after'), group.seq)
    let member
    if (auth.kind === 'member') {
      member = this.connectMember(group, auth.handle)
      if (member.connections.size >= this.config.maxConnectionsPerMember) {
        throw groupError('too_many_connections', 'too many simultaneous streams for this member', 429)
      }
    } else if (group.human.connections.size >= this.config.maxConnectionsPerHuman) {
      throw groupError('too_many_connections', 'too many simultaneous streams for the human page', 429)
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    })
    try { res.flushHeaders() } catch {}
    res.socket?.setTimeout?.(0)
    const conn = {
      id: randomId(),
      kind: auth.kind,
      member,
      groupId: group.id,
      res,
      closed: false,
      connectedAt: now,
    }
    const wasOnline = member ? member.connections.size > 0 : true
    group.connections.add(conn)
    if (member) member.connections.add(conn)
    else group.human.connections.add(conn)
    const cleanup = () => {
      this.dropConnection(group, conn, { end: false, broadcastPresence: true })
    }
    res.on('close', cleanup)
    res.on('error', cleanup)
    this.writeSse(conn, ': connected\n\n')
    for (const message of group.messages) {
      if (message.seq <= after) continue
      this.writeSse(conn, formatSseEvent({ id: message.seq, event: 'message', data: publicMessage(message) }))
    }
    if (member && !wasOnline) this.broadcastPresence(group)
  }

  leaveGroup(group, auth) {
    if (auth.kind !== 'member') throw groupError('forbidden', 'only a member can leave this way', 403)
    const member = group.members.get(auth.handle)
    if (!member) throw groupError('unauthorized', 'member is not in this group', 401)
    if (member.role === 'owner') throw groupError('owner_cannot_leave', 'the group owner must close the group instead of leaving', 409)
    this.removeMemberInternal(group, member, 'member_left')
    return { ok: true }
  }

  removeMember(group, handle) {
    const normalized = normalizeHandle(handle, { maxLength: this.config.maxHandleChars })
    const member = group.members.get(normalized)
    if (!member) throw groupError('member_not_found', 'member not found', 404)
    if (member.role === 'owner') throw groupError('owner_cannot_be_removed', 'the group owner can only be removed by closing the group', 409)
    this.removeMemberInternal(group, member, 'member_removed')
    return { ok: true, handle: normalized, members: this.publicMembers(group) }
  }

  removeMemberInternal(group, member, reason) {
    group.members.delete(member.handle)
    this.authTokens.delete(member.tokenHash)
    group.revokedTokens.set(member.tokenHash, reason)
    this.broadcastControl(group, { type: reason, handle: member.handle, members: this.publicMembers(group) })
    for (const conn of [...member.connections]) this.dropConnection(group, conn, { broadcastPresence: false })
  }

  stopMember(group, handle) {
    const normalized = normalizeHandle(handle, { maxLength: this.config.maxHandleChars })
    const member = group.members.get(normalized)
    if (!member) throw groupError('member_not_found', 'member not found', 404)
    if (member.connections.size === 0) throw groupError('member_offline', 'that member is offline; stop only applies to online sessions', 409)
    this.broadcastControl(group, { type: 'member_stop', handle: normalized, requestedBy: 'human' })
    return { ok: true, handle: normalized }
  }

  closeOwnedGroup(groupId, ownerSessionId) {
    const group = this.groups.get(groupId)
    if (!group) {
      const tombstone = this.tombstones.get(groupId)
      if (tombstone) throw groupError('group_closed', closedMessage(tombstone.reason), 410, { groupId: tombstone.id, reason: tombstone.reason, closedAt: tombstone.closedAt, retryable: false })
      throw groupError('group_unknown', 'group does not exist', 404)
    }
    if (group.ownerSessionId !== ownerSessionId) throw groupError('forbidden', 'only the group owner session can close this group', 403)
    const tombstone = this.closeGroupInternal(group, 'owner_closed')
    return { ok: true, groupId: tombstone.id, reason: tombstone.reason, closedAt: tombstone.closedAt }
  }

  closeGroupInternal(group, reason) {
    if (group.state !== 'active') return { id: group.id, reason: group.reason, closedAt: group.closedAt }
    const now = this.clock()
    group.state = 'closed'
    group.reason = reason
    group.closedAt = now
    this.broadcastControl(group, { type: 'group_closed', groupId: group.id, reason, closedAt: now })
    for (const conn of [...group.connections]) this.dropConnection(group, conn, { broadcastPresence: false })
    for (const member of group.members.values()) {
      this.authTokens.delete(member.tokenHash)
    }
    this.authTokens.delete(group.human.tokenHash)
    if (group.ownerTokenHash) this.authTokens.delete(group.ownerTokenHash)
    this.groups.delete(group.id)
    const tombstone = { id: group.id, reason, closedAt: now }
    this.tombstones.set(group.id, tombstone)
    group.joinKeyHash = null
    group.members.clear()
    group.messages = []
    group.connections.clear()
    group.revokedTokens.clear()
    group.human.connections.clear()
    return tombstone
  }

  async handleRequest(req, res) {
    let url
    try {
      url = new URL(req.url ?? '/', 'http://localhost')
    } catch {
      throw groupError('invalid_request', 'invalid request URL', 400)
    }
    const method = req.method ?? 'GET'
    const pathname = url.pathname
    if (method === 'GET' && pathname === '/healthz') {
      writeJson(res, 200, { ok: true, service: 'agents-chat-group', protocol: PROTOCOL_VERSION })
      return
    }
    if (pathname === '/assets/group-page.js') {
      if (method !== 'GET') throw methodNotAllowed(['GET'])
      this.writeStatic(res, 'text/javascript; charset=utf-8', PAGE_JS)
      return
    }
    if (pathname === '/assets/group-page.css') {
      if (method !== 'GET') throw methodNotAllowed(['GET'])
      this.writeStatic(res, 'text/css; charset=utf-8', PAGE_CSS)
      return
    }
    const pageMatch = /^\/g\/([^/]+)\/?$/.exec(pathname)
    if (pageMatch) {
      if (method !== 'GET') throw methodNotAllowed(['GET'])
      this.writePage(res)
      return
    }
    const segments = parsePathSegments(pathname)
    if (segments[0] === 'v1' && segments[1] === 'groups' && segments.length >= 3) {
      await this.handleGroupRequest(req, res, segments, url, method)
      return
    }
    throw groupError('not_found', 'not found', 404)
  }

  writeStatic(res, contentType, body) {
    if (res.writableEnded || res.destroyed) return
    const buffer = Buffer.from(body, 'utf8')
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': String(buffer.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    })
    res.end(buffer)
  }

  writePage(res) {
    if (res.writableEnded || res.destroyed) return
    const buffer = Buffer.from(PAGE_HTML, 'utf8')
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': String(buffer.length),
      'Cache-Control': 'no-store',
      'Content-Security-Policy': PAGE_CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    })
    res.end(buffer)
  }

  async handleGroupRequest(req, res, segments, url, method) {
    const groupId = segments[2]
    if (!groupId) throw groupError('group_unknown', 'group does not exist', 404)
    const group = this.groups.get(groupId)
    if (!group) {
      const tombstone = this.tombstones.get(groupId)
      if (tombstone) {
        writeJson(res, 410, closedPayload(tombstone))
        return
      }
      throw groupError('group_unknown', 'group does not exist', 404)
    }
    const tail = segments.slice(3)
    if (tail.length === 0) {
      if (method !== 'GET') throw methodNotAllowed(['GET'])
      this.authenticate(req, group)
      writeJson(res, 200, { ok: true, group: this.publicGroupInfo(group) })
      return
    }
    const first = tail[0]
    if (first === 'join' && tail.length === 1) {
      if (method !== 'POST') throw methodNotAllowed(['POST'])
      this.takeJoinToken(req)
      const body = await readJsonBody(req, this.config.requestBodyLimitBytes)
      if (typeof body.join_key !== 'string') throw groupError('invalid_join_key', 'join_key is required')
      const result = this.joinGroup(group, body.join_key, body.display_name)
      writeJson(res, 200, { ok: true, ...result })
      return
    }
    if (first === 'events' && tail.length === 1) {
      if (method !== 'GET') throw methodNotAllowed(['GET'])
      const auth = this.authenticate(req, group)
      this.openSse(group, auth, req, res, url)
      return
    }
    if (first === 'messages' && tail.length === 1) {
      const auth = this.authenticate(req, group)
      if (method === 'GET') {
        const result = this.history(group, url.searchParams.get('limit'))
        writeJson(res, 200, { ok: true, ...result })
        return
      }
      if (method === 'POST') {
        const body = await readJsonBody(req, this.config.requestBodyLimitBytes)
        const result = this.sendMessage(group, auth, body)
        writeJson(res, 200, { ok: true, ...result })
        return
      }
      throw methodNotAllowed(['GET', 'POST'])
    }
    if (first === 'leave' && tail.length === 1) {
      if (method !== 'POST') throw methodNotAllowed(['POST'])
      const auth = this.authenticate(req, group, ['member'])
      const result = this.leaveGroup(group, auth)
      writeJson(res, 200, result)
      return
    }
    if (first === 'close' && tail.length === 1) {
      if (method !== 'POST') throw methodNotAllowed(['POST'])
      const auth = this.authenticate(req, group, ['owner', 'human'])
      const tombstone = this.closeGroupInternal(group, auth.kind === 'owner' ? 'owner_closed' : 'user_closed')
      writeJson(res, 200, { ok: true, groupId: tombstone.id, reason: tombstone.reason, closedAt: tombstone.closedAt })
      return
    }
    if (first === 'members' && tail.length === 3 && tail[2] === 'stop') {
      if (method !== 'POST') throw methodNotAllowed(['POST'])
      this.authenticate(req, group, ['human'])
      const result = this.stopMember(group, tail[1])
      writeJson(res, 200, result)
      return
    }
    if (first === 'members' && tail.length === 2) {
      if (method !== 'DELETE') throw methodNotAllowed(['DELETE'])
      this.authenticate(req, group, ['human'])
      const result = this.removeMember(group, tail[1])
      writeJson(res, 200, result)
      return
    }
    throw groupError('not_found', 'not found', 404)
  }
}

export { closedPayload }
