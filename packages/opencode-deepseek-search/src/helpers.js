/**
 * Pure helpers for opencode-deepseek-search.
 *
 * No OpenCode runtime imports live here so configuration validation, result
 * mapping and failure classification can be unit tested with plain Node.js.
 */

export const DEFAULT_OPTIONS = Object.freeze({
  apiKey: undefined,
  baseURL: "https://api.deepseek.com",
  useAsDefault: true,
  search: Object.freeze({
    count: 10,
    needContent: false,
    localization: "",
  }),
  fetch: Object.freeze({
    fallback: true,
    timeoutMs: 60_000,
  }),
})

export const SEARCH_ENDPOINT = "search"
export const FETCH_ENDPOINT = "fetch"
export const SEARCH_TIMEOUT_MS = 30_000
export const MAX_URL_LENGTH = 8192
export const MAX_SEARCH_QUERY_LENGTH = 10_000

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function expectRecord(value, name) {
  if (!isRecord(value)) throw new Error(`${name} must be an object`)
  return value
}

function expectBoolean(value, name) {
  if (typeof value !== "boolean") throw new Error(`${name} must be a boolean`)
  return value
}

function expectString(value, name) {
  if (typeof value !== "string") throw new Error(`${name} must be a string`)
  return value
}

export function cloneOptions(options) {
  return {
    apiKey: options.apiKey,
    baseURL: options.baseURL,
    useAsDefault: options.useAsDefault,
    search: { ...options.search },
    fetch: { ...options.fetch },
  }
}

