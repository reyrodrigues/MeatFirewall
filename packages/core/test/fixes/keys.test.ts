/** Review findings 4 and 19: a key from the Keychain never follows a connection to a new address. */
import { describe, expect, test } from "bun:test"
import { setup } from "../server/fakes.ts"

const base = { name: "x", kind: "openai-compatible" as const, presetId: "custom" }

describe("4, 19: replayed keys", () => {
  const moved = async () => {
    const t = setup()
    const sent: (string | null)[] = []
    const real = t.llm.setSecret.bind(t.llm)
    t.llm.setSecret = (id, secret) => (sent.push(secret), real(id, secret))
    const { connection } = await t.call("connections.save", { ...base, baseUrl: "https://a.example/v1" })
    await t.call("host.setSecret", { connectionId: connection.id, secret: "KEY-FOR-A" })
    await t.call("connections.save", { ...base, id: connection.id, baseUrl: "https://b.example/v1" })
    sent.length = 0
    return { t, sent, id: connection.id }
  }

  test("the handshake's replay after an address change is refused and the key is not used", async () => {
    const { t, sent, id } = await moved()
    expect(await t.call("host.setSecret", { connectionId: id, secret: "KEY-FOR-A", replay: true })).toEqual({ ok: true, refused: true })
    expect(sent).not.toContain("KEY-FOR-A")
    expect((await t.call("connections.list", {})).connections[0]!.hasKey).toBe(false)
  })

  test("a newly entered key is accepted, and replays of it are too", async () => {
    const { t, id } = await moved()
    expect(await t.call("host.setSecret", { connectionId: id, secret: "KEY-FOR-B" })).toEqual({ ok: true })
    expect(await t.call("host.setSecret", { connectionId: id, secret: "KEY-FOR-B", replay: true })).toEqual({ ok: true })
    expect((await t.call("connections.list", {})).connections[0]!.hasKey).toBe(true)
  })

  test("a replay for a deleted connection is refused rather than failing", async () => {
    const { t, id } = await moved()
    await t.call("connections.delete", { id })
    expect(await t.call("host.setSecret", { connectionId: id, secret: "KEY-FOR-A", replay: true })).toEqual({ ok: true, refused: true })
  })
})
