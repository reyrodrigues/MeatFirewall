import { describe, expect, test, vi } from "vitest"
import { AppError } from "@meatfirewall/shared"
import { createTauriClient, fromRejection } from "./tauri.ts"

function setup(invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> = async () => ({ ok: true })) {
  let handler: ((e: { payload: unknown }) => void) | undefined
  const spy = vi.fn(invoke)
  const client = createTauriClient({
    invoke: spy,
    listen: async (event, h) => {
      expect(event).toBe("core://event")
      handler = h
      return () => {}
    },
  })
  return { client, spy, send: (payload: unknown) => handler!({ payload }) }
}

describe("tauri bridge", () => {
  test("uses the agreed commands", async () => {
    const { client, spy } = setup()
    await client.call("prs.remove", { prId: "p" })
    await client.setConnectionKey("c", "k")
    await client.status()
    expect(spy.mock.calls).toEqual([
      ["core_call", { method: "prs.remove", params: { prId: "p" } }],
      ["set_connection_key", { connectionId: "c", key: "k" }],
      ["core_status", undefined],
    ])
  })

  test("turns rejections into AppError", async () => {
    const { client } = setup(async () => Promise.reject({ code: "head_moved", message: "Moved", details: { headSha: "x" } }))
    const err = await client.call("prs.remove", { prId: "p" }).catch((e) => e)
    expect(err).toBeInstanceOf(AppError)
    expect(err).toMatchObject({ code: "head_moved", message: "Moved", details: { headSha: "x" } })
    expect(fromRejection({ code: -32000, message: "No", data: { code: "no_model" } }).code).toBe("no_model")
    expect(fromRejection('{"code":"offline","message":"Off"}')).toMatchObject({ code: "offline", message: "Off" })
    expect(fromRejection("core is not running")).toMatchObject({ code: "internal", message: "core is not running" })
  })

  test("rejects answers that break the contract, saying what is wrong", async () => {
    const { client } = setup(async () => ({ prs: "none" }))
    await expect(client.call("prs.list", {})).rejects.toThrow(/unexpected answer to prs\.list \(prs:/)
  })

  test("delivers valid events, drops bad ones, and unsubscribes", async () => {
    const { client, send } = setup()
    await client.ready
    const got: unknown[] = []
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const off = client.on("pr.updated", (p) => got.push(p))
    send({ method: "pr.updated", params: { prId: "a" } })
    send({ method: "pr.updated", params: {} })
    send({ method: "nonsense", params: {} })
    send(null)
    off()
    send({ method: "pr.updated", params: { prId: "b" } })
    expect(got).toEqual([{ prId: "a" }])
    expect(error).toHaveBeenCalledTimes(1)
    error.mockRestore()
  })

  test("tracks unlisten handles and cleans them up on dispose (even before listen resolves)", async () => {
    const offEvent = vi.fn()
    const offStatus = vi.fn()
    let resolveEvent!: (fn: () => void) => void
    const client = createTauriClient({
      invoke: async () => ({ state: "running", version: "1.0.0", home: "/tmp", restarts: 0, error: null }),
      listen: (event) => {
        if (event === "core://event") {
          return new Promise((r) => {
            resolveEvent = r
          })
        }
        return Promise.resolve(offStatus)
      },
    })
    const unwatch = client.watchStatus(() => {})
    await Promise.resolve()
    client.dispose()
    resolveEvent(offEvent)
    await client.ready
    expect(offEvent).toHaveBeenCalledTimes(1)
    expect(offStatus).toHaveBeenCalledTimes(1)
    unwatch()
  })
})
