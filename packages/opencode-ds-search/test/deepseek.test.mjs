import assert from "node:assert/strict"
import test from "node:test"
import { DeepSeekError, createDeepSeekClient, resolveApiKey } from "../src/deepseek.js"
import { normalizeOptions } from "../src/helpers.js"

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  }
}

function makeClient({ options, fetchImpl, apiKey = "sk-test", proxy, logger } = {}) {
  const calls = []
  const client = createDeepSeekClient({
    options: normalizeOptions(options),
    fetchImpl:
      fetchImpl ??
      (async (url, init) => {
        calls.push({ url, init })
        return response(200, { results: [] })
      }),
    getApiKey: async () => apiKey,
    resolveProxy: async () => proxy,
    logger,
  })
  return { client, calls }
}

test("resolveApiKey: prefers option, then integration credential, then environment", async () => {
  const env = { DEEPSEEK_API_KEY: "sk-env" }
  const connection = { id: "conn" }
  const integration = {
    connection: {
      active: async (id) => {
        assert.equal(id, "deepseek")
        return connection
      },
      resolve: async (value) => {
        assert.equal(value, connection)
        return { type: "key", key: " sk-integration " }
      },
    },
  }
  assert.equal(await resolveApiKey({ options: { apiKey: " sk-option " }, ctx: { integration }, env }), "sk-option")
  assert.equal(await resolveApiKey({ options: {}, ctx: { integration }, env }), "sk-integration")
  assert.equal(await resolveApiKey({ options: {}, ctx: {}, env }), "sk-env")
  assert.equal(await resolveApiKey({ options: {}, ctx: undefined, env: {} }), undefined)
})

test("resolveApiKey: falls through on missing connection, bad credential types, or errors", async () => {
  const env = { DEEPSEEK_API_KEY: "sk-env" }
  const cases = [
    { active: async () => undefined },
    { active: async () => ({ id: 1 }), resolve: async () => ({ type: "oauth", access: "x" }) },
    { active: async () => ({ id: 1 }), resolve: async () => ({ type: "key", key: "   " }) },
    {
      active: async () => {
        throw new Error("integration unavailable")
      },
    },
    {
      active: async () => ({ id: 1 }),
      resolve: async () => {
        throw new Error("credential unavailable")
      },
    },
  ]
  for (const { active, resolve } of cases) {
    const ctx = {
      integration: {
        connection: { active, resolve: resolve ?? (async () => ({ type: "key", key: "sk-x" })) },
      },
    }
    assert.equal(await resolveApiKey({ options: {}, ctx, env }), "sk-env")
  }
  const ctx = { integration: { connection: { active: async () => ({ id: 1 }), resolve: async () => undefined } } }
  assert.equal(await resolveApiKey({ options: {}, ctx, env }), "sk-env")
  assert.equal(await resolveApiKey({ options: { apiKey: "   " }, ctx, env: { DEEPSEEK_API_KEY: "  " } }), undefined)
})

test("search: sends the documented request with proxy, headers and body", async () => {
  const { client, calls } = makeClient({
    options: { baseURL: "https://gateway.test/deepseek/v1/", search: { count: 7, needContent: true, localization: "1.2.3.4" } },
    proxy: "http://127.0.0.1:7890",
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return response(200, { results: [{ url: "https://example.com" }] })
    },
  })
  const results = await client.search("DeepSeek V4")
  assert.deepEqual(results, [{ url: "https://example.com" }])
  assert.equal(calls.length, 1)
  const [{ url, init }] = calls
  assert.equal(url, "https://gateway.test/deepseek/v1/tools/search")
  assert.equal(init.method, "POST")
  assert.equal(init.proxy, "http://127.0.0.1:7890")
  assert.equal(init.headers["Content-Type"], "application/json")
  assert.equal(init.headers.Accept, "application/json")
  assert.equal(init.headers.Authorization, "Bearer sk-test")
  assert.ok(init.signal instanceof AbortSignal)
  assert.deepEqual(JSON.parse(init.body), {
    query: "DeepSeek V4",
    count: 7,
    need_content: true,
    localization: "1.2.3.4",
  })
})

test("search: uses defaults, omits proxy when none resolves and omits empty localization", async () => {
  const { client, calls } = makeClient()
  await client.search("hello")
  const [{ url, init }] = calls
  assert.equal(url, "https://api.deepseek.com/v1/tools/search")
  assert.equal("proxy" in init, false)
  assert.deepEqual(JSON.parse(init.body), { query: "hello", count: 10, need_content: false })
})

test("search: rejects blank or oversized queries without calling fetch", async () => {
  let calls = 0
  const { client } = makeClient({ fetchImpl: async () => ((calls += 1), response(200, { results: [] })) })
  await assert.rejects(client.search("   "), /1 to 10000 characters/)
  await assert.rejects(client.search("a".repeat(10_001)), /1 to 10000 characters/)
  await assert.rejects(client.search(123), /1 to 10000 characters/)
  assert.equal(calls, 0)
})

test("search: missing API key fails before fetch", async () => {
  let calls = 0
  const { client } = makeClient({ apiKey: null, fetchImpl: async () => (calls += 1) })
  await assert.rejects(client.search("hello"), (error) => {
    assert.ok(error instanceof DeepSeekError)
    assert.match(error.message, /DEEPSEEK_API_KEY is not set/)
    return true
  })
  assert.equal(calls, 0)
})

