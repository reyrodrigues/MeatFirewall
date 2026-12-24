import { afterEach, describe, expect, test } from "bun:test"
import { checkBaseUrl, getPreset, PROVIDER_PRESETS, resolveBaseUrl } from "@meatfirewall/shared/catalogue"
import { collect, done, failure, fakeHost, fixture, json, KEY, play, request, setup, sse, type Handler } from "./helpers.ts"

const stops: (() => void)[] = []
afterEach(() => stops.splice(0).forEach((s) => s()))
const host = (handler: Handler) => {
  const h = fakeHost(handler)
  stops.push(h.stop)
  return h
}
const err = (message: string, status: number, headers?: Record<string, string>) => json({ error: { message } }, status, headers)
const eventually = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5)
  expect(check()).toBe(true)
}

describe("errors and retries", () => {
  test.each([
    [401, "Incorrect API key provided: sk-te***89", "llm_auth"],
    [400, "API key not valid. Please pass a valid API key.", "llm_auth"],
    [403, "forbidden", "llm_auth"],
    [404, "The model `m1` does not exist", "llm_model_not_found"],
    [400, "m1 is not a valid model ID", "llm_model_not_found"],
    [404, "Not Found", "invalid_url"],
    [400, "This model's maximum context length is 8192 tokens", "llm_context_too_long"],
    [413, "too big", "llm_context_too_long"],
    [400, "something else about SECRET-PROMPT", "invalid_input"],
  ])("HTTP %i %s → %s", async (status, message, code) => {
    const h = host(() => err(message, status))
    const { client, logs } = setup(h.url)
    const { error } = await failure(client().stream(request()))
    expect(error.code).toBe(code as any)
    const everything = `${error.message} ${JSON.stringify(error.details)} ${error.stack} ${logs.join()}`
    for (const secret of ["SECRET-PROMPT", KEY, "sk-te"]) expect(everything).not.toContain(secret)
    expect(h.seen.length).toBe(1)
  })

  test("waits as long as Retry-After says, then succeeds", async () => {
    const h = host((_, n) => (n === 1 ? err("slow down", 429, { "retry-after": "3" }) : play("openai-no-usage.sse")))
    const { client, slept } = setup(h.url)
    expect(done(await collect(client().stream(request()))).stop).toBe("end")
    expect(slept).toEqual([3000])
  })

  test("backs off on 5xx and gives up after two retries", async () => {
    const h = host(() => err("boom", 503))
    const { client, slept } = setup(h.url)
    const { error } = await failure(client().stream(request()))
    expect(error.code).toBe("llm_unavailable")
    expect(slept).toEqual([500, 1000])
    expect(h.seen.length).toBe(3)
  })

  test("does not wait for a very long Retry-After", async () => {
    const h = host(() => err("quota", 429, { "retry-after": "3600" }))
    const { error } = await failure(setup(h.url).client().stream(request()))
    expect(error.code).toBe("llm_rate_limit")
    expect(error.details?.retryAfterMs).toBe(3_600_000)
    expect(h.seen.length).toBe(1)
  })

  test("does not retry when the account is out of credit", async () => {
    const h = host(() => err("You exceeded your current quota: insufficient_quota", 429))
    await failure(setup(h.url).client().stream(request()))
    expect(h.seen.length).toBe(1)
  })

  test("retries a rate limit that only mentions a billing page", async () => {
    const h = host((_, n) =>
      n === 1 ? err("Rate limit reached. Upgrade at https://example.test/settings/billing", 429) : play("openai-no-usage.sse"),
    )
    await collect(setup(h.url).client().stream(request()))
    expect(h.seen.length).toBe(2)
  })

  test("a refused connection is a network error", async () => {
    const { client, slept } = setup("http://127.0.0.1:1/v1")
    const { error } = await failure(client().stream(request()))
    expect(error.code).toBe("network")
    expect(slept.length).toBe(2)
  })

  test("abort closes the connection at once", async () => {
    const h = host(async () => sse('data: {"choices":[{"index":0,"delta":{"content":"a"}}]}\n\n', 1000, { hang: true }))
    const controller = new AbortController()
    const events = setup(h.url).client().stream(request(), controller.signal)[Symbol.asyncIterator]()
    expect((await events.next()).value).toEqual({ type: "text", delta: "a" })
    const next = events.next()
    controller.abort()
    expect(
      await next.then(
        () => "no",
        (e) => e.code,
      ),
    ).toBe("aborted")
    await eventually(() => h.seen[0]!.signal.aborted)
  })

  test("abort while waiting for headers", async () => {
    const h = host(() => new Promise<Response>(() => {}))
    const controller = new AbortController()
    const run = failure(setup(h.url).client().stream(request(), controller.signal))
    await eventually(() => h.seen.length === 1)
    controller.abort()
    expect((await run).error.code).toBe("aborted")
    await eventually(() => h.seen[0]!.signal.aborted)
  })

  test("leaving the loop early closes the connection", async () => {
    const h = host(() => sse('data: {"choices":[{"index":0,"delta":{"content":"a"}}]}\n\n', 1000, { hang: true }))
    for await (const _ of setup(h.url).client().stream(request())) break
    await eventually(() => h.seen[0]!.signal.aborted)
  })

  test("a silent stream times out", async () => {
    const h = host(() => sse('data: {"choices":[{"index":0,"delta":{"content":"a"}}]}\n\n', 1000, { hang: true }))
    const { error } = await failure(setup(h.url, {}, { idleTimeoutMs: 50 }).client().stream(request()))
    expect(error.code).toBe("timeout")
  })

  test("a web page instead of a stream is a wrong address", async () => {
    const h = host(() => new Response("<html>hi</html>", { headers: { "content-type": "text/html" } }))
    expect((await failure(setup(h.url).client().stream(request()))).error.code).toBe("invalid_url")
  })
})

