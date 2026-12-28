import {
  aggregateMessages,
  aggregateTurns,
  buildTurns,
  messageMetrics,
  summarizeTurn,
  type Boundary,
  type MessageMetric,
  type PriceMap,
  type TurnSummary,
} from "./metrics.ts"

export interface Timeline {
  sessionID: string
  items: MessageMetric[]
  summary: ReturnType<typeof aggregateMessages>
  turns: TurnSummary[]
  turnSummary: ReturnType<typeof aggregateTurns>
  turnSteps: Map<number, MessageMetric[]>
  users: { id: string; time: number | null; text: string }[]
}

export interface ProjectOption {
  id: string
  name: string
  canonical: string
}

export interface McpRow {
  name: string
  status: string
  error: string | null
  type: string | null
  command: string[] | null
  url: string | null
  enabled: boolean | null
}

export interface McpState {
  servers: McpRow[]
  error: string | null
}

export interface RawBundle {
  assistant: any[]
  users: any[]
  synthetics: any[]
  rev: number
}

const MESSAGE_MAX = 2000
const PAGE_SIZE = 200
const MAX_PAGES = 60

export function projectName(project: any): string {
  if (!project) return "global"
  if (project.name) return project.name
  const canonical = String(project.canonical || "").replace(/[\\/]+$/, "")
  if (!canonical || canonical === "/") return "global"
  const parts = canonical.split(/[\\/]/)
  return parts[parts.length - 1] || canonical
}

export function query(params: Record<string, string | number | undefined | null>): string {
  const parts: string[] = []
  for (const [key, value] of Object.entries(params)) {
    if (value == null || value === "") continue
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
  }
  return parts.length ? "?" + parts.join("&") : ""
}

export function withLocation(path: string, directory: string | undefined): string {
  if (!directory) return path
  const sep = path.includes("?") ? "&" : "?"
  return `${path}${sep}location[directory]=${encodeURIComponent(directory)}`
}

export function sessionsPath(params: Record<string, string | number | undefined | null>): string {
  return "/api/session" + query(params)
}

export function parseProjects(raw: any): ProjectOption[] {
  const list = Array.isArray(raw) ? raw : raw?.data || []
  return list.map((p: any) => ({ id: String(p.id), name: projectName(p), canonical: String(p.canonical || "") }))
}

export function parseSessions(raw: any): any[] {
  const list = Array.isArray(raw) ? raw : raw?.data || []
  return Array.isArray(list) ? list : []
}

export function parseActive(raw: any): Set<string> {
  const data = raw?.data && typeof raw.data === "object" ? raw.data : raw && typeof raw === "object" ? raw : {}
  return new Set(Object.keys(data))
}

export function parseMcp(mcpJson: any, configJson: any): McpState {
  let error: string | null = null
  if (mcpJson && typeof mcpJson === "object" && typeof mcpJson.error === "string") error = mcpJson.error

  const cfgByName: Record<string, any> = {}
  const docs: any[] = Array.isArray(configJson) ? configJson : configJson ? [configJson] : []
  for (const doc of docs) {
    const cfgServers = (doc?.info?.mcp?.servers || doc?.info?.mcp || {}) as Record<string, any>
    if (!cfgServers || typeof cfgServers !== "object") continue
    for (const [name, cfg] of Object.entries(cfgServers)) {
      if (cfg && typeof cfg === "object" && (cfg.type || cfg.command || cfg.url)) cfgByName[name] = cfg
    }
  }

  const normalize = (name: string, cfg: any): McpRow => ({
    name,
    status: "unknown",
    error: null,
    type: cfg?.type || null,
    command: Array.isArray(cfg?.command) ? cfg.command : null,
    url: typeof cfg?.url === "string" ? cfg.url : null,
    enabled: cfg?.enabled ?? (typeof cfg?.disabled === "boolean" ? !cfg.disabled : null),
  })

  const rawServers = mcpJson?.data || []
  const servers: McpRow[] = (Array.isArray(rawServers) ? rawServers : []).map((s: any) => {
    const st = typeof s?.status === "string" ? { status: s.status } : s?.status || {}
    return {
      ...normalize(String(s?.name || ""), cfgByName[s?.name] || {}),
      status: st.status || "unknown",
      error: st.error || null,
    }
  })

  const seen = new Set(servers.map((s) => s.name))
  for (const [name, cfg] of Object.entries(cfgByName)) {
    if (seen.has(name)) continue
    const row = normalize(name, cfg)
    row.status = row.enabled === false ? "disabled" : "unknown"
    servers.push(row)
  }

  return { servers, error }
}

