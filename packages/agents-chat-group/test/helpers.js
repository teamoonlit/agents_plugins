import assert from 'node:assert/strict'
import { GroupHost } from '../src/core/group-host.js'
import { GroupClient } from '../src/core/group-client.js'
import { normalizeConfig } from '../src/core/config.js'

export function makeConfig(overrides = {}) {
  return normalizeConfig({
    listenHost: '127.0.0.1',
    listenPort: 0,
    sweepIntervalMs: 20,
    sseHeartbeatMs: 50,
    joinRequestsPerMinute: 10_000,
    probeTimeoutMs: 500,
    requestBodyLimitBytes: 64 * 1024,
    ...overrides,
  })
}

export async function makeHost(overrides = {}, options = {}) {
  const config = makeConfig(overrides)
  return new GroupHost({ config, logger: options.logger, clock: options.clock })
}

export function cleanupRegistry(t) {
  const tasks = []
  t.after(async () => {
    for (const task of tasks.reverse()) {
      try { await task() } catch {}
    }
  })
  return task => tasks.push(task)
}

export function waitFor(predicate, options = {}) {
  const timeout = options.timeout ?? 3000
  const interval = options.interval ?? 10
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const check = async () => {
      try {
        if (await predicate()) { resolve(); return }
      } catch (error) {
        reject(error)
        return
      }
      if (Date.now() - started >= timeout) {
        reject(new Error('timed out waiting for condition'))
        return
      }
      setTimeout(check, interval)
    }
    void check()
  })
}

export function pageTokenFromUrl(url) {
  const parsed = new URL(url)
  assert.ok(parsed.hash.startsWith('#token='), 'page URL must carry the token in a fragment')
  return decodeURIComponent(parsed.hash.slice('#token='.length))
}

export function makeCollector(options = {}) {
  const messages = []
  const controls = []
  const terminals = []
  const client = new GroupClient({
    ...options,
    onMessage: message => { messages.push(message); options.onMessage?.(message) },
    onControl: control => { controls.push(control); options.onControl?.(control) },
    onTerminal: terminal => { terminals.push(terminal); options.onTerminal?.(terminal) },
  })
  return { client, messages, controls, terminals }
}

export function groupUrl(created, suffix = '') {
  return created.localBaseUrl + '/v1/groups/' + encodeURIComponent(created.group.id) + suffix
}

export async function requestJson(url, options = {}) {
  const response = await fetch(url, options)
  let payload
  try { payload = await response.json() } catch { payload = undefined }
  return { response, payload }
}

export async function getGroupInfo(created, token = created.token) {
  const { response, payload } = await requestJson(groupUrl(created), {
    headers: { Authorization: 'Bearer ' + token },
  })
  assert.equal(response.status, 200)
  return payload.group
}

export async function sendAsHuman(created, pageToken, text, mentions = []) {
  return requestJson(groupUrl(created, '/messages'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + pageToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, mentions }),
  })
}

export function clientForCreated(created, extra = {}) {
  return makeCollector({
    groupId: created.group.id,
    title: created.group.title,
    handle: created.member.id,
    role: created.member.role,
    token: created.token,
    baseUrl: created.localBaseUrl,
    latestSeq: created.latestSeq,
    ...extra,
  })
}

export function clientForJoin(joined, extra = {}) {
  return makeCollector({
    groupId: joined.group.id,
    title: joined.group.title,
    handle: joined.member.id,
    role: joined.member.role,
    token: joined.token,
    baseUrl: joined.baseUrl,
    latestSeq: joined.latestSeq,
    ...extra,
  })
}