describe("keys and addresses", () => {
  test("never follows a redirect to another origin", async () => {
    const elsewhere = host(() => json({}))
    for (const status of [302, 307, 308]) {
      const h = host(() => new Response(null, { status, headers: { location: `${elsewhere.url}/chat/completions` } }))
      expect((await failure(setup(h.url).client().stream(request()))).error.code).toBe("invalid_url")
    }
    expect(elsewhere.seen.length).toBe(0)
  })

  test("follows a same-origin 307 with the key", async () => {
    const h = host((req) =>
      req.path === "/v1/chat/completions"
        ? new Response(null, { status: 307, headers: { location: "/v2/chat" } })
        : play("openai-no-usage.sse"),
    )
    await collect(setup(h.url).client().stream(request()))
    expect(h.seen[1]!.headers.get("authorization")).toBe(`Bearer ${KEY}`)
  })

  test("plain http only to this machine or a private network", () => {
    for (const url of [
      "http://localhost:1",
      "http://127.0.0.1",
      "http://[::1]:5",
      "http://192.168.1.9:11434/v1",
      "http://10.0.0.2",
      "http://172.20.0.1",
      "http://box.local",
      "https://example.com/v1/",
    ])
      expect(checkBaseUrl(url).ok).toBe(true)
    for (const url of [
      "http://example.com",
      "http://172.32.0.1",
      "http://8.8.8.8",
      "http://10.example.com",
      "http://localhost.evil.com",
      "http://[2001:db8::1]",
      "ftp://x",
      "https://u:p@x.com",
      "https://x.com/?key=1",
      "https://{resource}.openai.azure.com",
    ])
      expect(checkBaseUrl(url).ok).toBe(false)
  })

  test("an http address elsewhere is never contacted", () => {
    let called = false
    const s = setup("http://example.com/v1", {}, { fetch: async () => ((called = true), new Response()) })
    expect(() => s.client()).toThrow(expect.objectContaining({ code: "invalid_url" }))
    expect(called).toBe(false)
  })

  test("no connection, or a missing key, means no model", () => {
    const s = setup("https://example.test/v1", { presetId: "openai" }, { key: null })
    expect(() => s.client()).toThrow(expect.objectContaining({ code: "no_model" }))
    expect(() => s.llm.client("nope")).toThrow(expect.objectContaining({ code: "no_model" }))
  })

  test("a local host needs no key and sends none", async () => {
    const h = host(() => play("openai-no-usage.sse"))
    await collect(setup(h.url, { presetId: "ollama", hasKey: false }, { key: null }).client().stream(request()))
    expect(h.seen[0]!.headers.get("authorization")).toBeNull()
  })

  test("a held client sees a changed or removed key", async () => {
    const h = host(() => play("openai-no-usage.sse"))
    const s = setup(h.url, { presetId: "openai" })
    const client = s.client()
    s.llm.setSecret("c1", "sk-new")
    await collect(client.stream(request()))
    expect(h.seen[0]!.headers.get("authorization")).toBe("Bearer sk-new")
    s.llm.setSecret("c1", null)
    expect((await failure(client.stream(request()))).error.code).toBe("no_model")
  })

  test("a key does not follow a connection to a new address", async () => {
    const other = host(() => play("openai-no-usage.sse"))
    const h = host(() => play("openai-no-usage.sse"))
    const s = setup(h.url)
    const client = s.client()
    s.connections.set("c1", { ...s.connection, baseUrl: other.url })
    expect((await failure(client.stream(request()))).error.code).toBe("no_model")
    expect((await failure(client.stream(request()))).error.code).toBe("no_model")
    expect(other.seen.length).toBe(0)
    s.llm.setSecret("c1", KEY)
    await collect(client.stream(request()))
    expect(other.seen.length).toBe(1)
  })

  test("refuses a key that would end up quoted in a fetch error", () => {
    const s = setup("https://example.test/v1")
    expect(() => s.llm.setSecret("c1", "sk-a\nb")).toThrow(expect.objectContaining({ code: "invalid_input" }))
  })
})

