/** connections.*, models.list, settings.*, tools.status and host.setSecret. */
import { AppError, settings as settingsSchema, type Connection, type ModelInfo, type Output, type Settings } from "@meatfirewall/shared"
import { checkBaseUrl as checkCatalogueBaseUrl, getPreset } from "@meatfirewall/shared/catalogue"
import { checkToolsStatus, isValidToolOverride, type Tool } from "../tools/runner.ts"
import { singleFlight } from "./async.ts"
import type { ServerDeps } from "./deps.ts"
import type { Handlers, HostHandlers } from "./dispatch.ts"
import { errorInfo, safeError } from "./errors.ts"

type ConfigMethods = Extract<keyof Handlers, `connections.${string}` | "models.list" | `settings.${string}` | "tools.status">

export const MODEL_CACHE_MS = 24 * 60 * 60 * 1000
const MODEL_TIMEOUT_MS = 20_000

/** Plain http is only for this machine and private networks: the key travels with every request. */
export function checkBaseUrl(value: string): void {
  const checked = checkCatalogueBaseUrl(value)
  if (!checked.ok) throw new AppError("invalid_url", checked.reason)
}

export function createConfigHandlers(deps: ServerDeps): {
  handlers: Pick<Handlers, ConfigMethods>
  hostHandlers: Pick<HostHandlers, "host.setSecret">
} {
  const { store, llm, tools, github, events, clock, logger } = deps
  const flights = singleFlight()
  /** Bumped when a connection's address or key changes, so older model lists are not trusted. */
  const generation = new Map<string, number>()
  const outdated = new Set<string>()
  let toolCache: Output<"tools.status"> | undefined

  const find = (id: string) => (store.getConnection ? store.getConnection(id) : store.listConnections().find((c) => c.id === id))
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

  const toolStatus = (force: boolean): Promise<Output<"tools.status">> =>
    checkToolsStatus(tools, {
      timeoutMs: 5000,
      onError: (tool, err) => {
        logger.warn("tool check failed", { tool, ...errorInfo(err) })
        return safeError(err).message
      },
      ...(deps.gitlabLogins ? { gitlabLogins: () => deps.gitlabLogins!({ force }) } : {}),
      checkGhAuth: async () => {
        const login = (await github.viewer({ force }).catch(() => undefined)) ?? null
        return { login, ok: true, detail: login ? null : "Could not read the signed-in account. Check `gh auth status`." }
      },
    })

  const handlers: Pick<Handlers, ConfigMethods> = {
    "connections.list": () => ({ connections: store.listConnections() }),

    "connections.save": ({ id, ...input }) => {
      const app = input.kind === "cli"
      if (app !== Boolean(getPreset(input.presetId)?.cli)) throw new AppError("invalid_input", "That is not a connection this app can use.")
      if (app) input = { ...input, baseUrl: "" }
      else checkBaseUrl(input.baseUrl)
      const before = id === undefined ? undefined : require(id)
      const normal = (u: string) => u && new URL(u).href.replace(/\/+$/, "")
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
      const { reviewerModel, chatModel } = store.getSettings()
      if (reviewerModel?.connectionId === id) store.updateSettings({ reviewerModel: null })
      if (chatModel?.connectionId === id) store.updateSettings({ chatModel: null })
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
        store.putConnection({
          ...current,
          lastTest: { at: clock.now(), ok: result.ok, latencyMs: result.latencyMs, message: result.error?.message },
        })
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
          models.push({
            connectionId: c.id,
            id: manual,
            name: manual,
            contextWindow: null,
            maxOutput: null,
            efforts: [],
            defaultEffort: null,
            tools: null,
          })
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
      if (!parsed.success)
        throw new AppError(
          "invalid_input",
          `Invalid setting: ${parsed.error.issues
            .map((i) => i.path.join("."))
            .slice(0, 5)
            .join(", ")}`,
        )
      if (keys.includes("toolPaths")) {
        for (const [tool, value] of Object.entries(parsed.data.toolPaths)) {
          if (value?.trim() && !isValidToolOverride(tool as Tool, value)) {
            throw new AppError("invalid_input", `Invalid path for ${tool}: must be an absolute path named ${tool}`)
          }
        }
      }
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
    "host.setSecret": ({ connectionId, secret, replay, boundUrl }) => {
      const found = find(connectionId)
      const normal = (u: string) => {
        try {
          return u ? new URL(u).href.replace(/\/+$/, "") : ""
        } catch {
          return u
        }
      }
      const currentUrl = found ? normal(found.baseUrl) : ""
      // A saved key only goes to the address it was entered for. Moving a connection clears `hasKey`,
      // and tampering SQLite's baseUrl breaks the vault-stored `boundUrl` match.
      if (replay && (!found?.hasKey || (boundUrl && normal(boundUrl) !== currentUrl))) {
        llm.setSecret(connectionId, null)
        return { ok: true, refused: true }
      }
      const c = require(connectionId)
      llm.setSecret(connectionId, secret)
      store.putConnection({ ...c, hasKey: secret !== null })
      invalidate(connectionId)
      events.emit("models.changed", {})
      return { ok: true, ...(secret !== null && currentUrl ? { boundUrl: currentUrl } : {}) }
    },
  }

  return { handlers, hostHandlers }
}
