import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import plugin from "../src/index.js"
import { DeepSeekError } from "../src/deepseek.js"
import { captureWarnings, createFakeContext } from "./fake.mjs"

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

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  }
}

/**
 * Set up an isolated environment (temp XDG config, clean proxy/API env,
 * stubbed global fetch, fake OpenCode context), run plugin.setup, then clean up.
 */
async function withHarness(spec, fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "deepseek-search-test-"))
  const savedEnv = new Map()
  const envKeys = new Set([
    ...PROXY_KEYS,
    "XDG_CONFIG_HOME",
    "DEEPSEEK_API_KEY",
    ...Object.keys(spec.env ?? {}),
  ])
  for (const key of envKeys) {
    savedEnv.set(key, process.env[key])
    delete process.env[key]
  }
  process.env.XDG_CONFIG_HOME = dir
  for (const [key, value] of Object.entries(spec.env ?? {})) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  if (spec.serviceConfig !== undefined) {
    mkdirSync(path.join(dir, "opencode"), { recursive: true })
    writeFileSync(path.join(dir, "opencode", "service.json"), JSON.stringify(spec.serviceConfig))
  }

  const originalFetch = globalThis.fetch
  const fetchCalls = []
  globalThis.fetch = async (url, init) => {
    const entry = { url: String(url), init }
    fetchCalls.push(entry)
    if (spec.fetchImpl === undefined) throw new Error("unexpected fetch call")
    return await spec.fetchImpl(entry.url, init, entry)
  }

  const nativeCalls = []
  const defaultNative = async (input) => {
    nativeCalls.push(input)
    return { output: { contentType: "text/plain", output: "native ok" }, content: "native ok" }
  }
  const native = spec.native ?? defaultNative
  const tools =
    spec.tools === undefined ? [{ id: "webfetch", name: "webfetch", execute: native }] : spec.tools
  const fake = createFakeContext({
    options: spec.options,
    tools,
    integration: spec.integration,
    lazyTools: spec.lazyTools,
  })

  let cleanup
  try {
    await captureWarnings(async (warnings) => {
      cleanup = await plugin.setup(fake.ctx)
      try {
        await fn({ ...fake, warnings, cleanup, fetchCalls, nativeCalls, native, dir })
      } finally {
        await cleanup?.()
      }
    })
  } finally {
    globalThis.fetch = originalFetch
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
}

const signal = () => new AbortController().signal

test("setup: registers the DeepSeek websearch provider and selects it by default", async () => {
  await withHarness({}, async ({ websearch, warnings }) => {
    const providers = websearch.providers()
    assert.equal(providers.length, 1)
    assert.equal(providers[0].id, "deepseek")
    assert.equal(providers[0].name, "DeepSeek")
    assert.equal(typeof providers[0].execute, "function")
    assert.equal(websearch.getDefault(), "deepseek")
    assert.deepEqual(warnings, [])
  })
})

test("setup: useAsDefault false registers the provider without changing the selection", async () => {
  await withHarness({ options: { useAsDefault: false } }, async ({ websearch }) => {
    assert.equal(websearch.providers().length, 1)
    assert.equal(websearch.getDefault(), undefined)
  })
})

test("setup: invalid options warn and fall back to defaults", async () => {
  await withHarness(
    {
      options: { useAsDefault: false, search: { count: 0 } },
      env: { DEEPSEEK_API_KEY: "sk-env" },
      fetchImpl: async () => response(200, { results: [] }),
    },
    async ({ websearch, warnings, fetchCalls }) => {
      assert.ok(warnings.some((line) => line.includes("invalid plugin options")))
      assert.equal(websearch.getDefault(), "deepseek")
      const provider = websearch.getProvider("deepseek")
      await provider.execute({ query: "fallback defaults" }, { signal: signal() })
      assert.deepEqual(JSON.parse(fetchCalls[0].init.body), {
        query: "fallback defaults",
        count: 10,
        need_content: false,
      })
    },
  )
})

