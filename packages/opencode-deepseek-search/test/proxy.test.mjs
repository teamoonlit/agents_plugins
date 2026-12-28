import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import {
  bypassesProxy,
  normalizeProxyUrl,
  pickProxyForUrl,
  proxyEnv,
  readServiceEnv,
  resolveProxy,
  serviceConfigPath,
} from "../src/proxy.js"

const enoent = () => {
  const error = new Error("ENOENT")
  error.code = "ENOENT"
  throw error
}

function tempHome(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "deepseek-search-proxy-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeServiceFile(configHome, value) {
  const dir = path.join(configHome, "opencode")
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, "service.json")
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value))
  return file
}

test("serviceConfigPath: honors XDG_CONFIG_HOME and falls back to ~/.config", () => {
  assert.equal(
    serviceConfigPath({ XDG_CONFIG_HOME: "/custom/cfg" }, "/home/me"),
    "/custom/cfg/opencode/service.json",
  )
  assert.equal(serviceConfigPath({}, "/home/me"), "/home/me/.config/opencode/service.json")
  assert.equal(serviceConfigPath({ XDG_CONFIG_HOME: "   " }, "/home/me"), "/home/me/.config/opencode/service.json")
})

test("readServiceEnv: reads string env values and ignores missing or malformed files", (t) => {
  const dir = tempHome(t)
  assert.deepEqual(readServiceEnv({ env: { XDG_CONFIG_HOME: dir } }), {})

  writeServiceFile(dir, { env: { HTTPS_PROXY: "http://127.0.0.1:7890", NUMBER: 5, NO_PROXY: "localhost" } })
  assert.deepEqual(readServiceEnv({ env: { XDG_CONFIG_HOME: dir } }), {
    HTTPS_PROXY: "http://127.0.0.1:7890",
    NO_PROXY: "localhost",
  })

  writeServiceFile(dir, "{ not json")
  assert.deepEqual(readServiceEnv({ env: { XDG_CONFIG_HOME: dir } }), {})

  writeServiceFile(dir, { env: ["HTTPS_PROXY"] })
  assert.deepEqual(readServiceEnv({ env: { XDG_CONFIG_HOME: dir } }), {})

  writeServiceFile(dir, null)
  assert.deepEqual(readServiceEnv({ env: { XDG_CONFIG_HOME: dir } }), {})

  assert.deepEqual(readServiceEnv({ env: { XDG_CONFIG_HOME: dir }, readFile: enoent }), {})
})

test("proxyEnv: service.json env overrides process proxy variables", (t) => {
  const dir = tempHome(t)
  writeServiceFile(dir, {
    env: { https_proxy: "http://127.0.0.1:7891", NO_PROXY: "internal.test" },
  })
  const env = proxyEnv({
    env: {
      XDG_CONFIG_HOME: dir,
      HTTPS_PROXY: "http://127.0.0.1:7890",
      HTTP_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "localhost",
      UNRELATED: "x",
    },
  })
  assert.deepEqual(env, {
    HTTPS_PROXY: "http://127.0.0.1:7890",
    https_proxy: "http://127.0.0.1:7891",
    HTTP_PROXY: "http://127.0.0.1:7890",
    NO_PROXY: "internal.test",
  })
})

test("normalizeProxyUrl: adds a default scheme and accepts http/https/socks proxies", () => {
  assert.equal(normalizeProxyUrl("127.0.0.1:7890"), "http://127.0.0.1:7890")
  assert.equal(normalizeProxyUrl(" http://127.0.0.1:7890 "), "http://127.0.0.1:7890")
  assert.equal(normalizeProxyUrl("http://user:pass@proxy.test:8080"), "http://user:pass@proxy.test:8080")
  assert.equal(normalizeProxyUrl("https://proxy.test:8443"), "https://proxy.test:8443")
  assert.equal(normalizeProxyUrl("socks5h://127.0.0.1:1080"), "socks5h://127.0.0.1:1080")
  assert.equal(normalizeProxyUrl("ftp://127.0.0.1:21"), undefined)
  assert.equal(normalizeProxyUrl("http://"), undefined)
  assert.equal(normalizeProxyUrl(""), undefined)
  assert.equal(normalizeProxyUrl(123), undefined)
})

test("pickProxyForUrl: chooses protocol-specific variables with ALL_PROXY fallback", () => {
  assert.equal(
    pickProxyForUrl("https://api.deepseek.com/v1/tools/search", { HTTPS_PROXY: "http://127.0.0.1:7890" }),
    "http://127.0.0.1:7890",
  )
  assert.equal(pickProxyForUrl("https://api.deepseek.com", { HTTP_PROXY: "http://127.0.0.1:7890" }), undefined)
  assert.equal(
    pickProxyForUrl("http://api.deepseek.com", { HTTP_PROXY: "http://127.0.0.1:7890" }),
    "http://127.0.0.1:7890",
  )
  assert.equal(pickProxyForUrl("http://api.deepseek.com", { HTTPS_PROXY: "http://127.0.0.1:7890" }), undefined)
  assert.equal(
    pickProxyForUrl("https://api.deepseek.com", { ALL_PROXY: "socks5://127.0.0.1:1080" }),
    "socks5://127.0.0.1:1080",
  )
  assert.equal(
    pickProxyForUrl("http://api.deepseek.com", { all_proxy: "127.0.0.1:1080" }),
    "http://127.0.0.1:1080",
  )
  assert.equal(
    pickProxyForUrl("https://api.deepseek.com", { https_proxy: "http://127.0.0.1:7890", HTTPS_PROXY: "http://127.0.0.1:1" }),
    "http://127.0.0.1:1",
  )
  assert.equal(pickProxyForUrl("https://api.deepseek.com", { HTTPS_PROXY: "ftp://bad" }), undefined)
  assert.equal(pickProxyForUrl("wss://api.deepseek.com", { HTTPS_PROXY: "http://127.0.0.1:7890" }), undefined)
  assert.equal(pickProxyForUrl("not a url", { HTTPS_PROXY: "http://127.0.0.1:7890" }), undefined)
  assert.equal(pickProxyForUrl("https://api.deepseek.com", {}), undefined)
})

