import { cleanup, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, test } from "vitest"
import { createTestCore, deferred, fail, renderWith } from "../testSupport.tsx"
import { ConnectionForm } from "./ConnectionForm.tsx"
import { ModelsSettingsPage } from "./ModelsSettingsPage.tsx"

afterEach(() => {
  cleanup()
  localStorage.clear()
})

const hosts = (n: number) => waitFor(() => expect(document.querySelectorAll(".mf-conn").length).toBe(n))
const count = async (core: ReturnType<typeof createTestCore>) => (await core.mock.call("connections.list", {})).connections.length

async function openForm(core: ReturnType<typeof createTestCore>, host: RegExp) {
  const user = userEvent.setup()
  const view = renderWith(core.client, <ModelsSettingsPage />)
  await hosts(3)
  await user.click(screen.getByRole("button", { name: "Add a host" }))
  const dialog = screen.getByRole("dialog", { name: "Add a model host" })
  await user.click(within(dialog).getByRole("button", { name: host }))
  const q = within(dialog)
  return {
    user,
    view,
    dialog,
    q,
    key: () => q.getByLabelText(/^API key/) as HTMLInputElement,
    save: () => q.getByRole("button", { name: /Save host/i }) as HTMLButtonElement,
    test: () => q.getByRole("button", { name: "Test" }) as HTMLButtonElement,
    cancel: () => q.getByRole("button", { name: "Cancel" }),
  }
}

describe("1. a key that cannot be stored", () => {
  test("retries reuse the saved connection, the error sits under the key, Cancel removes it", async () => {
    const core = createTestCore()
    core.over.key = async ({ key }, real) => (key === null ? real() : fail("The Keychain refused", "invalid_input")())
    const f = await openForm(core, /^OpenAI/)
    await f.user.type(f.key(), "sk-one")
    await f.user.click(f.save())
    await f.q.findByText("The Keychain refused")
    await f.user.click(f.save())
    await waitFor(() => expect(core.calls.filter((c) => c[0] === "key").length).toBe(2))
    expect(await count(core)).toBe(4)
    expect(f.key().getAttribute("aria-invalid")).toBe("true")
    expect(f.q.getByLabelText(/Base URL/).getAttribute("aria-invalid")).toBeNull()
    await f.user.click(f.cancel())
    await waitFor(async () => expect(await count(core)).toBe(3))
  })

  test("Cancel removes the keyless connection even when the Keychain refuses everything", async () => {
    const core = createTestCore()
    core.over.key = fail("The Keychain is locked")
    const f = await openForm(core, /^OpenAI/)
    await f.user.type(f.key(), "sk-one")
    await f.user.click(f.save())
    await f.q.findByText("The Keychain is locked")
    await f.user.click(f.cancel())
    await waitFor(async () => expect(await count(core)).toBe(3))
  })

  test("a key with a space is refused before anything is saved; surrounding whitespace is trimmed", async () => {
    const core = createTestCore()
    const f = await openForm(core, /^OpenAI/)
    await f.user.type(f.key(), "my key")
    await f.user.click(f.save())
    await f.user.click(f.test())
    expect(f.key().getAttribute("aria-invalid")).toBe("true")
    expect(core.calls.some((c) => c[0] === "connections.save")).toBe(false)
    await f.user.clear(f.key())
    await f.user.type(f.key(), "  sk-ok  ")
    await f.user.click(f.save())
    await waitFor(() => expect(core.calls.find((c) => c[0] === "key")?.[1].key).toBe("sk-ok"))
  })
})

