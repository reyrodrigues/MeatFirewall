import type { Connection, ModelInfo, ModelRef } from "@meatfirewall/shared"

/** Formats a context window token count, or "Unknown" when the host did not report it (§4.5). */
export function formatContextWindow(tokens: number | null): string {
  if (tokens === null || !Number.isFinite(tokens) || tokens <= 0) return "Unknown"
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000
    return `${Number.isInteger(millions) ? millions : Number(millions.toFixed(1))}M`
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`
  }
  return String(tokens)
}

/** Formats tool-use capability, or "Unknown" when null (§4.5). */
export function formatToolsCapability(tools: boolean | null): string {
  if (tools === null) return "Unknown"
  return tools ? "Tools" : "No tools"
}

/** Formats a model's effort level for display without assuming a fixed set of levels (§7.1). */
export function formatEffortLabel(effort: string): string {
  const lower = effort.toLowerCase()
  if (lower === "xhigh") return "Extra high"
  if (lower === "xlow") return "Extra low"
  return effort.length > 0 ? effort.charAt(0).toUpperCase() + effort.slice(1) : effort
}

/**
 * The effort to send: the preferred level if the model has it, else the host's default.
 * Undefined means send none; a level is never made up.
 */
export function resolveEffort(model: ModelInfo, preferred?: string): string | undefined {
  if (preferred && model.efforts.includes(preferred)) return preferred
  if (model.defaultEffort && model.efforts.includes(model.defaultEffort)) return model.defaultEffort
  return undefined
}

/** The effort choices to show. "" is "Default" (send none), offered when the host names no default. */
export function effortOptions(model: ModelInfo): { value: string; label: string }[] {
  const levels = model.efforts.map((level) => ({ value: level, label: formatEffortLabel(level) }))
  return resolveEffort(model) === undefined ? [{ value: "", label: "Default" }, ...levels] : levels
}

/** A model reference that has no `effort` key at all when there is none to send. */
export function modelRefFor(model: ModelInfo, effort?: string): ModelRef {
  return { connectionId: model.connectionId, modelId: model.id, ...(effort ? { effort } : {}) }
}

export interface ConnectionModelGroup {
  connectionId: string
  connectionName: string
  connection?: Connection
  models: ModelInfo[]
}

/** Groups models by their connection, preserving configured connection order. */
export function groupModelsByConnection(
  models: readonly ModelInfo[],
  connections: readonly Connection[],
): ConnectionModelGroup[] {
  const byConn = new Map<string, ModelInfo[]>()
  for (const m of models) {
    const list = byConn.get(m.connectionId)
    if (list) list.push(m)
    else byConn.set(m.connectionId, [m])
  }

  const connMap = new Map(connections.map((c) => [c.id, c]))
  const groups: ConnectionModelGroup[] = []
  const seen = new Set<string>()

  for (const c of connections) {
    const list = byConn.get(c.id)
    if (list && list.length > 0) {
      groups.push({ connectionId: c.id, connectionName: c.name, connection: c, models: list })
      seen.add(c.id)
    }
  }

  for (const [connectionId, list] of byConn.entries()) {
    if (!seen.has(connectionId) && list.length > 0) {
      const c = connMap.get(connectionId)
      groups.push({
        connectionId,
        connectionName: c?.name ?? connectionId,
        connection: c,
        models: list,
      })
    }
  }

  return groups
}

/** Filters models by name, id, or connection name/presetId. */
export function filterModels(
  models: readonly ModelInfo[],
  connections: readonly Connection[],
  query: string,
): ModelInfo[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...models]
  const connMap = new Map(connections.map((c) => [c.id, c]))
  return models.filter((m) => {
    const conn = connMap.get(m.connectionId)
    return (
      m.name.toLowerCase().includes(q) ||
      m.id.toLowerCase().includes(q) ||
      (conn?.name.toLowerCase().includes(q) ?? false) ||
      (conn?.presetId.toLowerCase().includes(q) ?? false)
    )
  })
}

export function isSameModelRef(a: ModelRef | null | undefined, b: Pick<ModelRef, "connectionId" | "modelId"> | null | undefined): boolean {
  if (!a || !b) return false
  return a.connectionId === b.connectionId && a.modelId === b.modelId
}

export function connectionMonogram(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return "M"
  return trimmed.charAt(0).toUpperCase()
}

export function formatModelRefLabel(
  ref: ModelRef | null,
  models: readonly ModelInfo[],
  connections: readonly Connection[],
): string {
  if (!ref) return "Choose a model"
  const found = models.find((m) => m.connectionId === ref.connectionId && m.id === ref.modelId)
  const conn = connections.find((c) => c.id === ref.connectionId)
  const base = found?.name ?? ref.modelId
  const parts = [base]
  if (ref.effort && (!found || found.efforts.includes(ref.effort))) parts.push(formatEffortLabel(ref.effort))
  if (conn) parts.push(conn.name)
  return parts.join(" · ")
}
