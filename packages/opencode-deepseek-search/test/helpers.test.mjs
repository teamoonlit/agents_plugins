import assert from "node:assert/strict"
import test from "node:test"
import {
  DEFAULT_OPTIONS,
  buildEndpoint,
  cloneOptions,
  describeError,
  isPermissionError,
  mapSearchResults,
  normalizeFetchUrl,
  normalizeOptions,
  normalizeSearchQuery,
  parseDeepSeekError,
  shouldFallbackFetch,
} from "../src/helpers.js"

test("normalizeOptions: missing input returns defaults", () => {
  assert.deepEqual(normalizeOptions(undefined), cloneOptions(DEFAULT_OPTIONS))
  assert.deepEqual(normalizeOptions(null), cloneOptions(DEFAULT_OPTIONS))
  assert.deepEqual(normalizeOptions({}), cloneOptions(DEFAULT_OPTIONS))
})

test("normalizeOptions: accepts valid options and normalizes values", () => {
  const options = normalizeOptions({
    apiKey: "  sk-test  ",
    baseURL: "https://example.com/proxy/",
    useAsDefault: false,
    search: { count: 25, needContent: true, localization: "1.2.3.4" },
    fetch: { fallback: false, timeoutMs: 1_500 },
  })
  assert.deepEqual(options, {
    apiKey: "sk-test",
    baseURL: "https://example.com/proxy",
    useAsDefault: false,
    search: { count: 25, needContent: true, localization: "1.2.3.4" },
    fetch: { fallback: false, timeoutMs: 1_500 },
  })
  assert.equal(DEFAULT_OPTIONS.search.count, 10)
})

test("normalizeOptions: empty apiKey becomes undefined and unknown keys are ignored", () => {
  const options = normalizeOptions({ apiKey: "   ", proxy: "off", unknown: true })
  assert.equal(options.apiKey, undefined)
  assert.equal("proxy" in options, false)
})

test("normalizeOptions: rejects invalid values", () => {
  const cases = [
    [{ baseURL: "ftp://example.com" }, /baseURL/],
    [{ baseURL: "not a url" }, /baseURL/],
    [{ baseURL: "https://user:pass@example.com" }, /credentials/],
    [{ baseURL: "https://example.com/?a=1" }, /query string/],
    [{ useAsDefault: "yes" }, /useAsDefault/],
    [{ apiKey: 123 }, /apiKey/],
    [{ search: { count: 0 } }, /search\.count/],
    [{ search: { count: 51 } }, /search\.count/],
    [{ search: { count: 1.5 } }, /search\.count/],
    [{ search: { needContent: "no" } }, /needContent/],
    [{ search: { localization: 5 } }, /localization/],
    [{ search: "bad" }, /search/],
    [{ fetch: { fallback: 1 } }, /fetch\.fallback/],
    [{ fetch: { timeoutMs: 0 } }, /timeoutMs/],
    [{ fetch: { timeoutMs: 300_001 } }, /timeoutMs/],
    [{ fetch: { timeoutMs: Number.NaN } }, /timeoutMs/],
    [{ fetch: [] }, /fetch/],
    [[], /options/],
  ]
  for (const [input, pattern] of cases) {
    assert.throws(() => normalizeOptions(input), pattern, JSON.stringify(input))
  }
})

test("buildEndpoint: appends /v1/tools/<tool> unless /v1 is already present", () => {
  assert.equal(buildEndpoint("https://api.deepseek.com", "search"), "https://api.deepseek.com/v1/tools/search")
  assert.equal(buildEndpoint("https://api.deepseek.com/", "fetch"), "https://api.deepseek.com/v1/tools/fetch")
  assert.equal(buildEndpoint("https://api.deepseek.com/v1", "search"), "https://api.deepseek.com/v1/tools/search")
  assert.equal(
    buildEndpoint("https://gateway.example.com/deepseek/v1/", "fetch"),
    "https://gateway.example.com/deepseek/v1/tools/fetch",
  )
  assert.equal(
    buildEndpoint("https://gateway.example.com/deepseek", "search"),
    "https://gateway.example.com/deepseek/v1/tools/search",
  )
})

