import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

function stateDirectory(env) {
  return env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state')
}

function configDirectory(env) {
  return env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'))
  } catch {
    return undefined
  }
}

function basicHeaders(password) {
  if (typeof password !== 'string' || password === '') return {}
  return {
    authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64'),
  }
}

function endpointCandidates(env) {
  const candidates = []
  const seen = new Set()
  const add = (baseUrl, password) => {
    if (typeof baseUrl !== 'string' || baseUrl === '') return
    const url = baseUrl.replace(/\/+$/, '')
    const key = url + '\n' + (password || '')
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ baseUrl: url, headers: basicHeaders(password) })
  }
  return {
    add,
    candidates,
    async load() {
      const registration = await readJson(path.join(stateDirectory(env), 'opencode', 'service.json'))
      if (registration && typeof registration.url === 'string') {
        add(registration.url, registration.password)
      }
      const service = await readJson(path.join(configDirectory(env), 'opencode', 'service.json'))
      if (service && Number.isInteger(Number(service.port))) {
        let host = typeof service.hostname === 'string' && service.hostname !== '' ? service.hostname : '127.0.0.1'
        if (host === '0.0.0.0' || host === '::' || host === '::0') host = '127.0.0.1'
        if (host.includes(':') && !host.startsWith('[')) host = '[' + host + ']'
        add('http://' + host + ':' + Number(service.port), service.password)
      }
      return candidates
    },
  }
}

async function probe(candidate, fetchImpl, timeoutMs) {
  try {
    const response = await fetchImpl(new URL('/api/info', candidate.baseUrl), {
      headers: { ...candidate.headers, accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return false
    const info = await response.json().catch(() => undefined)
    if (info && typeof info.pid === 'number' && info.pid !== process.pid) return false
    return true
  } catch {
    return false
  }
}

function warn(logger, message) {
  try {
    const write = logger && typeof logger.warn === 'function' ? logger.warn : console.warn
    write.call(logger, '[agents-chat-group] ' + message)
  } catch {}
}

export function createOpenCodeInboxClient(input = {}) {
  const env = input.env || process.env
  const fetchImpl = input.fetchImpl || globalThis.fetch
  const logger = input.logger || console
  const timeoutMs = input.timeoutMs || 2000
  let resolved

  async function endpoint() {
    if (!resolved) {
      resolved = (async () => {
        const candidates = await endpointCandidates(env).load()
        for (const candidate of candidates) {
          if (await probe(candidate, fetchImpl, timeoutMs)) return candidate
        }
        warn(logger, 'could not find this OpenCode server\u2019s local API for queued-message cleanup')
        return undefined
      })()
    }
    return resolved
  }

  async function requestPath(pathname, init = {}) {
    const target = await endpoint()
    if (!target) throw new Error('OpenCode local API unavailable')
    const url = new URL(pathname, target.baseUrl)
    const response = await fetchImpl(url, {
      ...init,
      headers: {
        ...target.headers,
        accept: 'application/json',
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(init.headers || {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (response.status === 204 || response.status === 404) return undefined
    if (!response.ok) throw new Error('OpenCode inbox request failed with HTTP ' + response.status)
    return response.json()
  }

  async function request(sessionId, suffix, init = {}) {
    return requestPath('/api/session/' + encodeURIComponent(sessionId) + suffix, init)
  }

  return {
    async list(sessionId) {
      const result = await request(sessionId, '/inbox')
      if (Array.isArray(result)) return result
      return result && Array.isArray(result.data) ? result.data : []
    },
    async cancel(sessionId, inboxId) {
      await request(sessionId, '/inbox/' + encodeURIComponent(inboxId), { method: 'DELETE' })
    },
  }
}
