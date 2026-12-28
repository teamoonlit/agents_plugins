/**
 * Automatic proxy selection for requests made by opencode-deepseek-search.
 *
 * OpenCode stores its background service configuration in
 * `$XDG_CONFIG_HOME/opencode/service.json` (usually
 * `~/.config/opencode/service.json`). Its optional `env` object can contain
 * `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY` and `NO_PROXY`, for example after
 * `opencode service set env HTTPS_PROXY http://127.0.0.1:7890`.
 */

import { readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

const PROXY_KEYS = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
]

const ALLOWED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:", "socks4:", "socks4a:"])

export function serviceConfigPath(env = process.env, home = os.homedir()) {
  const configHome =
    typeof env.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME.trim() !== ""
      ? env.XDG_CONFIG_HOME
      : path.join(home, ".config")
  return path.join(configHome, "opencode", "service.json")
}

/** Read the `env` object from service.json. Missing or malformed files yield {}. */
export function readServiceEnv({ env = process.env, home = os.homedir(), readFile = readFileSync } = {}) {
  const file = serviceConfigPath(env, home)
  let text
  try {
    text = readFile(file, "utf8")
  } catch {
    return {}
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return {}
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {}
  const value = parsed.env
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {}
  const result = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") result[key] = entry
  }
  return result
}

/** Merge the process environment with proxy-related values from service.json. */
export function proxyEnv({ env = process.env, home = os.homedir(), readFile = readFileSync } = {}) {
  const merged = {}
  for (const key of PROXY_KEYS) {
    const value = env?.[key]
    if (typeof value === "string" && value.trim() !== "") merged[key] = value.trim()
  }
  const serviceEnv = readServiceEnv({ env, home, readFile })
  for (const key of PROXY_KEYS) {
    const value = serviceEnv[key]
    if (typeof value === "string" && value.trim() !== "") merged[key] = value.trim()
  }
  return merged
}

function firstValue(env, keys) {
  for (const key of keys) {
    const value = env[key]
    if (typeof value === "string" && value.trim() !== "") return value.trim()
  }
  return undefined
}

export function normalizeProxyUrl(value) {
  if (typeof value !== "string") return undefined
  const raw = value.trim()
  if (raw === "") return undefined
  const candidate = raw.includes("://") ? raw : `http://${raw}`
  let url
  try {
    url = new URL(candidate)
  } catch {
    return undefined
  }
  if (!ALLOWED_PROXY_PROTOCOLS.has(url.protocol)) return undefined
  if (!url.hostname) return undefined
  return candidate
}

function splitHostPort(entry) {
  if (entry.startsWith("[")) {
    const close = entry.indexOf("]")
    if (close < 0) return { host: entry, port: undefined }
    const host = entry.slice(1, close)
    const rest = entry.slice(close + 1)
    if (rest.startsWith(":")) return { host, port: rest.slice(1) }
    return { host, port: undefined }
  }
  const firstColon = entry.indexOf(":")
  const lastColon = entry.lastIndexOf(":")
  if (firstColon >= 0 && firstColon === lastColon) {
    return { host: entry.slice(0, firstColon), port: entry.slice(firstColon + 1) }
  }
  return { host: entry, port: undefined }
}

/** Check a target URL against a NO_PROXY style list. */
export function bypassesProxy(targetUrl, noProxy) {
  if (typeof noProxy !== "string" || noProxy.trim() === "") return false
  let url
  try {
    url = new URL(targetUrl)
  } catch {
    return false
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "")
  const port = url.port || (url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "")
  if (hostname === "") return false

  for (const rawEntry of noProxy.split(/[,\s]+/)) {
    let entry = rawEntry.trim().toLowerCase()
    if (entry === "") continue
    if (entry === "*") return true
    entry = entry.replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    const { host: rawHost, port: entryPort } = splitHostPort(entry)
    if (entryPort !== undefined && entryPort !== "" && entryPort !== port) continue
    let host = rawHost
    if (host.startsWith("*.")) host = host.slice(2)
    else host = host.replace(/^\./, "")
    host = host.replace(/\.$/, "")
    if (host === "") continue
    if (hostname === host || hostname.endsWith(`.${host}`)) return true
  }
  return false
}

/** Pick the proxy URL for a target, honoring protocol-specific variables and NO_PROXY. */
export function pickProxyForUrl(targetUrl, env) {
  let url
  try {
    url = new URL(targetUrl)
  } catch {
    return undefined
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
  if (bypassesProxy(targetUrl, firstValue(env, ["NO_PROXY", "no_proxy"]))) return undefined

  const keys =
    url.protocol === "https:"
      ? [
          ["HTTPS_PROXY", "https_proxy"],
          ["ALL_PROXY", "all_proxy"],
        ]
      : [
          ["HTTP_PROXY", "http_proxy"],
          ["ALL_PROXY", "all_proxy"],
        ]
  for (const names of keys) {
    const value = firstValue(env, names)
    if (value === undefined) continue
    const proxy = normalizeProxyUrl(value)
    if (proxy !== undefined) return proxy
  }
  return undefined
}

/**
 * Resolve the proxy for one request.
 * Automatically uses the proxy from service.json env (falling back to the
 * process env) when present, and returns undefined when none is configured.
 */
export function resolveProxy(targetUrl, { env = process.env, home = os.homedir(), readFile = readFileSync } = {}) {
  return pickProxyForUrl(targetUrl, proxyEnv({ env, home, readFile }))
}