export function buildTimeline(
  sessionID: string,
  raw: Pick<RawBundle, "assistant" | "users" | "synthetics">,
  priceMap: PriceMap,
): Timeline {
  const items: MessageMetric[] = []
  let seq = 0
  for (const msg of raw.assistant) {
    const mm = messageMetrics(msg, seq + 1, priceMap)
    if (!mm) continue
    seq++
    items.push(mm)
  }

  const summary = aggregateMessages(items)
  const boundaries: Boundary[] = [
    ...raw.users.map((u) => ({ time: u.time?.created || 0, text: u.text || "", kind: "user" as const })),
    ...raw.synthetics.map((u) => ({
      time: u.time?.created || 0,
      text: u.text || "",
      kind: "synthetic" as const,
    })),
  ].filter((b): b is Boundary => b.time != null && b.time > 0)

  const rawTurns = buildTurns(items, boundaries)
  const turns = rawTurns.map(summarizeTurn)
  for (const t of rawTurns) for (const m of t.steps) m.turnIndex = t.index

  const turnSteps = new Map<number, MessageMetric[]>()
  for (const m of items) {
    if (m.turnIndex == null) continue
    const list = turnSteps.get(m.turnIndex) || []
    list.push(m)
    turnSteps.set(m.turnIndex, list)
  }

  return {
    sessionID,
    items,
    summary,
    turns,
    turnSummary: aggregateTurns(turns),
    turnSteps,
    users: raw.users.map((u) => ({ id: u.id, time: u.time?.created ?? null, text: u.text || "" })),
  }
}

async function getPage(
  server: ServerService,
  sessionID: string,
  type: "assistant" | "user" | "synthetic",
  opts: { cursor?: string; order?: "asc" | "desc" },
): Promise<{ data: any[]; next?: string }> {
  const q = query({
    limit: PAGE_SIZE,
    type,
    cursor: opts.cursor,
    order: opts.cursor ? undefined : opts.order,
  })
  const res = await server.RequestAsync("GET", `/api/session/${encodeURIComponent(sessionID)}/message${q}`)
  if (!res.ok) throw new Error(res.error || `HTTP ${res.status}`)
  const page = res.json || {}
  return {
    data: Array.isArray(page.data) ? page.data : [],
    next: page.cursor?.next || undefined,
  }
}

async function fetchAllType(
  server: ServerService,
  sessionID: string,
  type: "assistant" | "user" | "synthetic",
): Promise<any[]> {
  const out: any[] = []
  let cursor: string | undefined
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = await getPage(server, sessionID, type, cursor ? { cursor } : { order: "asc" })
    out.push(...page.data)
    cursor = page.next
    if (!cursor || page.data.length === 0 || out.length >= MESSAGE_MAX) break
  }
  return out.slice(0, MESSAGE_MAX)
}

async function fetchNewType(
  server: ServerService,
  sessionID: string,
  type: "assistant" | "user" | "synthetic",
  existing: any[],
): Promise<any[]> {
  if (existing.length === 0) return fetchAllType(server, sessionID, type)
  const known = new Set(existing.map((x) => x.id))
  const out: any[] = []
  let cursor: string | undefined
  for (let i = 0; i < 20; i++) {
    const page = await getPage(server, sessionID, type, cursor ? { cursor } : { order: "desc" })
    out.push(...page.data)
    if (page.data.some((x) => known.has(x.id))) break
    if (!cursor && page.data.length < PAGE_SIZE) break
    if (!page.next || page.data.length === 0) break
    cursor = page.next
    if (out.length >= MESSAGE_MAX) break
  }
  return out.slice(0, MESSAGE_MAX)
}

function mergeById(oldItems: any[], nextItems: any[]): { items: any[]; changed: boolean } {
  if (nextItems.length === 0) return { items: oldItems, changed: false }
  const map = new Map<string, any>()
  for (const item of oldItems) map.set(item.id, item)
  let changed = false
  for (const item of nextItems) {
    const prev = map.get(item.id)
    if (!prev || JSON.stringify(prev) !== JSON.stringify(item)) {
      map.set(item.id, item)
      changed = true
    }
  }
  if (!changed) return { items: oldItems, changed: false }
  const items = [...map.values()].sort((a, b) => (a.time?.created || 0) - (b.time?.created || 0))
  return { items, changed: true }
}

export async function refreshRaw(
  server: ServerService,
  sessionID: string,
  existing: RawBundle | undefined,
): Promise<{ raw: RawBundle; changed: boolean }> {
  if (!existing) {
    const [assistant, users, synthetics] = await Promise.all([
      fetchAllType(server, sessionID, "assistant"),
      fetchAllType(server, sessionID, "user"),
      fetchAllType(server, sessionID, "synthetic"),
    ])
    return { raw: { assistant, users, synthetics, rev: 1 }, changed: true }
  }

  const [assistantNew, usersNew, syntheticsNew] = await Promise.all([
    fetchNewType(server, sessionID, "assistant", existing.assistant),
    fetchNewType(server, sessionID, "user", existing.users),
    fetchNewType(server, sessionID, "synthetic", existing.synthetics),
  ])

  const assistant = mergeById(existing.assistant, assistantNew)
  const users = mergeById(existing.users, usersNew)
  const synthetics = mergeById(existing.synthetics, syntheticsNew)
  const changed = assistant.changed || users.changed || synthetics.changed
  if (!changed) return { raw: existing, changed: false }
  return {
    raw: {
      assistant: assistant.items,
      users: users.items,
      synthetics: synthetics.items,
      rev: existing.rev + 1,
    },
    changed: true,
  }
}