describe("parallel limit", () => {
  const job = (llm: ReturnType<typeof setup>["llm"], order: number[], n: number, gates: (() => void)[], fail = false) =>
    llm.limit(
      "c1",
      () =>
        new Promise<void>((resolve, reject) => {
          order.push(n)
          gates.push(() => (fail ? reject(new Error("x")) : resolve()))
        }),
    )

  test("runs in arrival order and frees the slot after an error", async () => {
    const { llm } = setup("https://example.test/v1", { maxParallel: 2 })
    const order: number[] = []
    const gates: (() => void)[] = []
    const all = [1, 2, 3, 4].map((n) => job(llm, order, n, gates, n === 1).catch(() => {}))
    await eventually(() => order.length === 2)
    gates[0]!()
    await eventually(() => order.length === 3)
    gates[1]!()
    await eventually(() => order.length === 4)
    gates[2]!()
    gates[3]!()
    await Promise.all(all)
    expect(order).toEqual([1, 2, 3, 4])
  })

  test("a queued call can be cancelled without running or losing a slot", async () => {
    const { llm } = setup("https://example.test/v1", { maxParallel: 1 })
    const gate = Promise.withResolvers<void>()
    const first = llm.limit("c1", () => gate.promise)
    const stop = new AbortController()
    let ran = false
    const queued = llm.limit("c1", async () => void (ran = true), stop.signal)
    const third = llm.limit("c1", async () => "third")
    stop.abort()
    await expect(queued).rejects.toMatchObject({ code: "aborted" })
    gate.resolve()
    await first
    expect(await third).toBe("third")
    expect(ran).toBe(false)
  })

  test.each([
    ["openai", 3],
    ["qwen-token-plan", 2],
  ])("%s starts at %i", async (presetId, limit) => {
    const { llm } = setup("https://example.test/v1", { presetId })
    const order: number[] = []
    const gates: (() => void)[] = []
    void [1, 2, 3, 4, 5].map((n) => job(llm, order, n, gates))
    await Bun.sleep(5)
    expect(order.length).toBe(limit)
  })

  test("a 429 lowers the limit", async () => {
    const h = host(() => err("slow", 429))
    const s = setup(h.url, {}, { maxRetries: 0 })
    await failure(s.client().stream(request()))
    const order: number[] = []
    void [1, 2, 3].map((n) => job(s.llm, order, n, []))
    await Bun.sleep(5)
    expect(order.length).toBe(2)
  })
})

