import { loadConfig } from './core/config.js'
import { GroupHost } from './core/group-host.js'
import { GroupError, errorText } from './core/util.js'
import { DshGroupManager } from './dsh-manager.js'
import { groupToolSpecs, callGroupTool } from './tool-specs.js'

export const inject = ['tools', 'agents']

function outputDefinition() {
  return {
    schema: { type: 'object' },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  }
}

async function loadCreateUserMessage(ctx, logger) {
  try {
    const module = await import('@deepseek-ai/dsh-llm')
    if (typeof module.createUserMessage === 'function') return module.createUserMessage
  } catch (error) {
    try {
      const write = logger && typeof logger.warn === 'function' ? logger.warn : console.warn
      write.call(logger, '[agents-chat-group] could not import createUserMessage; using a relay user message: ' + errorText(error))
    } catch {}
  }
  return undefined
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

function toolExecute(operation, logger) {
  return async () => {
    try {
      return await operation()
    } catch (error) {
      return toolError(error, logger)
    }
  }
}

function registerTool(ctx, definition) {
  ctx.effect(() => ctx.tools.register(definition))
}

function registerTools(ctx, manager, logger) {
  for (const spec of groupToolSpecs) {
    registerTool(ctx, {
      name: spec.name,
      host: 'independent',
      description: spec.description,
      parameters: spec.parameters,
      output: outputDefinition(),
      execute: async (args, exec) => {
        return toolExecute(() => {
          const input = args && typeof args === 'object' ? args : {}
          return callGroupTool(manager, spec.name, input, sessionIdFor(exec))
        }, logger)()
      },
    })
  }
}
function sessionIdFor(exec) {
  if (!exec || !exec.agent || typeof exec.agent.id !== 'string' || exec.agent.id === '') {
    throw new GroupError('invalid_session', 'The chat_group_* tools require a live agent session.', { status: 400 })
  }
  return exec.agent.id
}

export async function apply(ctx, config) {
  const resolved = await loadConfig({ options: config || {}, env: process.env })
  const logger = ctx.logger || console
  const createUserMessage = await loadCreateUserMessage(ctx, logger)
  const host = new GroupHost({ config: resolved, logger })
  const manager = new DshGroupManager({
    ctx,
    host,
    config: resolved,
    logger,
    createUserMessage,
  })

  ctx.effect(() => async () => {
    await manager.dispose()
  }, 'agents-chat-group: manager')

  ctx.effect(() => {
    const disposers = [
      ctx.on('agent/status', payload => manager.onAgentStatus(payload && payload.agent, payload && payload.status), { global: true }),
      ctx.on('agent/inbox/claimed', payload => manager.onInboxClaimed(payload && payload.agent, payload && payload.message, payload && payload.turn), { global: true }),
      ctx.on('agent/inbox/discarded', payload => manager.onInboxDiscarded(payload && payload.agent, payload && payload.message), { global: true }),
      ctx.on('session/event', (session, event) => manager.onSessionEvent(session, event), { global: true }),
    ]
    return () => {
      for (const dispose of disposers.reverse()) {
        if (typeof dispose === 'function') dispose()
      }
    }
  }, 'agents-chat-group: listeners')

  registerTools(ctx, manager, logger)
}

export { DshGroupManager }