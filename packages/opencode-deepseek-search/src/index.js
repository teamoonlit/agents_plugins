/**
 * opencode-deepseek-search — server part.
 *
 * Adapts DeepSeek's Search and Fetch tool APIs to OpenCode 2.6.x:
 *   - registers a native `websearch` provider with id `deepseek`
 *   - wraps the built-in `webfetch` tool: native fetch first, then DeepSeek
 *     Fetch as a single fallback attempt
 *
 * Requests made by this plugin automatically use the HTTP(S) proxy configured
 * in OpenCode's service.json env when one is present.
 */

import { Plugin } from "@opencode/plugin"
import { createDeepSeekClient, resolveApiKey } from "./deepseek.js"
import {
  describeError,
  mapSearchResults,
  normalizeFetchUrl,
  normalizeOptions,
  shouldFallbackFetch,
  truncate,
} from "./helpers.js"
import { resolveProxy as resolveProxyForUrl } from "./proxy.js"

const PROVIDER_ID = "deepseek"
const PROVIDER_NAME = "DeepSeek"
const WEBFETCH_TOOL = "webfetch"

function warn(message, error) {
  if (error === undefined) console.warn(`[deepseek-search] ${message}`)
  else console.warn(`[deepseek-search] ${message}: ${error instanceof Error ? error.message : String(error)}`)
}

export default Plugin.define({
  id: "deepseek-search",

  async setup(ctx) {
    let options
    try {
      options = normalizeOptions(ctx.options)
    } catch (error) {
      warn("invalid plugin options; using defaults", error)
      options = normalizeOptions(undefined)
    }

    const env = process.env
    const client = createDeepSeekClient({
      options,
      getApiKey: () => resolveApiKey({ options, ctx, env }),
      resolveProxy: (url) => resolveProxyForUrl(url, { env }),
      logger: (message) => warn(message),
    })

    let websearchRegistration
    try {
      websearchRegistration = await ctx.websearch.transform((editor) => {
        editor.add({
          id: PROVIDER_ID,
          name: PROVIDER_NAME,
          execute: async (input, context) => {
            try {
              const results = await client.search(input.query, { signal: context?.signal })
              return mapSearchResults(results, options.search)
            } catch (error) {
              warn("search request failed", error)
              throw error
            }
          },
        })
        if (options.useAsDefault) editor.default.set(PROVIDER_ID)
      })
    } catch (error) {
      warn("could not register the DeepSeek websearch provider", error)
    }

    let toolRegistration
    let foundWebfetch = false
    if (options.fetch.fallback) {
      try {
        toolRegistration = await ctx.tool.transform((editor) => {
          const existing = editor.get(WEBFETCH_TOOL)
          if (existing === undefined || existing === null) return
          foundWebfetch = true
          const nativeExecute = existing.execute
          editor.update(WEBFETCH_TOOL, (tool) => {
            tool.execute = async (input, context) => {
              try {
                return await nativeExecute(input, context)
              } catch (error) {
                if (!shouldFallbackFetch(error, { url: input?.url, signal: context?.signal })) throw error
                const url = normalizeFetchUrl(input?.url)
                if (url === undefined) throw error
                try {
                  if (typeof context?.progress === "function") {
                    await Promise.resolve(
                      context.progress({ status: "native fetch failed; trying DeepSeek Fetch" }),
                    ).catch(() => {})
                  }
                  const timeoutMs =
                    typeof input?.timeout === "number" && input.timeout > 0
                      ? input.timeout * 1000
                      : options.fetch.timeoutMs
                  const page = await client.fetchPage(url, { signal: context?.signal, timeoutMs })
                  const metadata = { contentType: "text/markdown", source: "deepseek" }
                  if (page.title !== "") metadata.title = page.title
                  return {
                    output: { contentType: "text/markdown", output: page.content },
                    content: page.content,
                    metadata,
                  }
                } catch (fallbackError) {
                  if (context?.signal?.aborted === true) throw fallbackError
                  const nativeMessage = describeError(error)
                  const fallbackMessage = describeError(fallbackError)
                  throw new Error(
                    truncate(`${nativeMessage}; DeepSeek Fetch fallback failed: ${fallbackMessage}`, 2_000),
                    { cause: fallbackError },
                  )
                }
              }
            }
          })
        })
      } catch (error) {
        warn("could not wrap the built-in webfetch tool", error)
      }
      // Transform callbacks run lazily on the next read of the tool registry.
      if (!foundWebfetch) {
        try {
          await ctx.tool.list()
        } catch {
          // Ignore read failures; the missing-tool warning below is enough.
        }
      }
      if (!foundWebfetch) {
        warn("built-in webfetch tool was not found; DeepSeek Fetch fallback is disabled")
      }
    }

    return async () => {
      for (const registration of [websearchRegistration, toolRegistration]) {
        try {
          await registration?.dispose?.()
        } catch (error) {
          warn("could not dispose plugin registration", error)
        }
      }
    }
  },
})
