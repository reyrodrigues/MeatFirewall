/** connections.*, models.list, settings.*, tools.status and host.setSecret. */
import { AppError, settings as settingsSchema, type Connection, type ModelInfo, type Output, type Settings } from "@meatfirewall/shared"
import { singleFlight } from "./async.ts"
import type { ServerDeps } from "./deps.ts"
import type { Handlers, HostHandlers } from "./dispatch.ts"
import { errorInfo, safeError } from "./errors.ts"

type ConfigMethods = Extract<keyof Handlers, `connections.${string}` | "models.list" | `settings.${string}` | "tools.status">

export const MODEL_CACHE_MS = 24 * 60 * 60 * 1000
const MODEL_TIMEOUT_MS = 20_000
const TOOLS = ["gh", "git", "opencode", "agy"] as const

/** Plain http is only for this machine and private networks: the key travels with every request. */
export function checkBaseUrl(value: string): void {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new AppError("invalid_url", "The address is not a valid URL")
  }
  if (url.username || url.password) throw new AppError("invalid_url", "Put the key in the key field, not in the address")
  if (url.protocol === "https:") return
  const host = url.hostname.replace(/^\[|\]$/g, "")
  const isPrivate =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "::1" ||
    /^f[cd][0-9a-f]{2}:/i.test(host) ||
    /^(127|10)\.\d+\.\d+\.\d+$/.test(host) ||
    /^192\.168\.\d+\.\d+$/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host)
  if (url.protocol !== "http:" || !isPrivate) throw new AppError("invalid_url", "Use https. Plain http is only allowed for local and private addresses")
}