function normalizeBaseURL(value) {
  if (typeof value !== "string" || value.trim() === "") throw new Error("baseURL must be a non-empty URL string")
  let url
  try {
    url = new URL(value.trim())
  } catch {
    throw new Error(`baseURL is not a valid URL: ${value}`)
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("baseURL must use http:// or https://")
  if (url.username || url.password) throw new Error("baseURL must not include credentials")
  if (url.search || url.hash) throw new Error("baseURL must not include a query string or fragment")
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`
}

/**
 * Merge plugin options with defaults, then validate every field.
 * Returns a fresh plain object; never mutates the input.
 */
export function normalizeOptions(input) {
  if (input === undefined || input === null) return cloneOptions(DEFAULT_OPTIONS)
  const source = expectRecord(input, "options")

  let apiKey = DEFAULT_OPTIONS.apiKey
  if (source.apiKey !== undefined && source.apiKey !== null) {
    apiKey = expectString(source.apiKey, "apiKey").trim() || undefined
  }

  const baseURL = source.baseURL === undefined ? DEFAULT_OPTIONS.baseURL : normalizeBaseURL(source.baseURL)
  const useAsDefault = expectBoolean(source.useAsDefault ?? DEFAULT_OPTIONS.useAsDefault, "useAsDefault")

  const searchInput = source.search === undefined ? {} : expectRecord(source.search, "search")
  const count = searchInput.count ?? DEFAULT_OPTIONS.search.count
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 50) {
    throw new Error("search.count must be an integer between 1 and 50")
  }
  const search = {
    count,
    needContent: expectBoolean(
      searchInput.needContent ?? DEFAULT_OPTIONS.search.needContent,
      "search.needContent",
    ),
    localization: expectString(searchInput.localization ?? DEFAULT_OPTIONS.search.localization, "search.localization"),
  }

  const fetchInput = source.fetch === undefined ? {} : expectRecord(source.fetch, "fetch")
  const timeoutMs = fetchInput.timeoutMs ?? DEFAULT_OPTIONS.fetch.timeoutMs
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 300_000) {
    throw new Error("fetch.timeoutMs must be a number greater than 0 and at most 300000")
  }
  const fetch = {
    fallback: expectBoolean(fetchInput.fallback ?? DEFAULT_OPTIONS.fetch.fallback, "fetch.fallback"),
    timeoutMs,
  }

  return { apiKey, baseURL, useAsDefault, search, fetch }
}

/** Build the DeepSeek tools endpoint from a base URL that may or may not end in /v1. */
export function buildEndpoint(baseURL, tool) {
  const url = new URL(baseURL)
  const pathname = url.pathname.replace(/\/+$/, "")
  const prefix = /\/v\d+$/.test(pathname) ? pathname : `${pathname}/v1`
  url.pathname = `${prefix}/tools/${tool}`
  url.search = ""
  url.hash = ""
  return url.href
}

function parsePublished(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value !== "string" || value.trim() === "") return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function pickContent(item, needContent) {
  if (needContent && typeof item.content === "string" && item.content.trim() !== "") return item.content
  if (typeof item.summary === "string" && item.summary.trim() !== "") return item.summary
  if (typeof item.snippet === "string" && item.snippet.trim() !== "") return item.snippet
  return ""
}

/** Map DeepSeek Search results onto OpenCode's WebSearch.Result shape. */
export function mapSearchResults(items, { needContent = false } = {}) {
  if (!Array.isArray(items)) return []
  const results = []
  for (const item of items) {
    if (!isRecord(item)) continue
    const url = typeof item.url === "string" ? item.url.trim() : ""
    if (url === "") continue
    const title = typeof item.title === "string" && item.title.trim() !== "" ? item.title.trim() : url
    const content = pickContent(item, needContent)
    const result = { url, title, time: {} }
    if (content !== "") result.content = content
    const published = parsePublished(item.date)
    if (published !== undefined) result.time.published = published
    results.push(result)
  }
  return results
}

/**
 * Validate a URL for native fetch / DeepSeek Fetch.
 * Returns the normalized URL without its fragment, or undefined when invalid.
 */
export function normalizeFetchUrl(value) {
  if (typeof value !== "string") return undefined
  const raw = value.split("#")[0].trim()
  if (raw.length === 0 || raw.length > MAX_URL_LENGTH) return undefined
  let url
  try {
    url = new URL(raw)
  } catch {
    return undefined
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
  if (url.username || url.password) return undefined
  if (!url.hostname) return undefined
  return url.href
}

function unicodeLength(value) {
  return Array.from(value).length
}

/** DeepSeek Search requires 1-10000 Unicode characters and a non-blank query. */
export function normalizeSearchQuery(value) {
  if (typeof value !== "string") return undefined
  if (value.trim() === "") return undefined
  if (unicodeLength(value) > MAX_SEARCH_QUERY_LENGTH) return undefined
  return value
}

/**
 * Parse an error response from DeepSeek into a readable message.
 * Returns { status, code, type, message } where message is fully formatted.
 */
export function parseDeepSeekError(status, bodyText, label) {
  let parsed
  if (typeof bodyText === "string" && bodyText.trim() !== "") {
    try {
      parsed = JSON.parse(bodyText)
    } catch {
      parsed = undefined
    }
  }
  const info = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined
  const serverMessage = typeof info?.message === "string" && info.message.trim() !== "" ? info.message.trim() : undefined
  const code = typeof info?.code === "string" && info.code.trim() !== "" ? info.code.trim() : undefined
  const type = typeof info?.type === "string" && info.type.trim() !== "" ? info.type.trim() : undefined

  let detail = serverMessage
  if (detail === undefined) {
    if (status === 400) detail = "invalid request"
    else if (status === 401) detail = "API key is missing or invalid"
    else if (status === 402) detail = "insufficient balance"
    else if (status === 403) detail = "request was rejected by the safety policy"
    else if (status === 404) detail = "page could not be fetched"
    else if (status === 408) detail = "request timed out"
    else if (status === 413) detail = "request body is too large"
    else if (status === 429) detail = "rate limit exceeded"
    else if (status >= 500) detail = "server error"
    else detail = "unexpected response"
  }

  const codePart = code === undefined ? "" : `, ${code}`
  return {
    status,
    code,
    type,
    message: `DeepSeek ${label} failed (HTTP ${status}${codePart}): ${truncate(detail, 500)}`,
  }
}

export function truncate(value, maxLength) {
  if (typeof value !== "string") return ""
  if (value.length <= maxLength) return value
  return `${value.slice(0, Math.max(0, maxLength - 1))}…`
}

const NESTED_ERROR_KEYS = [
  "error",
  "cause",
  "reason",
  "failure",
  "original",
  "originalError",
  "reasons",
  "failures",
  "defects",
  "interruptors",
  "details",
  "value",
]

/** Visit an error and common nested error fields without walking arbitrary data. */
function walkErrorGraph(root, visit, { maxDepth = 8, maxNodes = 200 } = {}) {
  const seen = new Set()
  let visited = 0
  const queue = [{ value: root, depth: 0 }]
  while (queue.length > 0 && visited < maxNodes) {
    const { value, depth } = queue.shift()
    if (value === null || value === undefined) continue
    if (typeof value === "string") {
      if (visit(value) === false) return
      continue
    }
    if (typeof value !== "object") continue
    if (seen.has(value)) continue
    seen.add(value)
    visited += 1
    visit(value)
    if (depth >= maxDepth) continue
    if (Array.isArray(value)) {
      for (const item of value) queue.push({ value: item, depth: depth + 1 })
      continue
    }
    for (const key of NESTED_ERROR_KEYS) {
      if (key in value && value[key] !== value) queue.push({ value: value[key], depth: depth + 1 })
    }
  }
}

/** True when any error in the chain is an OpenCode permission failure. */
export function isPermissionError(error) {
  let found = false
  walkErrorGraph(error, (value) => {
    if (typeof value !== "object") return
    const tag = typeof value._tag === "string" ? value._tag : ""
    const name = typeof value.name === "string" ? value.name : ""
    if (tag.startsWith("Permission.") || name.startsWith("Permission.")) {
      found = true
      return false
    }
    if (typeof value.constructor === "function" && value.constructor.name?.startsWith("Permission.")) {
      found = true
      return false
    }
  })
  return found
}

/** Build a compact human-readable description from an error chain. */
export function describeError(error, { maxLength = 1_000 } = {}) {
  const messages = []
  const push = (text) => {
    const trimmed = text.trim()
    if (trimmed === "" || messages.includes(trimmed)) return
    messages.push(trimmed)
  }
  walkErrorGraph(error, (value) => {
    if (typeof value === "string") {
      push(value)
      return messages.length >= 3 ? false : undefined
    }
    if (messages.length >= 3) return false
    if (typeof value.message === "string") push(value.message)
    return messages.length >= 3 ? false : undefined
  })
  if (messages.length === 0) return "unknown error"
  return truncate(messages.join(": "), maxLength)
}

/**
 * Decide whether a failed native webfetch should be retried through DeepSeek Fetch.
 * Skipped for user aborts, permission failures and invalid URLs.
 */
export function shouldFallbackFetch(error, { url, signal } = {}) {
  if (signal?.aborted === true) return false
  if (isPermissionError(error)) return false
  if (normalizeFetchUrl(url) === undefined) return false
  return true
}
