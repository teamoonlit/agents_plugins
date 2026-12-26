import { Buffer } from 'node:buffer'
import { GroupError, ensureBaseUrl, groupError } from './util.js'

export const PROTOCOL_VERSION = 2
export const JOIN_KEY_PREFIX = 'acg2.'
export const RESERVED_HANDLES = new Set(['all', 'everyone', 'here', 'human'])
export const CLOSED_MESSAGE = '该临时群已注销，不要重试，也不要再向该群发送消息；如任务有未完成部分，请在本会话中说明。'
const HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]*$/

export function closedMessage() {
  return CLOSED_MESSAGE
}

export function normalizeHandle(raw, options = {}) {
  const maxLength = options.maxLength ?? 24
  if (typeof raw !== 'string') throw groupError('invalid_handle', 'handle must be a string')
  let value = raw.trim().toLowerCase()
  if (value.startsWith('@')) value = value.slice(1)
  if (value.length === 0 || value.length > maxLength) {
    throw groupError('invalid_handle', 'handle must be 1 to ' + maxLength + ' characters')
  }
  if (!HANDLE_PATTERN.test(value)) {
    throw groupError('invalid_handle', 'handle must start with a letter or digit and contain only lowercase letters, digits, hyphens and underscores')
  }
  if (RESERVED_HANDLES.has(value)) throw groupError('invalid_handle', 'handle is reserved: ' + value)
  return value
}

export function normalizeTitle(raw, options = {}) {
  const maxChars = options.maxChars ?? 120
  if (typeof raw !== 'string') throw groupError('invalid_title', 'group title must be a string')
  const title = raw.trim()
  if (title.length === 0) throw groupError('invalid_title', 'group title cannot be empty')
  if ([...title].length > maxChars) throw groupError('invalid_title', 'group title cannot exceed ' + maxChars + ' characters')
  if (/[\u0000-\u001f\u007f]/.test(title)) throw groupError('invalid_title', 'group title cannot contain control characters')
  return title
}

export function normalizeDisplayName(raw, options = {}) {
  const maxChars = options.maxChars ?? 32
  if (typeof raw !== 'string') throw groupError('invalid_display_name', 'display name must be a string')
  const trimmed = raw.trim()
  if (trimmed === '') throw groupError('invalid_display_name', 'display name cannot be empty')
  if (/[\u0000-\u001f\u007f-\u009f]/.test(trimmed)) {
    throw groupError('invalid_display_name', 'display name cannot contain control characters')
  }
  const value = trimmed.replace(/\s+/g, ' ')
  if ([...value].length > maxChars) {
    throw groupError('invalid_display_name', 'display name cannot exceed ' + maxChars + ' characters')
  }
  return value
}

export function normalizeMessageText(raw, options = {}) {
  const maxBytes = options.maxBytes ?? 32768
  if (typeof raw !== 'string') throw groupError('invalid_message', 'message text must be a string')
  if (raw.trim() === '') throw groupError('invalid_message', 'message text cannot be empty')
  const bytes = Buffer.byteLength(raw, 'utf8')
  if (bytes > maxBytes) throw groupError('message_too_large', 'message text exceeds ' + maxBytes + ' bytes', 413)
  return raw
}

export function normalizeMentions(raw, options = {}) {
  const maxLength = options.maxLength ?? 24
  const maxCount = options.maxCount ?? 64
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw groupError('invalid_mentions', 'mentions must be an array of member ids')
  if (raw.length > maxCount) throw groupError('invalid_mentions', 'too many mentions')
  const seen = new Set()
  for (const entry of raw) {
    if (typeof entry !== 'string') throw groupError('invalid_mentions', 'mentions must be strings')
    let handle
    try {
      handle = normalizeHandle(entry, { maxLength })
    } catch {
      throw groupError('invalid_mentions', 'mentions contains an invalid or reserved handle', 400)
    }
    if (handle !== options.selfHandle) seen.add(handle)
  }
  return [...seen]
}

