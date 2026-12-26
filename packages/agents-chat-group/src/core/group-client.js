import { GroupError, groupError, ensureBaseUrl } from './util.js'
import { PROTOCOL_VERSION, decodeJoinKey, closedMessage } from './protocol.js'

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000

function safeJson(response) {
  return response.json().catch(() => undefined)
}

function httpErrorFromPayload(status, payload) {
  const code = payload && typeof payload.code === 'string' ? payload.code : 'http_error'
  const message = payload && typeof payload.message === 'string' ? payload.message : 'group request failed (HTTP ' + status + ')'
  const extra = {}
  if (payload && typeof payload === 'object') {
    for (const [key, value] of Object.entries(payload)) {
      if (key === 'ok' || key === 'code' || key === 'message') continue
      extra[key] = value
    }
  }
  return groupError(code, message, status, extra)
}

function abortableDelay(ms, signal) {
  return new Promise(resolve => {
    if (signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(finish, ms)
    function finish() {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    signal.addEventListener('abort', finish, { once: true })
  })
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function probeBase(base, fetchImpl, timeoutMs) {
  try {
    const response = await fetchWithTimeout(fetchImpl, base + '/healthz', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      cache: 'no-store',
    }, timeoutMs)
    if (!response.ok) return false
    const payload = await safeJson(response)
    return Boolean(payload && payload.ok === true && payload.service === 'agents-chat-group' && payload.protocol === PROTOCOL_VERSION)
  } catch {
    return false
  }
}

export async function joinViaJoinKey(input = {}) {
  const {
    joinKey: codedJoinKey,
    displayName,
    fetchImpl = globalThis.fetch,
    probeTimeoutMs = 2000,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    logger = console,
  } = input
  if (typeof fetchImpl !== 'function') throw groupError('unreachable', 'fetch is not available', 503)
  const joinKey = decodeJoinKey(codedJoinKey)
  const candidates = joinKey.urls.map(ensureBaseUrl)
  let sawService = false
  let sawGroupUnknown = false
  let lastNetworkError
  for (const base of candidates) {
    if (!(await probeBase(base, fetchImpl, probeTimeoutMs))) continue
    sawService = true
    let response
    try {
      response = await fetchWithTimeout(fetchImpl, base + '/v1/groups/' + encodeURIComponent(joinKey.groupId) + '/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ join_key: codedJoinKey, display_name: displayName }),
        redirect: 'error',
        cache: 'no-store',
      }, requestTimeoutMs)
    } catch (error) {
      lastNetworkError = error
      continue
    }
    const payload = await safeJson(response)
    if (response.ok) {
      if (!payload || typeof payload.token !== 'string' || !payload.member || typeof payload.member.id !== 'string' || typeof payload.member.displayName !== 'string' || !payload.group || typeof payload.group.id !== 'string') {
        throw groupError('invalid_response', 'group host returned an invalid join response', 502)
      }
      return { ...payload, baseUrl: base }
    }
    const error = httpErrorFromPayload(response.status, payload)
    if (response.status === 404 && error.code === 'group_unknown') {
      sawService = true
      sawGroupUnknown = true
      lastNetworkError = error
      continue
    }
    throw error
  }
  if (sawService) {
    if (sawGroupUnknown) throw groupError('group_unknown', '该临时群不存在。', 404)
    if (lastNetworkError instanceof GroupError) throw lastNetworkError
    throw groupError('unreachable', '无法连接群主主机，请稍后重试。', 503)
  }
  if (lastNetworkError instanceof GroupError) throw lastNetworkError
  throw groupError('unreachable', '无法连接群主主机，请稍后重试。', 503)
}

export class GroupClient {
  constructor(input = {}) {
    const {
      groupId,
      title = '',
      handle,
      role = 'member',
      token,
      baseUrl,
      latestSeq = 0,
      fetchImpl = globalThis.fetch,
      requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
      logger = console,
      onMessage = () => {},
      onControl = () => {},
      onTerminal = () => {},
    } = input
    if (typeof groupId !== 'string' || groupId === '') throw groupError('invalid_session', 'groupId is required')
    if (typeof handle !== 'string' || handle === '') throw groupError('invalid_handle', 'handle is required')
    if (typeof token !== 'string' || token === '') throw groupError('unauthorized', 'group token is required', 401)
    if (typeof fetchImpl !== 'function') throw groupError('unreachable', 'fetch is not available', 503)
    this.groupId = groupId
    this.title = title
    this.handle = handle
    this.role = role
    this.token = token
    this.baseUrl = ensureBaseUrl(baseUrl)
    this.lastSeq = typeof latestSeq === 'number' ? latestSeq : 0
    this.fetchImpl = fetchImpl
    this.requestTimeoutMs = requestTimeoutMs
    this.logger = logger
    this.onMessage = onMessage
    this.onControl = onControl
    this.onTerminal = onTerminal
    this.state = 'active'
    this.closedReason = undefined
    this.closedAt = undefined
    this.connected = false
    this.started = false
    this.stopped = false
    this.controller = null
    this.loop = null
  }

  emit(name, value) {
    const fn = this[name]
    if (typeof fn !== 'function') return
    try {
      fn(value)
    } catch (error) {
      this.logger?.error?.('[agents-chat-group] ' + name + ' callback failed:', error)
    }
  }

  start() {
    if (this.started || this.stopped || this.state !== 'active') return
    this.started = true
    const controller = new AbortController()
    this.controller = controller
    this.loop = this.run(controller).catch(error => {
      if (!this.stopped) this.logger?.error?.('[agents-chat-group] stream loop failed:', error)
    })
  }

  stop() {
    this.stopped = true
    this.connected = false
    if (this.controller) this.controller.abort()
  }

  async run(controller) {
    let backoff = 500
    while (!this.stopped && this.state === 'active' && !controller.signal.aborted) {
      try {
        const url = this.baseUrl + '/v1/groups/' + encodeURIComponent(this.groupId) + '/events?after=' + encodeURIComponent(String(this.lastSeq))
        const response = await this.fetchImpl(url, {
          method: 'GET',
          headers: { Authorization: 'Bearer ' + this.token, Accept: 'text/event-stream' },
          redirect: 'error',
          cache: 'no-store',
          signal: controller.signal,
        })
        if (this.stopped || this.state !== 'active') return
        if (!response.ok) {
          const payload = await safeJson(response)
          const error = httpErrorFromPayload(response.status, payload)
          if (response.status === 401 || response.status === 403 || response.status === 404 || response.status === 410) {
            if (this.terminalFromError(error)) return
          }
          this.connected = false
        } else {
          this.connected = true
          backoff = 500
          await this.readStream(response, controller)
          this.connected = false
          if (this.stopped || this.state !== 'active') return
        }
      } catch (error) {
        if (this.stopped || this.state !== 'active' || controller.signal.aborted) return
        this.connected = false
      }
      if (this.stopped || this.state !== 'active' || controller.signal.aborted) return
      await abortableDelay(backoff, controller.signal)
      backoff = Math.min(backoff * 2, 10_000)
    }
  }

  async readStream(response, controller) {
    if (!response.body || !response.body.getReader) throw new Error('event stream body is unavailable')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (!this.stopped && this.state === 'active' && !controller.signal.aborted) {
      const result = await reader.read()
      if (result.done) break
      buffer += decoder.decode(result.value, { stream: true })
      buffer = buffer.replace(/\r\n/g, '\n')
      let boundary = buffer.indexOf('\n\n')
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        this.handleFrame(frame)
        if (this.stopped || this.state !== 'active') return
        boundary = buffer.indexOf('\n\n')
      }
    }
  }

  handleFrame(frame) {
    let eventName = 'message'
    const dataLines = []
    for (const line of frame.split('\n')) {
      if (line === '' || line.startsWith(':')) continue
      const colon = line.indexOf(':')
      if (colon === -1) continue
      const field = line.slice(0, colon)
      let value = line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'event') eventName = value
      else if (field === 'data') dataLines.push(value)
    }
    if (dataLines.length === 0) return
    let data
    try {
      data = JSON.parse(dataLines.join('\n'))
    } catch {
      return
    }
    if (eventName === 'message') this.handleMessage(data)
    else if (eventName === 'control') this.handleControl(data)
  }

  handleMessage(message) {
    if (!message || typeof message !== 'object' || typeof message.seq !== 'number') return
    if (message.seq <= this.lastSeq) return
    this.lastSeq = message.seq
    this.emit('onMessage', message)
  }

  handleControl(control) {
    if (!control || typeof control !== 'object') return
    if (control.type === 'group_closed') {
      if (this.state === 'active') {
        this.state = 'closed'
        this.closedReason = control.reason
        this.closedAt = control.closedAt
        this.emit('onControl', control)
      }
      this.stop()
      return
    }
    if (control.type === 'member_removed' && control.handle === this.handle) {
      if (this.state === 'active') {
        this.state = 'removed'
        this.emit('onControl', control)
      }
      this.stop()
      return
    }
    if (control.type === 'member_left' && control.handle === this.handle) {
      if (this.state === 'active') {
        this.state = 'left'
        this.emit('onControl', control)
      }
      this.stop()
      return
    }
    this.emit('onControl', control)
  }

  terminalStateFor(code) {
    switch (code) {
      case 'group_closed': return 'closed'
      case 'member_removed': return 'removed'
      case 'member_left': return 'left'
      case 'group_unknown': return 'unknown'
      case 'unauthorized': return 'unauthorized'
      default: return null
    }
  }

  terminalFromError(error) {
    const state = this.terminalStateFor(error.code)
    if (!state) return false
    this.terminal(state, {
      code: error.code,
      message: error.message,
      status: error.status,
      reason: error.extra?.reason,
      closedAt: error.extra?.closedAt,
    })
    return true
  }

  terminal(state, info) {
    if (this.state !== 'active' && this.state !== state) return
    if (this.state === 'active') {
      this.state = state
      if (state === 'closed') {
        this.closedReason = info.reason
        this.closedAt = info.closedAt
      }
      this.emit('onTerminal', info)
    }
    this.stop()
  }

  async request(suffix, options = {}) {
    this.assertActive()
    const headers = { Authorization: 'Bearer ' + this.token, Accept: 'application/json' }
    const init = {
      method: options.method ?? 'GET',
      headers,
      redirect: 'error',
      cache: 'no-store',
    }
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(options.body)
    }
    let response
    try {
      response = await fetchWithTimeout(this.fetchImpl, this.baseUrl + '/v1/groups/' + encodeURIComponent(this.groupId) + suffix, init, this.requestTimeoutMs)
    } catch {
      throw groupError('unreachable', '无法连接群主主机，请稍后重试。', 503)
    }
    const payload = await safeJson(response)
    if (!response.ok) {
      const error = httpErrorFromPayload(response.status, payload)
      this.terminalFromError(error)
      throw error
    }
    if (!payload || typeof payload !== 'object') throw groupError('invalid_response', 'group host returned an invalid response', 502)
    return payload
  }

  assertActive() {
    if (this.state === 'active') return
    if (this.state === 'closed') {
      throw groupError('group_closed', closedMessage(), 410, { groupId: this.groupId, reason: this.closedReason, closedAt: this.closedAt, retryable: false })
    }
    if (this.state === 'removed') throw groupError('member_removed', 'this session was removed from the group', 403)
    if (this.state === 'left') throw groupError('member_left', 'this session already left the group', 403)
    if (this.state === 'unknown') throw groupError('group_unknown', '该临时群不存在。', 404)
    throw groupError('unauthorized', 'group token is no longer valid', 401)
  }

  async send(text, mentions = []) {
    return this.request('/messages', { method: 'POST', body: { text, mentions } })
  }

  async history(limit) {
    const suffix = limit === undefined || limit === null ? '/messages' : '/messages?limit=' + encodeURIComponent(String(limit))
    return this.request(suffix, { method: 'GET' })
  }

  async leave() {
    const payload = await this.request('/leave', { method: 'POST' })
    if (this.state === 'active') {
      this.state = 'left'
      this.stop()
    }
    return payload
  }
}
