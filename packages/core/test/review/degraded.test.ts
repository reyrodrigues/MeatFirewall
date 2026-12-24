/** An answer given with less than was asked for says so, and is not mistaken for a cut-off one. */
import { afterEach, describe, expect, test } from "bun:test"
import { fakeHost, json, setup, sse, type Handler, type Seen } from "../llm/helpers.ts"
import { harness } from "./fakes.ts"

const hosts: { stop(): void }[] = []
afterEach(() => hosts.splice(0).forEach((h) => h.stop()))

const answer = (text: string, finish = "stop") =>
  sse(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`, 1000)
const refuse = (message: string, param: string) => json({ error: { message, type: "invalid_request_error", param } }, 400)
const noTools = (r: Seen) => (r.body.tools ? refuse("This model does not support tools.", "tools") : undefined)
const noEffort = (r: Seen) => (r.body.reasoning_effort ? refuse("Unsupported parameter: reasoning_effort", "reasoning_effort") : undefined)

const NO_TOOLS = "This model could not use tools here, so it answered without reading the repository."
const NO_EFFORT = "This host refused the effort setting, so the model's default was used."
const NEITHER =
  "This host refused tools and the effort setting, so it answered without reading the repository, at the model's default effort."

function chat(handler: Handler, effort?: string) {
  const host = fakeHost(handler)
  hosts.push(host)
  const { llm } = setup(host.url, { presetId: "openai" })
  const h = harness({ deps: { llm } })
  h.store.settings = { ...h.store.settings, reviewerModel: { connectionId: "c1", modelId: "m", effort } }
  const ask = async (text = "Why?") => {
    await h.service.send({ prId: h.prId, path: "a.ts", text })
    await h.runtime.idle()
    return (await h.service.listMessages({ prId: h.prId, path: "a.ts" })).messages.at(-1)!
  }
  return { h, host, ask }
}

describe("an answer given without something that was asked for", () => {
  for (const [name, refusals, effort, says] of [
    ["tools", [noTools], undefined, NO_TOOLS],
    ["effort", [noEffort], "high", NO_EFFORT],
    ["tools and effort", [noTools, noEffort], "high", NEITHER],
  ] as const) {
    test(`says so when the host refused ${name}, the first time and once remembered`, async () => {
      const c = chat((r) => refusals.map((f) => f(r)).find(Boolean) ?? answer("Because."), effort)
      expect(await c.ask()).toMatchObject({ status: "done", text: "Because.", error: says })
      const before = c.host.seen.length
      expect(await c.ask("And?")).toMatchObject({ status: "done", error: says })
      expect(c.host.seen.length).toBe(before + 1)
      // Not a cut-off answer: replayed as it was.
      expect(
        c.host.seen
          .at(-1)!
          .body.messages.filter((m: any) => m.role === "assistant")
          .map((m: any) => m.content),
      ).toEqual(["Because."])
    })
  }

  test("says nothing when nothing was refused", async () => {
    const c = chat(() => answer("Because."), "high")
    expect((await c.ask()).error).toBeUndefined()
  })

  test("a cut-off answer without tools says both, and is still replayed as cut off", async () => {
    let n = 0
    const c = chat((r) => noTools(r) ?? (n++ === 0 ? answer("Half", "length") : answer("Rest.")))
    const first = await c.ask()
    expect(first.status).toBe("done")
    expect(first.error).toStartWith("The answer was cut off")
    expect(first.error).toEndWith(NO_TOOLS)
    await c.ask("continue")
    expect(c.host.seen.at(-1)!.body.messages.find((m: any) => m.role === "assistant").content).toContain("[This answer was cut off")
  })

  test("a model listed as unable to use tools says so too", async () => {
    const c = chat(() => answer("Because."))
    c.h.deps.store.getModels = () => ({
      at: 0,
      models: [
        { connectionId: "c1", id: "m", name: "m", contextWindow: null, maxOutput: null, efforts: [], defaultEffort: null, tools: false },
      ],
    })
    expect(await c.ask()).toMatchObject({ status: "done", error: NO_TOOLS })
  })

  test("so does an answer for which the head commit was unknown", async () => {
    const c = chat(() => answer("Because."))
    c.h.deps.github.details = async () => {
      throw new Error("offline")
    }
    expect((await c.ask()).error).toContain("without reading the repository")
  })
})