export function createConfigHandlers(deps: ServerDeps): { handlers: Pick<Handlers, ConfigMethods>; hostHandlers: Pick<HostHandlers, "host.setSecret"> } {
  const { store, llm, tools, github, events, clock, logger } = deps
  const flights = singleFlight()
  /** Bumped when a connection's address or key changes, so older model lists are not trusted. */
  const generation = new Map<string, number>()
  const outdated = new Set<string>()
  let toolCache: Output<"tools.status"> | undefined

  const find = (id: string) => store.listConnections().find((c) => c.id === id)
  const require = (id: string): Connection => {
    const c = find(id)
    if (!c) throw new AppError("not_found", "That connection no longer exists")
    return c
  }
  const invalidate = (id: string) => {
    generation.set(id, (generation.get(id) ?? 0) + 1)
    outdated.add(id)
  }

  async function modelsOf(c: Connection, refresh: boolean): Promise<{ models: ModelInfo[]; at: number | null; error?: string }> {
    const cached = store.getModels(c.id)
    const usable = cached?.models.length ? cached : undefined
    if (!refresh && usable && !outdated.has(c.id) && clock.now() - usable.at < MODEL_CACHE_MS) return usable
    const gen = generation.get(c.id) ?? 0
    try {
      const models = await flights.run(`models:${c.id}:${gen}`, () => llm.client(c.id).listModels(AbortSignal.timeout(MODEL_TIMEOUT_MS)))
      if (find(c.id) && (generation.get(c.id) ?? 0) === gen) {
        store.putModels(c.id, models)
        outdated.delete(c.id)
      }
      return { models, at: clock.now() }
    } catch (err) {
      return { models: usable?.models ?? [], at: usable?.at ?? null, error: safeError(err).message }
    }
  }

  async function toolStatus(force: boolean): Promise<Output<"tools.status">> {
    const statuses = await Promise.all(
      TOOLS.map(async (name) => {
        let path: string | undefined
        try {
          path = await tools.resolve(name)
          if (!path) return { name, path: null, version: null, ok: false, detail: "Not found" }
          const { stdout } = await tools.run(name, ["--version"], { timeoutMs: 5000 })
          const version = stdout.match(/\d+\.\d+(?:\.\d+)?[\w.+-]*/)?.[0] ?? null
          return { name, path, version, ok: true, detail: null }
        } catch (err) {
          logger.warn("tool check failed", { tool: name, ...errorInfo(err) })
          return { name, path: path ?? null, version: null, ok: false, detail: safeError(err).message }
        }
      }),
    )
    const gh = statuses.find((s) => s.name === "gh")!
    const ghLogin = gh.ok ? ((await github.viewer({ force }).catch(() => undefined)) ?? null) : null
    const withAuth = statuses.map((s) => (s === gh && s.ok && !ghLogin ? { ...s, detail: "Could not read the signed-in account. Check `gh auth status`." } : s))
    return { tools: withAuth, ghLogin }
  }

  const handlers: Pick<Handlers, ConfigMethods> = {
    "connections.list": () => ({ connections: store.listConnections() }),

    "connections.save": ({ id, ...input }) => {
      checkBaseUrl(input.baseUrl)
      const before = id === undefined ? undefined : require(id)
      const normal = (u: string) => new URL(u).href.replace(/\/+$/, "")
      const moved = before !== undefined && (normal(before.baseUrl) !== normal(input.baseUrl) || before.kind !== input.kind)
      const connection: Connection = {
        ...input,
        id: before?.id ?? crypto.randomUUID(),
        createdAt: before?.createdAt ?? clock.now(),
        // A key is only ever sent to the address it was entered for.
        hasKey: before && !moved ? before.hasKey : false,
        lastTest: before && !moved ? before.lastTest : undefined,
      }
      if (moved) llm.setSecret(connection.id, null)
      store.putConnection(connection)
      if (moved) store.putModels(connection.id, [])
      invalidate(connection.id)
      events.emit("models.changed", {})
      return { connection }
    },

    "connections.delete": ({ id }) => {
      llm.setSecret(id, null)
      store.deleteConnection(id)
      invalidate(id)
      if (store.getSettings().reviewerModel?.connectionId === id) store.updateSettings({ reviewerModel: null })
      events.emit("models.changed", {})
      return { ok: true }
    },

    "connections.test": async ({ id, modelId }) => {
      require(id)
      const gen = generation.get(id) ?? 0
      let result: Output<"connections.test">
      try {
        const r = await llm.client(id).test(modelId, AbortSignal.timeout(60_000))
        result = { ...r, error: r.error ? safeError(new AppError(r.error.code, r.error.message)) : undefined }
      } catch (err) {
        result = { ok: false, latencyMs: 0, error: safeError(err) }
      }
      const current = find(id)
      if (current && (generation.get(id) ?? 0) === gen) {
        store.putConnection({ ...current, lastTest: { at: clock.now(), ok: result.ok, latencyMs: result.latencyMs, message: result.error?.message } })
      }
      return result
    },

    "models.list": async ({ refresh }) => {
      const connections = store.listConnections()
      const lists = await Promise.all(connections.map((c) => modelsOf(c, refresh ?? false)))
      const models: ModelInfo[] = []
      const errors: Output<"models.list">["errors"] = []
      lists.forEach((list, i) => {
        const c = connections[i]!
        models.push(...list.models)
        for (const manual of c.manualModels ?? []) {
          if (list.models.some((m) => m.id === manual)) continue
          models.push({ connectionId: c.id, id: manual, name: manual, contextWindow: null, maxOutput: null, efforts: [], defaultEffort: null, tools: null })
        }
        if (list.error) errors.push({ connectionId: c.id, message: list.error })
      })
      const times = lists.flatMap((l) => (l.at === null ? [] : [l.at]))
      return { models, errors, fetchedAt: times.length ? Math.min(...times) : null }
    },

    "settings.get": () => ({ settings: store.getSettings() }),

    "settings.update": ({ patch }) => {
      const keys = Object.keys(patch)
      const unknown = keys.filter((k) => !Object.hasOwn(settingsSchema.shape, k))
      if (unknown.length) throw new AppError("invalid_input", "Unknown setting")
      const parsed = settingsSchema.safeParse({ ...store.getSettings(), ...patch })
      if (!parsed.success) throw new AppError("invalid_input", `Invalid setting: ${parsed.error.issues.map((i) => i.path.join(".")).slice(0, 5).join(", ")}`)
      const next = Object.fromEntries(keys.map((k) => [k, parsed.data[k as keyof Settings]])) as Partial<Settings>
      const saved = store.updateSettings(next)
      if (keys.includes("toolPaths")) {
        tools.reset()
        toolCache = undefined
      }
      return { settings: saved }
    },

    "tools.status": async ({ recheck }) => {
      if (recheck) tools.reset()
      if (recheck || !toolCache) toolCache = await flights.run(recheck ? "tools:now" : "tools", () => toolStatus(recheck === true))
      return toolCache
    },
  }

  const hostHandlers: Pick<HostHandlers, "host.setSecret"> = {
    "host.setSecret": ({ connectionId, secret, replay }) => {
      // A saved key only goes to the address it was entered for. Moving a connection clears `hasKey`.
      if (replay && !find(connectionId)?.hasKey) {
        llm.setSecret(connectionId, null)
        return { ok: true, refused: true }
      }
      const c = require(connectionId)
      llm.setSecret(connectionId, secret)
      store.putConnection({ ...c, hasKey: secret !== null })
      invalidate(connectionId)
      events.emit("models.changed", {})
      return { ok: true }
    },
  }

  return { handlers, hostHandlers }
}