test("search: calls DeepSeek Search, maps results and uses service.json proxy automatically", async () => {
  await withHarness(
    {
      options: { search: { count: 3, needContent: true, localization: "1.2.3.4" } },
      env: { DEEPSEEK_API_KEY: "sk-env" },
      serviceConfig: {
        hostname: "0.0.0.0",
        password: "secret",
        port: 4096,
        env: { HTTPS_PROXY: "http://127.0.0.1:7890", NO_PROXY: "localhost" },
      },
      fetchImpl: async () =>
        response(200, {
          results: [
            {
              url: "https://example.com/v4",
              title: "DeepSeek V4",
              summary: "summary text",
              content: "# Full\ntext",
              date: "2026-06-01T00:00:00+00:00",
            },
            { url: "https://example.com/summary", title: "", summary: "only summary", content: "" },
          ],
        }),
    },
    async ({ websearch, fetchCalls }) => {
      const provider = websearch.getProvider("deepseek")
      const results = await provider.execute({ query: "DeepSeek V4" }, { signal: signal() })
      assert.deepEqual(results, [
        {
          url: "https://example.com/v4",
          title: "DeepSeek V4",
          content: "# Full\ntext",
          time: { published: Date.parse("2026-06-01T00:00:00+00:00") },
        },
        { url: "https://example.com/summary", title: "https://example.com/summary", content: "only summary", time: {} },
      ])
      assert.equal(fetchCalls.length, 1)
      const [{ url, init }] = fetchCalls
      assert.equal(url, "https://api.deepseek.com/v1/tools/search")
      assert.equal(init.method, "POST")
      assert.equal(init.proxy, "http://127.0.0.1:7890")
      assert.equal(init.headers.Authorization, "Bearer sk-env")
      assert.equal(init.headers["Content-Type"], "application/json")
      assert.deepEqual(JSON.parse(init.body), {
        query: "DeepSeek V4",
        count: 3,
        need_content: true,
        localization: "1.2.3.4",
      })
    },
  )
})

test("search: omits proxy when service.json has none and reuses the active DeepSeek credential", async () => {
  const connections = []
  const integration = {
    connection: {
      active: async (id) => {
        connections.push(id)
        return { id: "deepseek-connection" }
      },
      resolve: async () => ({ type: "key", key: "sk-integration" }),
    },
  }
  await withHarness(
    {
      env: { DEEPSEEK_API_KEY: "sk-env" },
      integration,
      fetchImpl: async () => response(200, { results: [] }),
    },
    async ({ websearch, fetchCalls }) => {
      const provider = websearch.getProvider("deepseek")
      const results = await provider.execute({ query: "credential reuse" }, { signal: signal() })
      assert.deepEqual(results, [])
      assert.deepEqual(connections, ["deepseek"])
      const [{ init }] = fetchCalls
      assert.equal(init.headers.Authorization, "Bearer sk-integration")
      assert.equal("proxy" in init, false)
      assert.deepEqual(JSON.parse(init.body), { query: "credential reuse", count: 10, need_content: false })
    },
  )
})

test("search: returns an empty list for no results and reports errors", async () => {
  let call = 0
  await withHarness(
    {
      env: { DEEPSEEK_API_KEY: "sk-env" },
      fetchImpl: async () => {
        call += 1
        if (call === 1) return response(200, { results: [] })
        return response(401, { error: { message: "Authentication Fails" } })
      },
    },
    async ({ websearch, warnings }) => {
      const provider = websearch.getProvider("deepseek")
      assert.deepEqual(await provider.execute({ query: "nothing" }, { signal: signal() }), [])
      await assert.rejects(provider.execute({ query: "unauthorized" }, { signal: signal() }), /Authentication Fails/)
      assert.ok(warnings.some((line) => line.includes("search request failed")))
    },
  )
})