test("mapSearchResults: maps summary by default and keeps published time", () => {
  const results = mapSearchResults([
    {
      rerank_score: 2.4,
      title: " DeepSeek V4 ",
      url: " https://example.com/v4 ",
      snippet: "short",
      summary: "long summary",
      content: "page body",
      date: "2026-06-01T00:00:00+00:00",
      site_name: "Example",
    },
    {
      title: "",
      url: "https://example.com/no-title",
      snippet: "snippet only",
      summary: "",
      content: "",
      date: null,
    },
  ])
  assert.deepEqual(results, [
    {
      url: "https://example.com/v4",
      title: "DeepSeek V4",
      content: "long summary",
      time: { published: Date.parse("2026-06-01T00:00:00+00:00") },
    },
    {
      url: "https://example.com/no-title",
      title: "https://example.com/no-title",
      content: "snippet only",
      time: {},
    },
  ])
})

test("mapSearchResults: needContent prefers page content with fallbacks and filters invalid entries", () => {
  const results = mapSearchResults(
    [
      { url: "https://a.test", title: "A", content: "full page", summary: "summary", date: "2026-01-02" },
      { url: "https://b.test", title: "B", content: "   ", summary: "summary B", date: "not a date" },
      { url: "https://c.test", title: "C", snippet: "snippet C", date: 12345 },
      { url: "", title: "missing url" },
      { url: 42 },
      null,
      "nope",
    ],
    { needContent: true },
  )
  assert.deepEqual(results, [
    { url: "https://a.test", title: "A", content: "full page", time: { published: Date.parse("2026-01-02") } },
    { url: "https://b.test", title: "B", content: "summary B", time: {} },
    { url: "https://c.test", title: "C", content: "snippet C", time: { published: 12345 } },
  ])
  assert.deepEqual(mapSearchResults(undefined), [])
  assert.deepEqual(mapSearchResults({}), [])
})

test("normalizeFetchUrl: accepts http(s) URLs, strips fragments and rejects invalid values", () => {
  assert.equal(normalizeFetchUrl("https://example.com/page#section"), "https://example.com/page")
  assert.equal(normalizeFetchUrl("  http://127.0.0.1:8080/a?b=1  "), "http://127.0.0.1:8080/a?b=1")
  assert.equal(normalizeFetchUrl("https://例子.测试/路径"), "https://xn--fsqu00a.xn--0zwm56d/%E8%B7%AF%E5%BE%84")
  assert.equal(normalizeFetchUrl("file:///etc/passwd"), undefined)
  assert.equal(normalizeFetchUrl("ftp://example.com/file"), undefined)
  assert.equal(normalizeFetchUrl("https://user:pass@example.com/"), undefined)
  assert.equal(normalizeFetchUrl("https://example.com/" + "a".repeat(8200)), undefined)
  assert.equal(normalizeFetchUrl("not a url"), undefined)
  assert.equal(normalizeFetchUrl(""), undefined)
  assert.equal(normalizeFetchUrl(undefined), undefined)
  assert.equal(normalizeFetchUrl(123), undefined)
})

test("normalizeSearchQuery: enforces non-blank and 10000 Unicode characters", () => {
  assert.equal(normalizeSearchQuery("DeepSeek V4"), "DeepSeek V4")
  assert.equal(normalizeSearchQuery("  spaced  "), "  spaced  ")
  assert.equal(normalizeSearchQuery("a".repeat(10_000)), "a".repeat(10_000))
  assert.equal(normalizeSearchQuery("😀".repeat(10_000)), "😀".repeat(10_000))
  assert.equal(normalizeSearchQuery("a".repeat(10_001)), undefined)
  assert.equal(normalizeSearchQuery("   "), undefined)
  assert.equal(normalizeSearchQuery(""), undefined)
  assert.equal(normalizeSearchQuery(5), undefined)
})

