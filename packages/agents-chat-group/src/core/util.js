import crypto from 'node:crypto'

export class GroupError extends Error {
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'GroupError'
    this.code = code
    this.status = options.status ?? 400
    this.extra = options.extra ?? {}
  }
}

export function groupError(code, message, status = 400, extra = {}) {
  return new GroupError(code, message, { status, extra })
}

export function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url')
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex')
}

export function randomId() {
  return crypto.randomUUID()
}

export function newGroupId() {
  return crypto.randomBytes(12).toString('base64url')
}

export function clampInteger(value, minimum, maximum, fallback = minimum) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)))
}

export function formatSseEvent({ event, data, id }) {
  let frame = ''
  if (id !== undefined && id !== null) frame += 'id: ' + String(id) + '\n'
  if (event) frame += 'event: ' + event + '\n'
  const payload = JSON.stringify(data)
  for (const line of String(payload).split('\n')) frame += 'data: ' + line + '\n'
  return frame + '\n'
}

export function parseBearer(req) {
  const header = req.headers && req.headers.authorization
  if (typeof header !== 'string') return undefined
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match ? match[1].trim() : undefined
}

export function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    let total = 0
    let failed = false
    const chunks = []
    const fail = (error) => {
      if (failed) return
      failed = true
      reject(error)
    }
    req.on('data', chunk => {
      if (failed) return
      total += chunk.length
      if (total > limit) {
        req.resume()
        fail(groupError('request_too_large', 'request body is too large', 413))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (failed) return
      if (total === 0) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          fail(groupError('invalid_json', 'request body must be a JSON object', 400))
          return
        }
        resolve(parsed)
      } catch {
        fail(groupError('invalid_json', 'request body must be valid JSON', 400))
      }
    })
    req.on('error', error => fail(error instanceof Error ? error : new Error(String(error))))
  })
}

export function writeJson(res, status, payload, headers = {}) {
  if (res.writableEnded || res.destroyed) return
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...headers,
  })
  res.end(body)
}

export function publicErrorPayload(error) {
  if (error instanceof GroupError) {
    return { ok: false, code: error.code, message: error.message, ...error.extra }
  }
  return { ok: false, code: 'internal_error', message: 'internal error' }
}

export function writeError(res, error) {
  if (error instanceof GroupError) {
    writeJson(res, error.status, publicErrorPayload(error))
    return
  }
  writeJson(res, 500, publicErrorPayload(error))
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function isAbortError(error) {
  return Boolean(error && (error.name === 'AbortError' || error.code === 'ABORT_ERR'))
}

export function ensureBaseUrl(value) {
  if (typeof value !== 'string') throw groupError('invalid_url', 'URL must be a string', 400)
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw groupError('invalid_url', 'invalid base URL: ' + value, 400)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw groupError('invalid_url', 'base URL must use http or https', 400)
  }
  if (parsed.username !== '' || parsed.password !== '') throw groupError('invalid_url', 'base URL cannot contain credentials', 400)
  if (parsed.search !== '' || parsed.hash !== '') throw groupError('invalid_url', 'base URL cannot contain a query or fragment', 400)
  if (parsed.pathname !== '/' && parsed.pathname !== '') throw groupError('invalid_url', 'base URL cannot contain a path', 400)
  return parsed.origin
}

export function hostForUrl(host) {
  const value = String(host)
  return value.includes(':') && !value.startsWith('[') ? '[' + value + ']' : value
}

export function formatBaseUrl(host, port) {
  return 'http://' + hostForUrl(host) + ':' + port
}

export function parsePathSegments(pathname) {
  try {
    return pathname.split('/').filter(Boolean).map(part => decodeURIComponent(part))
  } catch {
    throw groupError('invalid_request', 'malformed URL path', 400)
  }
}