describe("2. the connection made for Test", () => {
  test("Save is disabled while testing", async () => {
    const core = createTestCore()
    const gate = deferred()
    core.over["connections.test"] = async (_i, real) => (await gate.promise, real())
    const f = await openForm(core, /^OpenAI/)
    await f.user.type(f.key(), "sk-one")
    await f.user.click(f.test())
    expect(f.save().disabled).toBe(true)
    gate.release()
    await f.q.findByText("It works")
    expect(f.save().disabled).toBe(false)
  })

  test("closing while the key is being stored leaves no connection and no key", async () => {
    const core = createTestCore()
    const gate = deferred()
    const stored = new Map<string, string>()
    core.over.key = async ({ id, key }, real) => {
      if (key !== null) await gate.promise
      if (key === null) stored.delete(id)
      else stored.set(id, key)
      return real().catch(() => {})
    }
    const f = await openForm(core, /^OpenAI/)
    await f.user.type(f.key(), "sk-close")
    await f.user.click(f.test())
    await waitFor(() => expect(stored.size + core.calls.filter((c) => c[0] === "key").length).toBe(1))
    await f.user.click(f.cancel())
    gate.release()
    await waitFor(async () => expect(await count(core)).toBe(3))
    await new Promise((r) => setTimeout(r, 20))
    expect([...stored]).toEqual([])
    expect(core.calls.some((c) => c[0] === "connections.test")).toBe(false)
  })

  test("a leftover from a reload is deleted on the next open, key first; no key is in localStorage", async () => {
    const core = createTestCore()
    core.over["connections.test"] = () => new Promise(() => {})
    const f = await openForm(core, /^OpenAI/)
    await f.user.type(f.key(), "sk-secret-reload")
    await f.user.click(f.test())
    await waitFor(() => expect(core.calls.some((c) => c[0] === "connections.test")).toBe(true))
    expect(await count(core)).toBe(4)
    const kept = JSON.stringify({ ...localStorage })
    expect(kept).not.toContain("sk-secret-reload")
    const leftover = (await core.mock.call("connections.list", {})).connections[3]!.id
    expect(kept).toContain(leftover)

    // A reload: the page goes away without running any cleanup.
    const { forgetOpenForms } = await import("./tempConnections.ts")
    forgetOpenForms()
    core.calls.length = 0
    renderWith(core.client, <ModelsSettingsPage />)
    await waitFor(async () => expect(await count(core)).toBe(3))
    const order = core.calls.filter((c) => c[0] === "key" || c[0] === "connections.delete")
    expect(order.map((c) => [c[0], c[1].id])).toEqual([
      ["key", leftover],
      ["connections.delete", leftover],
    ])
    await waitFor(() => expect(JSON.stringify({ ...localStorage })).not.toContain(leftover))
  })

  test("a saved connection is not treated as a leftover", async () => {
    const core = createTestCore()
    const f = await openForm(core, /^OpenAI/)
    await f.user.type(f.key(), "sk-one")
    await f.user.click(f.test())
    await f.q.findByText("It works")
    await f.user.click(f.save())
    await hosts(4)
    expect(JSON.stringify({ ...localStorage })).not.toContain("conn-")
    cleanup()
    renderWith(core.client, <ModelsSettingsPage />)
    await hosts(4)
  })
})

describe("4. changing the API format", () => {
  async function edit(core: ReturnType<typeof createTestCore>) {
    const { connection } = await core.mock.call("connections.save", {
      name: "Mine",
      kind: "openai-compatible",
      presetId: "custom",
      baseUrl: "https://llm.example/v1",
      maxParallel: 3,
    })
    await core.mock.setConnectionKey(connection.id, "sk-old")
    const existing = (await core.mock.call("connections.list", {})).connections.find((c) => c.id === connection.id)!
    const user = userEvent.setup()
    renderWith(core.client, <ConnectionForm existing={existing} onSaved={() => {}} />)
    return { user, existing }
  }

  test("needs the key again and resets the test result", async () => {
    const core = createTestCore()
    const { user } = await edit(core)
    await user.click(screen.getByRole("button", { name: "Test" }))
    await screen.findByText("It works")
    await user.click(screen.getByRole("radio", { name: "Anthropic" }))
    expect(screen.queryByText("It works")).toBeNull()
    expect(screen.getByText("Changing the API format requires entering the API key again.")).toBeTruthy()
    await user.click(screen.getByRole("button", { name: "Save changes" }))
    expect(core.calls.some((c) => c[0] === "connections.save")).toBe(false)
  })

  test("says that Test uses the saved settings when other fields are unsaved", async () => {
    const core = createTestCore()
    const { user } = await edit(core)
    expect(screen.queryByText(/Save your changes to test them/)).toBeNull()
    await user.click(screen.getByRole("button", { name: "Increase Calls at the same time" }))
    expect(screen.getByText(/Save your changes to test them/)).toBeTruthy()
  })
})

