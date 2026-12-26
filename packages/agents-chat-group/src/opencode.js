import fs from 'node:fs/promises'
import { loadConfig } from './core/config.js'
import { GroupHost } from './core/group-host.js'
import { GroupError, errorText } from './core/util.js'
import { OpenCodeGroupManager } from './opencode-manager.js'
import { createOpenCodeInboxClient } from './opencode-inbox.js'
import { groupToolSpecs, callGroupTool } from './tool-specs.js'

const PLUGIN_ID = 'agents-chat-group'

async function isAcpServerProcess() {
  if (process.argv.includes('acp')) return true
  if (!process.argv.includes('--stdio')) return false
  try {
    const parent = await fs.readFile('/proc/' + process.ppid + '/cmdline', 'utf8')
    const text = parent.replace(/\0/g, ' ')
    if (/\bacp\b/.test(text)) return true
    if (/\brun\b/.test(text)) return false
  } catch {}
  return true
}

function toolResult(value) {
  return { content: JSON.stringify(value, null, 2) }
}

function toolError(error, logger) {
  if (error instanceof GroupError) {
    return { ok: false, code: error.code, message: error.message, ...error.extra }
  }
  try {
    const write = logger && typeof logger.error === 'function' ? logger.error : console.error
    write.call(logger, '[agents-chat-group] tool failed:', error)
  } catch {}
  return { ok: false, code: 'internal_error', message: 'internal error' }
}

function sessionIdFor(context) {
  const sessionId = context && context.sessionID
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new GroupError('invalid_session', 'The chat_group_* tools require an active OpenCode session.', { status: 400 })
  }
  return sessionId
}

async function registerTools(ctx, manager, logger) {
  return ctx.tool.transform(editor => {
    for (const spec of groupToolSpecs) {
      editor.add({
        name: spec.name,
        description: spec.description,
        input: spec.parameters,
        execute: async (input, toolContext) => {
          try {
            const sessionId = sessionIdFor(toolContext)
            const args = input && typeof input === 'object' ? input : {}
            const result = await callGroupTool(manager, spec.name, args, sessionId)
            return toolResult(result)
          } catch (error) {
            return toolResult(toolError(error, logger))
          }
        },
      })
    }
  })
}

export function createOpenCodePlugin(options = {}) {
  const createInbox = options.createInbox || createOpenCodeInboxClient
  return {
    id: options.id || PLUGIN_ID,
    async setup(ctx) {
      if (await isAcpServerProcess()) {
        console.info('[agents-chat-group] OpenCode ACP/stdio server detected; chat groups are disabled in this process.')
        return undefined
      }
      let config
      try {
        config = await loadConfig({ options: ctx.options || {}, env: process.env })
      } catch (error) {
        console.warn('[agents-chat-group] OpenCode plugin configuration is invalid: ' + errorText(error))
        return undefined
      }
      const logger = console
      const host = new GroupHost({ config, logger })
      let inbox
      let manager
      let toolRegistration
      let cleaned = false
      const cleanup = async () => {
        if (cleaned) return
        cleaned = true
        try { await toolRegistration?.dispose?.() } catch (error) { logger.warn('[agents-chat-group] could not dispose tool registration: ' + errorText(error)) }
        if (manager) {
          try { await manager.dispose() } catch (error) { logger.warn('[agents-chat-group] could not dispose OpenCode manager: ' + errorText(error)) }
        } else {
          try { await host.dispose() } catch {}
        }
      }
      try {
        inbox = await createInbox({ ctx, config, logger, env: process.env })
        manager = new OpenCodeGroupManager({
          ctx,
          host,
          config,
          logger,
          inbox,
        })
        manager.start()
        toolRegistration = await registerTools(ctx, manager, logger)
      } catch (error) {
        logger.warn('[agents-chat-group] OpenCode plugin setup failed: ' + errorText(error))
        await cleanup()
        return undefined
      }
      return cleanup
    },
  }
}

export default createOpenCodePlugin()
