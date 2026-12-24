import "./setup.ts"
import { describe, expect, test } from "bun:test"
import { gzipSync } from "node:zlib"
import { parseContextComment } from "../../src/publish/import.ts"
import { redactText } from "../../src/publish/secrets.ts"
import { FAKE } from "../../../../fixtures/5A/secrets.ts"
import { World } from "./fakes.ts"

const b64 = (s: string) => Buffer.from(s).toString("base64")

describe("scanner", () => {
  const cases: [string, string, string][] = [
    ...Object.entries(FAKE)
      .filter(([name]) => name !== "password")
      .map(([name, secret]): [string, string, string] => [name, `the value ${secret} here`, secret]),
    ["assignment", `const password = "${FAKE.password}"`, FAKE.password],
    ["json", `{"client_secret": "${FAKE.password}"}`, FAKE.password],
    ["yaml", `db_password: ${FAKE.password}`, FAKE.password],
    ["header", `Authorization: Bearer ${FAKE.password}`, FAKE.password],
    ["curl", `curl -u admin:${FAKE.password} https://example.invalid`, FAKE.password],
    [".env line", `+DATABASE_URL=fake-db-value-123`, "fake-db-value-123"],
    [".env block", `HOST_NAME=internal-box\nREGION_ID=eu-fake-1\nAPP_MODE=production`, "internal-box"],
    ["base64", `data: ${b64(`token=${FAKE.github}`)}`, b64(`token=${FAKE.github}`)],
    ["gzip+base64", `gz:${gzipSync(`x ${FAKE.anthropic}`).toString("base64")}`, gzipSync(`x ${FAKE.anthropic}`).toString("base64")],
    ["cut-off key", FAKE.privateKey.slice(0, 60), FAKE.privateKey.slice(32, 60)],
    ["unlabelled 32-char hex", "use 5f2a9c1e8b7d4a6f0c3e2b1d9a8f7e6c for the staging service", "5f2a9c1e8b7d4a6f0c3e2b1d9a8f7e6c"],
    [
      "unlabelled 64-char hex",
      "the signing secret is 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 and it rotates",
      "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    ],
    ["bare secret base32", "2FA secret JBSWY3DPEHPK3PXP if you need it", "JBSWY3DPEHPK3PXP"],
    ["bare backup code base32", "backup code JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP for recovery", "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP"],
    ["UUID client id", "client id is 3f2c1b0a-9e8d-7c6f-5a4b-3c2d1e0f9a8b on prod", "3f2c1b0a-9e8d-7c6f-5a4b-3c2d1e0f9a8b"],
    ["header value prose", "pass it as X-Api-Key value k9TmQ2vL7xWz4Rd8", "k9TmQ2vL7xWz4Rd8"],
    ["labelled hex", "the token: 5f2a9c1e8b7d4a6f0c3e2b1d9a8f7e6c", "5f2a9c1e8b7d4a6f0c3e2b1d9a8f7e6c"],
    ["high-entropy value", "value: qZ3vJ8xT1mK5pR9wL2cD6fG0aH4bN7sQ", "qZ3vJ8xT1mK5pR9wL2cD6fG0aH4bN7sQ"],
    ["password is", "the database password is Hunter2SuperSecret!", "Hunter2SuperSecret!"],
    ["dashed hex", "serial 5f2a9c1e-8b7d4a6f-0c3e2b1d-9a8f7e6c-55aa11bb", "5f2a9c1e-8b7d4a6f-0c3e2b1d-9a8f7e6c-55aa11bb"],
    ["lowercase base32 totp", "totp jbswy3dpehpk3pxpjbswy3dp", "jbswy3dpehpk3pxpjbswy3dp"],
    ["mixed-case signing value", "the signing value is XkQmVbzTnpRwdWcqHsYj", "XkQmVbzTnpRwdWcqHsYj"],
  ]
  for (const [name, text, secret] of cases)
    test(name, () => {
      const out = redactText(text, "x")
      expect(out.text).not.toContain(secret)
      expect(out.findings.length).toBeGreaterThan(0)
      for (const f of out.findings) expect(f.preview).not.toContain(secret)
    })

  test("leaves ordinary code and prose alone", () => {
    const text = [
      "const token: string = process.env.API_TOKEN",
      "password: z.string().min(8), secret = config.secret, token = getToken()",
      "Fix the token refresh in packages/core/src/server/handlers.ts",
      "commit 3f786850e387550fdab836ed7e6dc881de23001b session 11111111-2222-3333-4444-555555555555",
      "getUserByIdentifierVersion2FromCache",
      "const maxTokens = 128000",
      "See https://github.com/acme/app/pull/7 and @meatfirewall/shared",
      "integrity sha512-q7Zp2Lm9Xv4Kd8Rt1Wb6Ns3Hy5Jc0q7Zp2Lm9Xv4Kd8Rt1==",
    ].join("\n")
    const allow = new Set(["3f786850e387550fdab836ed7e6dc881de23001b", "11111111-2222-3333-4444-555555555555"])
    expect(redactText(text, "x", undefined, allow)).toEqual({ text, findings: [] })
  })

  test("large hostile text is scanned quickly", () => {
    const started = performance.now()
    for (const unit of ["password=", "a://a:", "-----BEGIN ", "aB3", "eyJaaaaaaaa.", "A=1\n", 'token "'])
      redactText(unit.repeat(Math.ceil(200_000 / unit.length)), "x")
    expect(performance.now() - started).toBeLessThan(10_000)
  }, 60_000)

  test("ids are stable, and a kept one survives", () => {
    const first = redactText(`a ${FAKE.github} b`, "x").findings[0]!
    expect(redactText(`${FAKE.github}`, "y").findings[0]!.id).toBe(first.id)
    expect(redactText(`a ${FAKE.github}`, "x", new Set([first.id])).text).toContain(FAKE.github)
  })
})

describe("secrets in a published context", () => {
  const decoded = (body: string) => JSON.stringify(parseContextComment(body))

  test("redacted in every field, also once clipped and compressed", async () => {
    const w = World.ready()
    w.asks = [`${"x ".repeat(295)}${FAKE.github}`, `the db password is ${FAKE.password}`, `and again ${FAKE.password} bare`]
    w.touches["src/a.ts"] = [{ prompt: FAKE.postgres, rationale: FAKE.jwt, change: `KEY = '${FAKE.random}'\n${FAKE.privateKey}` }]
    // Enough text to force the gzip encoding.
    for (let i = 0; i < 40; i++)
      w.store.messages.push(
        {
          id: `u${i}`,
          prId: w.store.pr.id,
          path: "src/a.ts",
          role: "user",
          text: `question ${i} ${FAKE.slack}`,
          status: "done",
          createdAt: i * 2,
        },
        {
          id: `a${i}`,
          prId: w.store.pr.id,
          path: "src/a.ts",
          role: "assistant",
          text: `answer ${"long ".repeat(200)} ${FAKE.stripe}`,
          status: "done",
          createdAt: i * 2 + 1,
        },
      )
    w.store.briefs[0]!.why = `It used ${FAKE.openai}`
    const preview = await w.publish.contextPreview(w.previewInput({ note: `note ${FAKE.google}` }))
    expect(preview.body).toContain("\ngz:")
    const all = preview.body + decoded(preview.body) + JSON.stringify(preview.secrets)
    for (const secret of [
      FAKE.github,
      FAKE.github.slice(0, 12),
      FAKE.password,
      "FakePassw0rd",
      FAKE.jwt,
      FAKE.random,
      "RkFLRUZBS0VGQUtF",
      FAKE.slack,
      FAKE.stripe,
      FAKE.openai,
      FAKE.google,
    ])
      expect(all).not.toContain(secret)
    expect(preview.secrets.length).toBeGreaterThanOrEqual(8)
  })

  test("a .env change is withheld whole, and keeping a finding publishes it", async () => {
    const w = World.ready()
    w.addFile(".env.local")
    w.verdict(".env.local", "approved")
    w.touches[".env.local"] = [{ change: "colour = blue-ish" }]
    const first = await w.publish.contextPreview(w.input)
    expect(decoded(first.body)).not.toContain("blue-ish")
    const note = `token ${FAKE.github}`
    const { secrets } = await w.publish.contextPreview(w.previewInput({ note }))
    const keep = secrets.map((s) => s.id)
    const { preview } = await w.previewAndPublish({ note, keepSecrets: keep })
    expect(decoded(preview.body)).toContain(FAKE.github)
    expect(w.github.commentList[0]!.body).toBe(preview.body)
  })
})
