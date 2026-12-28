/**
 * Minimal in-memory OpenCode plugin context for testing opencode-deepseek-search.
 */

export function createToolDomain(initialTools = [], { lazy = false } = {}) {
  const transforms = new Set()
  let tools = new Map()
  let dirty = true

  function ensure() {
    if (dirty) rebuild()
  }

  function rebuild() {
    dirty = false
    tools = new Map()
    for (const tool of initialTools) tools.set(tool.id ?? tool.name, { ...tool })
    for (const transform of transforms) {
      const editor = {
        list: () => Array.from(tools.values(), (tool) => ({ ...tool })),
        get: (id) => {
          const tool = tools.get(id)
          return tool ? { ...tool } : undefined
        },
        add: (tool) => {
          tools.set(tool.name, { ...tool, id: tool.name })
        },
        update: (id, update) => {
          const existing = tools.get(id)
          if (!existing) return
          const draft = { ...existing }
          update(draft)
          tools.set(id, draft)
        },
        remove: (id) => {
          tools.delete(id)
        },
        namespace: () => {},
      }
      transform(editor)
    }
  }

  if (!lazy) ensure()

  return {
    async transform(callback) {
      transforms.add(callback)
      dirty = true
      if (!lazy) ensure()
      let disposed = false
      return {
        dispose: async () => {
          if (disposed) return
          disposed = true
          transforms.delete(callback)
          dirty = true
          if (!lazy) ensure()
        },
      }
    },
    async list() {
      ensure()
      return Array.from(tools.values(), (tool) => ({ ...tool }))
    },
    getTool(id) {
      ensure()
      return tools.get(id)
    },
    transformCount() {
      return transforms.size
    },
  }
}

export function createWebsearchDomain() {
  const transforms = new Set()
  let providers = new Map()
  let selection

  function rebuild() {
    providers = new Map()
    selection = undefined
    for (const transform of transforms) {
      const editor = {
        add: (definition) => {
          providers.set(definition.id, definition)
        },
        default: {
          get: () => selection,
          set: (value) => {
            selection = value
          },
        },
      }
      transform(editor)
    }
  }

  rebuild()

  return {
    async transform(callback) {
      transforms.add(callback)
      rebuild()
      let disposed = false
      return {
        dispose: async () => {
          if (disposed) return
          disposed = true
          transforms.delete(callback)
          rebuild()
        },
      }
    },
    providers() {
      return Array.from(providers.values(), (provider) => ({ ...provider }))
    },
    getProvider(id) {
      return providers.get(id)
    },
    getDefault() {
      return selection
    },
    transformCount() {
      return transforms.size
    },
  }
}

export function createFakeContext({ options, tools, integration, lazyTools = false } = {}) {
  const tool = createToolDomain(tools, { lazy: lazyTools })
  const websearch = createWebsearchDomain()
  return {
    ctx: {
      options,
      tool,
      websearch,
      integration,
    },
    tool,
    websearch,
  }
}

/** Run a function while capturing console.warn messages. */
export async function captureWarnings(fn) {
  const warnings = []
  const original = console.warn
  console.warn = (...args) => {
    warnings.push(args.map((value) => (value instanceof Error ? value.message : String(value))).join(" "))
  }
  try {
    const value = await fn(warnings)
    return { value, warnings }
  } finally {
    console.warn = original
  }
}