test("bypassesProxy: matches exact hosts, subdomains, ports, wildcards and IPv6", () => {
  assert.equal(bypassesProxy("https://api.deepseek.com", "localhost"), false)
  assert.equal(bypassesProxy("https://api.deepseek.com/v1", "api.deepseek.com"), true)
  assert.equal(bypassesProxy("https://api.deepseek.com/v1", "API.DEEPSEEK.COM"), true)
  assert.equal(bypassesProxy("https://sub.api.deepseek.com", "deepseek.com"), true)
  assert.equal(bypassesProxy("https://sub.api.deepseek.com", ".deepseek.com"), true)
  assert.equal(bypassesProxy("https://sub.api.deepseek.com", "*.deepseek.com"), true)
  assert.equal(bypassesProxy("https://deepseek.com", ".deepseek.com"), true)
  assert.equal(bypassesProxy("https://evil-deepseek.com", "deepseek.com"), false)
  assert.equal(bypassesProxy("https://api.deepseek.com", "a.test, api.deepseek.com ,b.test"), true)
  assert.equal(bypassesProxy("https://api.deepseek.com", "*"), true)
  assert.equal(bypassesProxy("https://api.deepseek.com:8443", "api.deepseek.com:8443"), true)
  assert.equal(bypassesProxy("https://api.deepseek.com:8443", "api.deepseek.com:443"), false)
  assert.equal(bypassesProxy("https://api.deepseek.com", "api.deepseek.com:443"), true)
  assert.equal(bypassesProxy("http://api.deepseek.com", "api.deepseek.com:80"), true)
  assert.equal(bypassesProxy("http://[::1]:7890", "[::1]"), true)
  assert.equal(bypassesProxy("http://[::1]:7890", "::1"), true)
  assert.equal(bypassesProxy("http://[2001:db8::1]:7890", "[2001:db8::1]:7890"), true)
  assert.equal(bypassesProxy("http://[2001:db8::1]:7890", "[2001:db8::2]"), false)
  assert.equal(bypassesProxy("https://api.deepseek.com", ""), false)
  assert.equal(bypassesProxy("not a url", "*"), false)
})

test("pickProxyForUrl: NO_PROXY bypasses the configured proxy", () => {
  const env = {
    HTTPS_PROXY: "http://127.0.0.1:7890",
    HTTPS_PROXY_LOWER: "ignored",
    NO_PROXY: "localhost, .internal.test, api.deepseek.com:443",
  }
  assert.equal(pickProxyForUrl("https://api.deepseek.com/v1/tools/search", env), undefined)
  assert.equal(pickProxyForUrl("https://sub.internal.test/a", env), undefined)
  assert.equal(pickProxyForUrl("https://api.deepseek.com:8443", env), "http://127.0.0.1:7890")
  assert.equal(pickProxyForUrl("https://other.example.com", env), "http://127.0.0.1:7890")
  assert.equal(
    pickProxyForUrl("https://api.deepseek.com", { HTTPS_PROXY: "http://127.0.0.1:7890", no_proxy: "*" }),
    undefined,
  )
})

test("resolveProxy: automatically uses service.json proxy when present", (t) => {
  const dir = tempHome(t)
  const env = { XDG_CONFIG_HOME: dir }
  assert.equal(resolveProxy("https://api.deepseek.com/v1/tools/search", { env, home: dir }), undefined)

  writeServiceFile(dir, { hostname: "0.0.0.0", password: "secret", port: 4096 })
  assert.equal(resolveProxy("https://api.deepseek.com/v1/tools/search", { env, home: dir }), undefined)

  writeServiceFile(dir, { env: { HTTPS_PROXY: "http://127.0.0.1:7890", NO_PROXY: "localhost" } })
  assert.equal(
    resolveProxy("https://api.deepseek.com/v1/tools/search", { env, home: dir }),
    "http://127.0.0.1:7890",
  )
  assert.equal(resolveProxy("http://api.deepseek.com/v1/tools/search", { env, home: dir }), undefined)
  assert.equal(resolveProxy("https://localhost:4096/api", { env, home: dir }), undefined)
})

test("resolveProxy: falls back to process env only when service.json has no proxy", (t) => {
  const dir = tempHome(t)
  const env = { XDG_CONFIG_HOME: dir, HTTPS_PROXY: "http://127.0.0.1:7890" }
  assert.equal(resolveProxy("https://api.deepseek.com", { env, home: dir }), "http://127.0.0.1:7890")

  const processNoProxy = { ...env, NO_PROXY: "api.deepseek.com" }
  assert.equal(resolveProxy("https://api.deepseek.com", { env: processNoProxy, home: dir }), undefined)

  writeServiceFile(dir, { env: { HTTPS_PROXY: "http://127.0.0.1:7891" } })
  assert.equal(resolveProxy("https://api.deepseek.com", { env, home: dir }), "http://127.0.0.1:7891")
  assert.equal(resolveProxy("https://api.deepseek.com", { env: processNoProxy, home: dir }), undefined)

  writeServiceFile(dir, { env: { NO_PROXY: "api.deepseek.com" } })
  assert.equal(resolveProxy("https://api.deepseek.com", { env, home: dir }), undefined)
})