describe("connection test", () => {
  const model: Handler = async (req) => {
    if (req.headers.get("authorization") !== `Bearer ${KEY}`) return err("nope", 401)
    if (req.method === "GET") return req.path === "/v1/models" ? json({ data: [{ id: "m1" }] }) : err("Not Found", 404)
    if (req.path !== "/v1/chat/completions") return new Response("Not Found", { status: 404 })
    return req.body.model === "m1" ? sse(await fixture("openai-no-usage.sse")) : new Response("Not Found", { status: 404 })
  }

  test("passes with and without a model", async () => {
    const s = setup(host(model).url)
    expect(await s.client().test()).toMatchObject({ ok: true })
    expect(await s.client().test("m1")).toMatchObject({ ok: true, model: "m1" })
  })

  test("tells a wrong key, a wrong address, a missing model and no network apart", async () => {
    const h = host(model)
    expect((await setup(h.url, {}, { key: "sk-wrong" }).client().test("m1")).error?.code).toBe("llm_auth")
    expect((await setup(`${h.url}/oops`).client().test("m1")).error?.code).toBe("invalid_url")
    expect((await setup(`${h.url}/oops`).client().test()).error?.code).toBe("invalid_url")
    expect((await setup(h.url).client().test("gone")).error?.code).toBe("llm_model_not_found")
    expect((await setup("http://127.0.0.1:1/v1").client().test()).error?.code).toBe("network")
  })

  test("checks the key where the model list is public", async () => {
    const h = host((req) => (req.path === "/v1/key" ? err("no auth", 401) : json({ data: [] })))
    expect((await setup(h.url, { presetId: "openrouter" }).client().test()).error?.code).toBe("llm_auth")
  })
})

describe("catalogue", () => {
  test("has every host in the plan, each with a usable address", () => {
    expect(PROVIDER_PRESETS.map((p) => p.id)).toEqual([
      "anthropic",
      "openai",
      "gemini",
      "azure-openai",
      "claude-code",
      "antigravity",
      "codex",
      "openrouter",
      "deepinfra",
      "fireworks",
      "cerebras",
      "groq",
      "together",
      "mistral",
      "zai",
      "qwen",
      "deepseek",
      "moonshot",
      "qwen-token-plan",
      "kimi-coding-plan",
      "mistral-vibe",
      "zai-coding-plan",
      "ollama",
      "lmstudio",
      "custom",
    ])
    for (const p of PROVIDER_PRESETS.filter((p) => p.id !== "custom" && !p.cli)) {
      for (const url of [p.baseUrl, ...(p.regions ?? []).map((r) => r.baseUrl)])
        expect(checkBaseUrl(resolveBaseUrl(url, { resource: "my-res" })!).ok).toBe(true)
    }
    expect(PROVIDER_PRESETS.filter((p) => p.termsWarning).map((p) => p.id)).toEqual([
      "claude-code",
      "antigravity",
      "codex",
      "qwen-token-plan",
      "zai-coding-plan",
    ])
    expect(resolveBaseUrl(getPreset("azure-openai")!.baseUrl, { resource: "evil.com/x" })).toBeUndefined()
  })
})
