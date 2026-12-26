import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const MINUTE_MS = 60_000
export const HOUR_MS = 60 * MINUTE_MS
export const DAY_MS = 24 * HOUR_MS
export const DEFAULT_CONFIG_PATH = '~/.config/agents-chat-group/config.json'

export const DEFAULT_CONFIG = Object.freeze({
  listenHost: '127.0.0.1',
  listenPort: 0,
  advertiseHosts: [],
  humanName: 'human',
  maxMembers: 16,
  maxTitleChars: 120,
  maxHandleChars: 24,
  maxDisplayNameChars: 32,
  maxMessageBytes: 32768,
  maxHistory: 200,
  historyDefault: 50,
  joinHistoryLimit: 20,
  messageRatePerMinute: 30,
  messageBurst: 10,
  autoWakeLimitPerHour: 100,
  joinRequestsPerMinute: 30,
  idleTimeoutMs: 72 * HOUR_MS,
  tombstoneTtlMs: 72 * HOUR_MS,
  sweepIntervalMs: 60_000,
  sseHeartbeatMs: 15_000,
  maxConnectionsPerMember: 2,
  maxConnectionsPerHuman: 8,
  batchWindowMs: 1000,
  probeTimeoutMs: 2000,
  requestBodyLimitBytes: 64 * 1024,
  autoStopWhenEmpty: true,
})

function expandHome(value) {
  const input = String(value ?? '')
  if (input === '~') return os.homedir()
  if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2))
  return input
}

function optionValue(options, key) {
  if (options === null || typeof options !== 'object') return undefined
  const raw = options[key]
  if (raw !== null && typeof raw === 'object' && typeof raw.get === 'function') return raw.get()
  return raw
}

export function resolveConfigPath(input = {}) {
  const options = input.options ?? {}
  const env = input.env ?? process.env
  return expandHome(options.configPath ?? env.AGENTS_CHAT_GROUP_CONFIG ?? DEFAULT_CONFIG_PATH)
}

function requireString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('agents-chat-group: config.' + name + ' must be a non-empty string')
  }
  return value.trim()
}

function requireInteger(value, name, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new Error('agents-chat-group: config.' + name + ' must be an integer between ' + minimum + ' and ' + maximum)
  }
  return number
}

function requireBoolean(value, name) {
  if (typeof value !== 'boolean') throw new Error('agents-chat-group: config.' + name + ' must be a boolean')
  return value
}