describe("what few people change", () => {
  test("waits under More options for a host we know, and is open for one we do not", async () => {
    const core = createTestCore()
    const f = await openForm(core, /^OpenAI/)
    expect(f.q.getByLabelText(/Base URL/).closest("details")!.open).toBe(false)
    expect(f.key().closest("details")).toBeNull()
    await f.user.click(f.q.getByRole("button", { name: /Choose another host/ }))
    await f.user.click(f.q.getByRole("button", { name: /Other endpoint/ }))
    expect(f.q.getByLabelText(/Base URL/).closest("details")).toBeNull()
  })

  test("a host saved without a limit does not count as changed", async () => {
    const core = createTestCore()
    const { connection } = await core.mock.call("connections.save", {
      name: "Mine",
      kind: "openai-compatible",
      presetId: "custom",
      baseUrl: "https://llm.example/v1",
      maxParallel: 3,
    })
    const { maxParallel: _, ...existing } = connection
    renderWith(core.client, <ConnectionForm existing={existing} onSaved={() => {}} />)
    expect(screen.queryByText(/Save your changes to test them/)).toBeNull()
  })
})

describe("8. a host with a terms warning under Other endpoint", () => {
  const url = "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"

  test("shows the warning and requires the confirmation", async () => {
    const core = createTestCore()
    const f = await openForm(core, /Other endpoint/)
    await f.user.type(f.q.getByLabelText(/Base URL/), url)
    expect(f.q.getByText(/forbids custom application backends/)).toBeTruthy()
    await f.user.click(f.save())
    expect(core.calls.some((c) => c[0] === "connections.save")).toBe(false)
    await f.user.click(f.q.getByRole("checkbox", { name: /Connect Qwen Token Plan anyway/ }))
    await f.user.click(f.save())
    await hosts(4)
  })

  test("tells a plan from the ordinary host on the same domain", async () => {
    const { termsWarningFor } = await import("./connectionValidation.ts")
    expect(termsWarningFor("https://api.z.ai/api/coding/paas/v4")?.id).toBe("zai-coding-plan")
    expect(termsWarningFor("https://API.Z.AI./api/coding/paas/v4/")?.id).toBe("zai-coding-plan")
    expect(termsWarningFor("https://api.z.ai/api/paas/v4")).toBeUndefined()
    expect(termsWarningFor("https://token-plan.ap-southeast-1.maas.aliyuncs.com/anything")?.id).toBe("qwen-token-plan")
    expect(termsWarningFor("https://token-plan.maas.qwencloudapi.com/compatible-mode/v1")?.id).toBe("qwen-token-plan")
    expect(termsWarningFor("https://api.mistral.ai/v1")).toBeUndefined()
    expect(termsWarningFor("https://api.openai.com/v1")).toBeUndefined()
  })
})

describe("a coding agent on this computer", () => {
  test("asks for no address or key, and is saved once its terms are accepted", async () => {
    const core = createTestCore()
    const f = await openForm(core, /^Claude Code/)
    expect(f.q.queryByLabelText(/Base URL/)).toBeNull()
    expect(f.q.queryByLabelText(/^API key/)).toBeNull()
    await f.user.click(f.save())
    expect(core.calls.some((c) => c[0] === "connections.save")).toBe(false)
    await f.user.click(f.q.getByRole("checkbox", { name: /Connect Claude Code anyway/ }))
    await f.user.click(f.save())
    await waitFor(async () => expect(await count(core)).toBe(4))
    expect((await core.mock.call("connections.list", {})).connections.at(-1)).toMatchObject({
      kind: "cli",
      presetId: "claude-code",
      baseUrl: "",
      hasKey: false,
    })
    await screen.findByText("Briefs only")
  })
})