export function encodeJoinKey(joinKey) {
  const payload = {
    v: PROTOCOL_VERSION,
    groupId: joinKey.groupId,
    token: joinKey.token,
    urls: joinKey.urls,
  }
  return JOIN_KEY_PREFIX + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

export function decodeJoinKey(code, options = {}) {
  if (typeof code !== 'string' || code.length > (options.maxLength ?? 8192)) {
    throw groupError('invalid_join_key', 'join key must be a single acg2.… string')
  }
  const value = code.trim()
  if (!value.startsWith(JOIN_KEY_PREFIX)) throw groupError('invalid_join_key', 'join key must start with acg2.')
  let payload
  try {
    payload = JSON.parse(Buffer.from(value.slice(JOIN_KEY_PREFIX.length), 'base64url').toString('utf8'))
  } catch {
    throw groupError('invalid_join_key', 'join key is malformed')
  }
  if (!payload || typeof payload !== 'object') throw groupError('invalid_join_key', 'join key is malformed')
  if (payload.v !== PROTOCOL_VERSION) throw groupError('invalid_join_key', 'unsupported join key version')
  if (typeof payload.groupId !== 'string' || payload.groupId.length === 0 || payload.groupId.length > 128) {
    throw groupError('invalid_join_key', 'join key has an invalid group id')
  }
  if (typeof payload.token !== 'string' || payload.token.length < 16 || payload.token.length > 512) {
    throw groupError('invalid_join_key', 'join key has an invalid token')
  }
  if (!Array.isArray(payload.urls) || payload.urls.length === 0 || payload.urls.length > 16) {
    throw groupError('invalid_join_key', 'join key must include at least one base URL')
  }
  const urls = []
  for (const entry of payload.urls) {
    let base
    try {
      base = ensureBaseUrl(entry)
    } catch {
      throw groupError('invalid_join_key', 'join key contains an invalid base URL')
    }
    if (!urls.includes(base)) urls.push(base)
  }
  return { version: PROTOCOL_VERSION, groupId: payload.groupId, token: payload.token, urls }
}

export function buildWakeEnvelope({ group, messages }) {
  const lines = [
    '[agent-chat-group v1]',
    'group_id: ' + group.id,
    'group_title: ' + group.title,
    'message_count: ' + messages.length,
    '',
  ]
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    const from = message.from.kind === 'human' ? 'human' : '@' + message.from.id + (message.from.displayName ? ' (' + message.from.displayName + ')' : '')
    const mentionDetails = Array.isArray(message.mentionDetails) ? message.mentionDetails : []
    const mentions = message.mentions.length === 0
      ? 'none'
      : message.mentions.map(handle => {
        const detail = mentionDetails.find(item => item.id === handle)
        return '@' + handle + (detail && detail.displayName ? ' (' + detail.displayName + ')' : '')
      }).join(', ')
    lines.push('message ' + (index + 1) + ':')
    lines.push('message_id: ' + message.id)
    lines.push('seq: ' + message.seq)
    lines.push('from: ' + from)
    lines.push('mentions: ' + mentions)
    lines.push('created_at: ' + new Date(message.createdAt).toISOString())
    lines.push('text:')
    lines.push(message.text)
    lines.push('')
  }
  return lines.join('\n')
}

export function publicMessage(message) {
  return {
    id: message.id,
    seq: message.seq,
    groupId: message.groupId,
    from: { ...message.from },
    text: message.text,
    mentions: [...message.mentions],
    mentionDetails: Array.isArray(message.mentionDetails) ? message.mentionDetails.map(item => ({ ...item })) : [],
    wakes: [...message.wakes],
    createdAt: message.createdAt,
  }
}

export function serializeError(error) {
  if (error instanceof GroupError) return { ok: false, code: error.code, message: error.message, ...error.extra }
  return { ok: false, code: 'internal_error', message: error instanceof Error ? error.message : String(error) }
}