test("parseDeepSeekError: uses server messages and defaults per status", () => {
  const server = parseDeepSeekError(
    400,
    JSON.stringify({ error: { message: "'count' must be between 1 and 50", type: "invalid_request_error", code: "invalid_request_error" } }),
    "Search",
  )
  assert.deepEqual(server, {
    status: 400,
    code: "invalid_request_error",
    type: "invalid_request_error",
    message: "DeepSeek Search failed (HTTP 400, invalid_request_error): 'count' must be between 1 and 50",
  })

  assert.match(parseDeepSeekError(401, "", "Fetch").message, /HTTP 401\): API key is missing or invalid/)
  assert.match(parseDeepSeekError(402, "not json", "Search").message, /insufficient balance/)
  assert.match(parseDeepSeekError(403, "{}", "Fetch").message, /safety policy/)
  assert.match(parseDeepSeekError(404, "{}", "Fetch").message, /could not be fetched/)
  assert.match(parseDeepSeekError(408, "{}", "Search").message, /timed out/)
  assert.match(parseDeepSeekError(429, "{}", "Search").message, /rate limit exceeded/)
  assert.match(parseDeepSeekError(502, "{}", "Fetch").message, /server error/)
  assert.match(parseDeepSeekError(418, "{}", "Fetch").message, /HTTP 418\): unexpected response/)
  assert.match(parseDeepSeekError(400, JSON.stringify({ error: { message: "" } }), "Fetch").message, /invalid request/)
})

function permissionFailure(tag) {
  return {
    message: "Unable to fetch https://example.com",
    error: { _tag: tag, message: "Permission denied: webfetch" },
  }
}

test("isPermissionError: detects direct and nested permission failures only", () => {
  assert.equal(isPermissionError(permissionFailure("Permission.BlockedError")), true)
  assert.equal(isPermissionError({ cause: { cause: { _tag: "Permission.CorrectedError", feedback: "no" } } }), true)
  assert.equal(isPermissionError({ error: { name: "Permission.DeclinedError" } }), true)
  assert.equal(isPermissionError(new Error("Request timed out")), false)
  assert.equal(isPermissionError({ error: { _tag: "AI.Error.RateLimit" } }), false)
  assert.equal(isPermissionError(null), false)
  assert.equal(isPermissionError("plain string"), false)
})

test("describeError: collects up to three unique messages from nested errors", () => {
  const nested = {
    message: "Unable to fetch https://example.com",
    error: { message: "Request timed out", cause: { message: "socket hang up" } },
  }
  assert.equal(describeError(nested), "Unable to fetch https://example.com: Request timed out: socket hang up")
  assert.equal(describeError(new Error("boom")), "boom")
  assert.equal(describeError("text failure"), "text failure")
  assert.equal(describeError(undefined), "unknown error")
  assert.equal(describeError({ message: "a", cause: { message: "a" } }), "a")
  const cycle = { message: "outer" }
  cycle.cause = cycle
  assert.equal(describeError(cycle), "outer")
})

test("shouldFallbackFetch: falls back for ordinary failures, skips aborts, permissions and invalid URLs", () => {
  const signal = new AbortController().signal
  assert.equal(shouldFallbackFetch(new Error("Request timed out"), { url: "https://example.com", signal }), true)
  assert.equal(shouldFallbackFetch(permissionFailure("Permission.BlockedError"), { url: "https://example.com", signal }), false)
  assert.equal(shouldFallbackFetch(permissionFailure("Permission.CorrectedError"), { url: "https://example.com", signal }), false)

  const aborted = new AbortController()
  aborted.abort()
  assert.equal(shouldFallbackFetch(new Error("aborted"), { url: "https://example.com", signal: aborted.signal }), false)
  assert.equal(shouldFallbackFetch(new Error("file"), { url: "file:///tmp/a", signal }), false)
  assert.equal(shouldFallbackFetch(new Error("creds"), { url: "https://u:p@example.com", signal }), false)
  assert.equal(shouldFallbackFetch(new Error("missing url"), { signal }), false)
})