test("webfetch: native success is returned unchanged and DeepSeek is not called", async () => {
  const nativeResult = { output: { contentType: "text/html", output: "converted" }, content: "converted" }
  await withHarness(
    {
      env: { DEEPSEEK_API_KEY: "sk-env" },
      native: async () => nativeResult,
      fetchImpl: async () => {
        throw new Error("DeepSeek should not be called")
      },
    },
    async ({ tool, fetchCalls }) => {
      const wrapped = tool.getTool("webfetch")
      const result = await wrapped.execute({ url: "https://example.com", format: "markdown" }, { signal: signal() })
      assert.equal(result, nativeResult)
      assert.equal(fetchCalls.length, 0)
    },
  )
})

test("webfetch: native failure falls back to DeepSeek Fetch once and returns markdown output", async () => {
  await withHarness(
    {
      env: { DEEPSEEK_API_KEY: "sk-env" },
      native: async () => {
        throw new Error("Request timed out")
      },
      fetchImpl: async () => response(200, { title: "Example", content: "# Example\n\nBody" }),
    },
    async ({ tool, fetchCalls }) => {
      const wrapped = tool.getTool("webfetch")
      const progress = []
      const result = await wrapped.execute(
        { url: "https://example.com/page#section", format: "html", timeout: 5 },
        { signal: signal(), progress: async (update) => progress.push(update) },
      )
      assert.deepEqual(result, {
        output: { contentType: "text/markdown", output: "# Example\n\nBody" },
        content: "# Example\n\nBody",
        metadata: { contentType: "text/markdown", source: "deepseek", title: "Example" },
      })
      assert.equal(progress.length, 1)
      assert.match(progress[0].status, /DeepSeek Fetch/)
      assert.equal(fetchCalls.length, 1)
      const [{ url, init }] = fetchCalls
      assert.equal(url, "https://api.deepseek.com/v1/tools/fetch")
      assert.equal(init.method, "POST")
      assert.equal(init.headers.Authorization, "Bearer sk-env")
      assert.deepEqual(JSON.parse(init.body), { url: "https://example.com/page" })
      assert.ok(init.signal instanceof AbortSignal)
    },
  )
})

test("webfetch: fallback uses the proxy from service.json", async () => {
  await withHarness(
    {
      env: { DEEPSEEK_API_KEY: "sk-env" },
      serviceConfig: { env: { HTTPS_PROXY: "http://127.0.0.1:7890" } },
      native: async () => {
        throw new Error("Connection refused")
      },
      fetchImpl: async () => response(200, { content: "fallback body" }),
    },
    async ({ tool, fetchCalls }) => {
      const wrapped = tool.getTool("webfetch")
      const result = await wrapped.execute({ url: "https://example.com" }, { signal: signal() })
      assert.equal(result.content, "fallback body")
      assert.deepEqual(result.metadata, { contentType: "text/markdown", source: "deepseek" })
      assert.equal(fetchCalls[0].init.proxy, "http://127.0.0.1:7890")
    },
  )
})

test("webfetch: permission failures are rethrown and never trigger the fallback", async () => {
  for (const tag of ["Permission.BlockedError", "Permission.CorrectedError"]) {
    const permissionError = {
      message: "Unable to fetch https://example.com",
      error: { _tag: tag, message: "Permission denied: webfetch" },
    }
    await withHarness(
      {
        env: { DEEPSEEK_API_KEY: "sk-env" },
        native: async () => {
          throw permissionError
        },
        fetchImpl: async () => {
          throw new Error("DeepSeek should not be called")
        },
      },
      async ({ tool, fetchCalls }) => {
        const wrapped = tool.getTool("webfetch")
        await assert.rejects(
          wrapped.execute({ url: "https://example.com" }, { signal: signal() }),
          (error) => error === permissionError,
        )
        assert.equal(fetchCalls.length, 0)
      },
    )
  }
})