function validateAdvertiseHosts(value) {
  if (!Array.isArray(value)) throw new Error('agents-chat-group: config.advertiseHosts must be an array of hostnames or IP addresses')
  const hosts = []
  for (const entry of value) {
    if (typeof entry !== 'string') throw new Error('agents-chat-group: config.advertiseHosts entries must be strings')
    let host = entry.trim()
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
    if (host === '' || /[\s/?#]/.test(host) || host.includes('://')) {
      throw new Error('agents-chat-group: config.advertiseHosts entries must be bare hostnames or IP addresses')
    }
    if (host === '0.0.0.0' || host === '::') {
      throw new Error('agents-chat-group: config.advertiseHosts cannot contain a wildcard address')
    }
    hosts.push(host)
  }
  return [...new Set(hosts)]
}

export function normalizeConfig(rawInput, input = {}) {
  const raw = rawInput === null || rawInput === undefined ? {} : rawInput
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('agents-chat-group: config must be a JSON object')
  const options = input.options ?? {}

  const pick = (key) => {
    const override = optionValue(options, key)
    if (override !== undefined) return override
    if (Object.prototype.hasOwnProperty.call(raw, key)) return raw[key]
    return DEFAULT_CONFIG[key]
  }

  const advertiseHosts = validateAdvertiseHosts(pick('advertiseHosts'))
  const humanName = requireString(pick('humanName'), 'humanName')
  if (/[\u0000-\u001f\u007f]/.test(humanName)) throw new Error('agents-chat-group: config.humanName cannot contain control characters')
  const listenHost = requireString(pick('listenHost'), 'listenHost')
  if (/[\s/?#]/.test(listenHost) || listenHost.includes('://')) throw new Error('agents-chat-group: config.listenHost must be a bare host or address')

  const normalized = {
    listenHost,
    listenPort: requireInteger(pick('listenPort'), 'listenPort', 0, 65535),
    advertiseHosts,
    humanName,
    maxMembers: requireInteger(pick('maxMembers'), 'maxMembers', 1, 1024),
    maxTitleChars: requireInteger(pick('maxTitleChars'), 'maxTitleChars', 1, 1024),
    maxHandleChars: requireInteger(pick('maxHandleChars'), 'maxHandleChars', 1, 64),
    maxDisplayNameChars: requireInteger(pick('maxDisplayNameChars'), 'maxDisplayNameChars', 1, 128),
    maxMessageBytes: requireInteger(pick('maxMessageBytes'), 'maxMessageBytes', 1, 4 * 1024 * 1024),
    maxHistory: requireInteger(pick('maxHistory'), 'maxHistory', 1, 100_000),
    historyDefault: requireInteger(pick('historyDefault'), 'historyDefault', 1, 100_000),
    joinHistoryLimit: requireInteger(pick('joinHistoryLimit'), 'joinHistoryLimit', 0, 100_000),
    messageRatePerMinute: requireInteger(pick('messageRatePerMinute'), 'messageRatePerMinute', 1, 100_000),
    messageBurst: requireInteger(pick('messageBurst'), 'messageBurst', 1, 100_000),
    autoWakeLimitPerHour: requireInteger(pick('autoWakeLimitPerHour'), 'autoWakeLimitPerHour', 0, 1_000_000),
    joinRequestsPerMinute: requireInteger(pick('joinRequestsPerMinute'), 'joinRequestsPerMinute', 1, 1_000_000),
    idleTimeoutMs: requireInteger(pick('idleTimeoutMs'), 'idleTimeoutMs', 1, 365 * DAY_MS),
    tombstoneTtlMs: requireInteger(pick('tombstoneTtlMs'), 'tombstoneTtlMs', 1, 365 * DAY_MS),
    sweepIntervalMs: requireInteger(pick('sweepIntervalMs'), 'sweepIntervalMs', 10, 3_600_000),
    sseHeartbeatMs: requireInteger(pick('sseHeartbeatMs'), 'sseHeartbeatMs', 10, 3_600_000),
    maxConnectionsPerMember: requireInteger(pick('maxConnectionsPerMember'), 'maxConnectionsPerMember', 1, 1_000),
    maxConnectionsPerHuman: requireInteger(pick('maxConnectionsPerHuman'), 'maxConnectionsPerHuman', 1, 1_000),
    batchWindowMs: requireInteger(pick('batchWindowMs'), 'batchWindowMs', 0, 3_600_000),
    probeTimeoutMs: requireInteger(pick('probeTimeoutMs'), 'probeTimeoutMs', 50, 60_000),
    requestBodyLimitBytes: requireInteger(pick('requestBodyLimitBytes'), 'requestBodyLimitBytes', 1024, 16 * 1024 * 1024),
    autoStopWhenEmpty: requireBoolean(pick('autoStopWhenEmpty'), 'autoStopWhenEmpty'),
  }

  if (normalized.historyDefault > normalized.maxHistory) throw new Error('agents-chat-group: config.historyDefault cannot exceed maxHistory')
  if (normalized.joinHistoryLimit > normalized.maxHistory) throw new Error('agents-chat-group: config.joinHistoryLimit cannot exceed maxHistory')
  if ((normalized.listenHost === '0.0.0.0' || normalized.listenHost === '::') && normalized.advertiseHosts.length === 0) {
    throw new Error('agents-chat-group: config.advertiseHosts must name at least one reachable internal address when listenHost is a wildcard address')
  }
  if (normalized.requestBodyLimitBytes < normalized.maxMessageBytes + 4096) {
    throw new Error('agents-chat-group: config.requestBodyLimitBytes must be at least maxMessageBytes + 4096')
  }
  return normalized
}

export async function loadConfig(input = {}) {
  const options = input.options ?? {}
  const env = input.env ?? process.env
  const configPath = path.resolve(expandHome(input.configPath ?? resolveConfigPath({ options, env })))
  let raw = {}
  let loadedFromFile = false
  try {
    raw = JSON.parse(await fs.readFile(configPath, 'utf8'))
    loadedFromFile = true
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      throw new Error('agents-chat-group: cannot read config ' + configPath + ': ' + (error instanceof Error ? error.message : String(error)))
    }
  }
  return { ...normalizeConfig(raw, { options, env }), configPath, loadedFromFile }
}

export { expandHome }