test("search: maps HTTP errors to DeepSeekError with status, code and type", async () => {
  const failure = response(400, {
    error: { message: "'count' must be between 1 and 50", type: "invalid_request_error", code: "invalid_request_error" },
  })
  const { client } = makeClient({ fetchImpl: async () => failure })
  await assert.rejects(client.search("hello"), (error) => {
    assert.ok(error instanceof DeepSeekError)
    assert.equal(error.status, 400)
    assert.equal(error.code, "invalid_request_error")
    assert.equal(error.type, "invalid_request_error")
    assert.match(error.message, /DeepSeek Search failed \(HTTP 400, invalid_request_error\)/)
    return true
  })

  const unauthorized = makeClient({ fetchImpl: async () => response(401, "") }).client
  await assert.rejects(unauthorized.search("hello"), /HTTP 401\): API key is missing or invalid/)
})

test("search: rejects non-JSON, malformed and unexpected responses", async () => {
  const badJson = makeClient({ fetchImpl: async () => response(200, "<html>") }).client
  await assert.rejects(badJson.search("hello"), /returned invalid JSON \(HTTP 200\)/)

  const missingResults = makeClient({ fetchImpl: async () => response(200, { data: [] }) }).client
  await assert.rejects(missingResults.search("hello"), /results is not an array/)

  const nullBody = makeClient({ fetchImpl: async () => response(200, "null") }).client
  await assert.rejects(nullBody.search("hello"), /results is not an array/)
})

test("client: wraps network failures and ignores proxy resolution failures", async () => {
  const logs = []
  const networkFailure = createDeepSeekClient({
    options: normalizeOptions(undefined),
    fetchImpl: async () => {
      throw new TypeError("connect ECONNREFUSED")
    },
    getApiKey: async () => "sk-test",
    resolveProxy: async () => undefined,
  })
  await assert.rejects(networkFailure.search("hello"), (error) => {
    assert.ok(error instanceof DeepSeekError)
    assert.match(error.message, /DeepSeek Search request failed: connect ECONNREFUSED/)
    assert.equal(error.cause?.name, "TypeError")
    return true
  })

  let captured
  const proxyFailure = createDeepSeekClient({
    options: normalizeOptions(undefined),
    fetchImpl: async (url, init) => {
      captured = init
      return response(200, { results: [] })
    },
    getApiKey: async () => "sk-test",
    resolveProxy: async () => {
      throw new Error("bad service.json")
    },
    logger: (message) => logs.push(message),
  })
  await proxyFailure.search("hello")
  assert.equal("proxy" in captured, false)
  assert.match(logs[0], /could not resolve proxy: bad service\.json/)
})

test("client: caller abort propagates instead of being reported as a timeout", async () => {
  const controller = new AbortController()
  let calls = 0
  const client = createDeepSeekClient({
    options: normalizeOptions(undefined),
    fetchImpl: async (_url, init) => {
      calls += 1
      return await new Promise((_resolve, reject) => {
        const fail = () => reject(init.signal.reason ?? new Error("aborted"))
        if (init.signal.aborted) fail()
        else init.signal.addEventListener("abort", fail, { once: true })
      })
    },
    getApiKey: async () => "sk-test",
  })
  const pending = client.search("hello", { signal: controller.signal })
  controller.abort(new Error("user cancelled"))
  await assert.rejects(pending, /user cancelled/)
  assert.equal(calls, 1)
})

test("fetchPage: posts the URL and returns title and markdown content", async () => {
  const { client, calls } = makeClient({
    options: { fetch: { timeoutMs: 5_000 } },
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return response(200, { title: "Example", content: "# Example\n\nBody" })
    },
  })
  const page = await client.fetchPage("https://example.com/article")
  assert.deepEqual(page, { title: "Example", content: "# Example\n\nBody" })
  const [{ url, init }] = calls
  assert.equal(url, "https://api.deepseek.com/v1/tools/fetch")
  assert.deepEqual(JSON.parse(init.body), { url: "https://example.com/article" })
  assert.ok(init.signal instanceof AbortSignal)
})

test("fetchPage: rejects empty, malformed or failed fetch responses", async () => {
  const empty = makeClient({ fetchImpl: async () => response(200, { title: "x", content: "  " }) }).client
  await assert.rejects(empty.fetchPage("https://example.com"), /returned an empty page/)

  const missing = makeClient({ fetchImpl: async () => response(200, { title: "x" }) }).client
  await assert.rejects(missing.fetchPage("https://example.com"), /content is missing/)

  const notFound = makeClient({ fetchImpl: async () => response(404, { error: { message: "page unavailable" } }) }).client
  await assert.rejects(notFound.fetchPage("https://example.com"), /DeepSeek Fetch failed \(HTTP 404\): page unavailable/)

  const noTitle = makeClient({ fetchImpl: async () => response(200, { content: "body" }) }).client
  assert.deepEqual(await noTitle.fetchPage("https://example.com"), { title: "", content: "body" })
})

test("fetchPage: times out using the supplied timeout", async () => {
  const client = createDeepSeekClient({
    options: normalizeOptions(undefined),
    fetchImpl: async (_url, init) => {
      return await new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
      })
    },
    getApiKey: async () => "sk-test",
  })
  const started = Date.now()
  await assert.rejects(client.fetchPage("https://example.com", { timeoutMs: 30 }), (error) => {
    assert.ok(error instanceof DeepSeekError)
    assert.match(error.message, /DeepSeek Fetch timed out after 30ms/)
    return true
  })
  assert.ok(Date.now() - started < 2_000)
})