test("webfetch: user abort skips the fallback", async () => {
  const controller = new AbortController()
  controller.abort(new Error("user stopped"))
  await withHarness(
    {
      env: { DEEPSEEK_API_KEY: "sk-env" },
      native: async () => {
        throw new Error("aborted")
      },
      fetchImpl: async () => {
        throw new Error("DeepSeek should not be called")
      },
    },
    async ({ tool, fetchCalls }) => {
      const wrapped = tool.getTool("webfetch")
      await assert.rejects(
        wrapped.execute({ url: "https://example.com" }, { signal: controller.signal }),
        /aborted/,
      )
      assert.equal(fetchCalls.length, 0)
    },
  )
})

test("webfetch: invalid URLs skip the fallback", async () => {
  await withHarness(
    {
      env: { DEEPSEEK_API_KEY: "sk-env" },
      native: async () => {
        throw new Error("URL must use http:// or https://")
      },
      fetchImpl: async () => {
        throw new Error("DeepSeek should not be called")
      },
    },
    async ({ tool, fetchCalls }) => {
      const wrapped = tool.getTool("webfetch")
      for (const url of ["file:///etc/passwd", "https://user:pass@example.com", "not a url", ""]) {
        await assert.rejects(wrapped.execute({ url }, { signal: signal() }), /URL must use/)
      }
      assert.equal(fetchCalls.length, 0)
    },
  )
})

test("webfetch: combines native and DeepSeek errors when both fail", async () => {
  const nativeError = { message: "Unable to fetch https://example.com", error: { message: "HTTP 403 Cloudflare challenge" } }
  await withHarness(
    {
      env: { DEEPSEEK_API_KEY: "sk-env" },
      native: async () => {
        throw nativeError
      },
      fetchImpl: async () => response(404, { error: { message: "page unavailable" } }),
    },
    async ({ tool, fetchCalls }) => {
      const wrapped = tool.getTool("webfetch")
      await assert.rejects(
        wrapped.execute({ url: "https://example.com" }, { signal: signal() }),
        (error) => {
          assert.match(
            error.message,
            /^Unable to fetch https:\/\/example\.com: HTTP 403 Cloudflare challenge; DeepSeek Fetch fallback failed: DeepSeek Fetch failed \(HTTP 404\): page unavailable$/,
          )
          assert.ok(error.cause instanceof DeepSeekError)
          return true
        },
      )
      assert.equal(fetchCalls.length, 1)
    },
  )
})

test("webfetch: missing API key and empty fallback pages are reported clearly", async () => {
  await withHarness(
    {
      native: async () => {
        throw new Error("timed out")
      },
    },
    async ({ tool, fetchCalls }) => {
      const wrapped = tool.getTool("webfetch")
      await assert.rejects(
        wrapped.execute({ url: "https://example.com" }, { signal: signal() }),
        /timed out; DeepSeek Fetch fallback failed: DEEPSEEK_API_KEY is not set/,
      )
      assert.equal(fetchCalls.length, 0)
    },
  )

  await withHarness(
    {
      env: { DEEPSEEK_API_KEY: "sk-env" },
      native: async () => {
        throw new Error("timed out")
      },
      fetchImpl: async () => response(200, { title: "", content: "   " }),
    },
    async ({ tool, fetchCalls }) => {
      const wrapped = tool.getTool("webfetch")
      await assert.rejects(
        wrapped.execute({ url: "https://example.com" }, { signal: signal() }),
        /DeepSeek Fetch fallback failed: DeepSeek Fetch returned an empty page/,
      )
      assert.equal(fetchCalls.length, 1)
    },
  )
})

