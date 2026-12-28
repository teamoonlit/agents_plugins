/**
 * DeepSeek Search and Fetch API client used by opencode-deepseek-search.
 */

import {
  FETCH_ENDPOINT,
  SEARCH_ENDPOINT,
  SEARCH_TIMEOUT_MS,
  buildEndpoint,
  normalizeSearchQuery,
  parseDeepSeekError,
} from "./helpers.js"

export class DeepSeekError extends Error {
  constructor(message, { status, code, type, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = "DeepSeekError"
    if (status !== undefined) this.status = status
    if (code !== undefined) this.code = code
    if (type !== undefined) this.type = type
  }
}

function errorMessage(error) {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === "string" && error) return error
  return String(error)
}

/**
 * Resolve the DeepSeek API key from:
 *   1. plugin option `apiKey`
 *   2. the active credential of OpenCode's `deepseek` integration
 *   3. the DEEPSEEK_API_KEY environment variable
 */
export async function resolveApiKey({ options, ctx, env = process.env } = {}) {
  const configured = typeof options?.apiKey === "string" ? options.apiKey.trim() : ""
  if (configured !== "") return configured

  try {
    const connectionApi = ctx?.integration?.connection
    if (connectionApi !== undefined) {
      const connection = await connectionApi.active("deepseek")
      if (connection !== undefined && connection !== null) {
        const credential = await connectionApi.resolve(connection)
        if (credential?.type === "key" && typeof credential.key === "string" && credential.key.trim() !== "") {
          return credential.key.trim()
        }
      }
    }
  } catch {
    // Missing integration support or unresolved credentials fall through to the env var.
  }

  const fromEnv = env?.DEEPSEEK_API_KEY
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") return fromEnv.trim()
  return undefined
}

/**
 * Create a client for DeepSeek Search/Fetch.
 *
 * The runtime fetch is used directly. In OpenCode's Bun server a selected
 * proxy is passed through the standard `proxy` request option.
 */
export function createDeepSeekClient({ options, fetchImpl, getApiKey, resolveProxy = async () => undefined, logger }) {
  const doFetch = (...args) => (fetchImpl ?? globalThis.fetch)(...args)

  async function post(tool, body, { signal, timeoutMs, label } = {}) {
    const apiKey = await getApiKey()
    if (typeof apiKey !== "string" || apiKey.trim() === "") {
      throw new DeepSeekError(
        "DEEPSEEK_API_KEY is not set. Set it in the service environment, connect DeepSeek in OpenCode, or pass the plugin option apiKey.",
      )
    }
    const endpoint = buildEndpoint(options.baseURL, tool)
    let proxy
    try {
      proxy = await resolveProxy(endpoint)
    } catch (error) {
      if (logger) logger(`could not resolve proxy: ${errorMessage(error)}`)
      proxy = undefined
    }

    const limit = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : SEARCH_TIMEOUT_MS
    const timeout = AbortSignal.timeout(limit)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    const init = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${apiKey.trim()}`,
      },
      body: JSON.stringify(body),
      signal: combined,
    }
    if (proxy !== undefined) init.proxy = proxy

    let response
    let text
    try {
      response = await doFetch(endpoint, init)
      text = await response.text()
    } catch (error) {
      if (signal?.aborted === true) throw error
      if (timeout.aborted) throw new DeepSeekError(`DeepSeek ${label} timed out after ${limit}ms`)
      throw new DeepSeekError(`DeepSeek ${label} request failed: ${errorMessage(error)}`, { cause: error })
    }

    if (!response.ok) {
      const parsed = parseDeepSeekError(response.status, text, label)
      throw new DeepSeekError(parsed.message, parsed)
    }

    try {
      return JSON.parse(text)
    } catch {
      throw new DeepSeekError(`DeepSeek ${label} returned invalid JSON (HTTP ${response.status})`)
    }
  }

  return {
    async search(query, { signal } = {}) {
      const normalized = normalizeSearchQuery(query)
      if (normalized === undefined) {
        throw new DeepSeekError("Search query must be 1 to 10000 characters and must not be blank")
      }
      const body = {
        query: normalized,
        count: options.search.count,
        need_content: options.search.needContent,
      }
      if (options.search.localization !== "") body.localization = options.search.localization
      const data = await post(SEARCH_ENDPOINT, body, { signal, label: "Search" })
      if (data === null || typeof data !== "object" || !Array.isArray(data.results)) {
        throw new DeepSeekError("DeepSeek Search returned an unexpected response: results is not an array")
      }
      return data.results
    },

    async fetchPage(url, { signal, timeoutMs } = {}) {
      const data = await post(FETCH_ENDPOINT, { url }, { signal, timeoutMs, label: "Fetch" })
      if (data === null || typeof data !== "object" || typeof data.content !== "string") {
        throw new DeepSeekError("DeepSeek Fetch returned an unexpected response: content is missing")
      }
      if (data.content.trim() === "") throw new DeepSeekError("DeepSeek Fetch returned an empty page")
      return {
        title: typeof data.title === "string" ? data.title : "",
        content: data.content,
      }
    },
  }
}