test("webfetch: aborting during the fallback propagates the abort error", async () => {
  const controller = new AbortController()
  let started
  const startedPromise = new Promise((resolve) => {
    started = resolve
  })
  await withHarness(
    {
      env: { DEEPSEEK_API_KEY: "sk-env" },
      native: async () => {
        throw new Error("timed out")
      },
      fetchImpl: async (_url, init) => {
        started()
        return await new Promise((_resolve, reject) => {
          const fail = () => reject(init.signal.reason ?? new Error("aborted"))
          if (init.signal.aborted) fail()
          else init.signal.addEventListener("abort", fail, { once: true })
        })
      },
    },
    async ({ tool, fetchCalls }) => {
      const wrapped = tool.getTool("webfetch")
      const pending = wrapped.execute({ url: "https://example.com", timeout: 30 }, { signal: controller.signal })
      await startedPromise
      controller.abort(new Error("user cancelled"))
      await assert.rejects(pending, (error) => {
        assert.match(error.message, /user cancelled/)
        assert.doesNotMatch(error.message, /fallback failed/)
        return true
      })
      assert.equal(fetchCalls.length, 1)
    },
  )
})

test("webfetch: fallback timeout follows the tool timeout input", async () => {
  await withHarness(
    {
      env: { DEEPSEEK_API_KEY: "sk-env" },
      native: async () => {
        throw new Error("timed out")
      },
      fetchImpl: async (_url, init) =>
        await new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
        }),
    },
    async ({ tool, fetchCalls }) => {
      const wrapped = tool.getTool("webfetch")
      await assert.rejects(
        wrapped.execute({ url: "https://example.com", timeout: 0.03 }, { signal: signal() }),
        /DeepSeek Fetch timed out after 30ms/,
      )
      assert.equal(fetchCalls.length, 1)
    },
  )
})

test("webfetch: progress failures do not block the fallback", async () => {
  await withHarness(
    {
      env: { DEEPSEEK_API_KEY: "sk-env" },
      native: async () => {
        throw new Error("timed out")
      },
      fetchImpl: async () => response(200, { title: "T", content: "body" }),
    },
    async ({ tool }) => {
      const wrapped = tool.getTool("webfetch")
      const result = await wrapped.execute(
        { url: "https://example.com" },
        { signal: signal(), progress: async () => Promise.reject(new Error("progress failed")) },
      )
      assert.equal(result.content, "body")
    },
  )
})

test("webfetch: fetch.fallback false leaves the built-in tool untouched", async () => {
  await withHarness({ options: { fetch: { fallback: false } } }, async ({ tool, native }) => {
    assert.equal(tool.getTool("webfetch").execute, native)
    assert.equal(tool.transformCount(), 0)
    const result = await tool.getTool("webfetch").execute({ url: "https://example.com" }, { signal: signal() })
    assert.equal(result.content, "native ok")
  })
})

test("setup: missing built-in webfetch warns and still registers the search provider", async () => {
  await withHarness({ tools: [] }, async ({ websearch, tool, warnings }) => {
    assert.ok(warnings.some((line) => line.includes("built-in webfetch tool was not found")))
    assert.equal(websearch.providers().length, 1)
    assert.equal(tool.getTool("webfetch"), undefined)
  })
})

test("setup: lazy tool registries are read once so webfetch is wrapped without a false warning", async () => {
  await withHarness(
    {
      lazyTools: true,
      native: async () => ({ content: "native" }),
    },
    async ({ tool, warnings, native }) => {
      assert.deepEqual(warnings, [])
      assert.notEqual(tool.getTool("webfetch").execute, native)
      assert.equal(tool.transformCount(), 1)
    },
  )
})

test("cleanup: disposes registrations and restores the native webfetch tool", async () => {
  await withHarness(
    {
      native: async () => ({ content: "native" }),
    },
    async ({ websearch, tool, cleanup, native }) => {
      assert.equal(websearch.providers().length, 1)
      assert.notEqual(tool.getTool("webfetch").execute, native)
      await cleanup()
      assert.equal(websearch.providers().length, 0)
      assert.equal(websearch.getDefault(), undefined)
      assert.equal(tool.getTool("webfetch").execute, native)
      assert.equal(websearch.transformCount(), 0)
      assert.equal(tool.transformCount(), 0)
    },
  )
})
