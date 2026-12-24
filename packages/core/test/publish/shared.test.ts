import "./setup.ts"
import { describe, expect, test } from "bun:test"
import { AppError, type WrittenContext } from "@meatfirewall/shared"
import { MARKER, SHARED_MARKER } from "../../src/publish/format.ts"
import { parseContextComment } from "../../src/publish/import.ts"
import { readWritten, saveWritten, writtenFor, writtenKey } from "../../src/review/written.ts"
import { triage } from "../../src/review/triage.ts"
import { FAKE } from "../../../../fixtures/5A/secrets.ts"
import { World } from "./fakes.ts"

const ID = "acme-app-7"
const written = (over: Partial<WrittenContext> = {}): WrittenContext => ({
  summary: "Greets people.",
  goals: [{ text: "Say hello", stated: true, from: "description" }],
  unannounced: ["src/a.ts also logs"],
  unsupported: [],
  questions: ["Why now?"],
  files: { "src/a.ts": "Holds the greeting." },
  order: ["src/a.ts"],
  skip: {},
  commits: 2,
  model: "m",
  createdAt: 5,
  ...over,
})
const keyOf = async (w: World) => writtenKey({ details: (await w.github.details()).data, files: [], diffs: {} })

/** A pull request without sessions, whose purpose was worked out here. */
async function alone(login: string, context: WrittenContext | null = written()): Promise<World> {
  const w = World.ready()
  w.store.pr.sessions = []
  w.deps.sessions.transcripts = async () => []
  w.deps.sessions.fileMap = async () => ({ byFile: {}, sessionHits: {} })
  w.github.login = login
  if (context) saveWritten(w.deps.store, ID, await keyOf(w), context)
  return w
}
const shared = (w: World) => w.github.commentList.filter((c) => c.body.startsWith(SHARED_MARKER))
/** The comment a reviewer named ann leaves. */
async function fromAnn(context = written()) {
  const w = await alone("ann", context)
  await w.publish.submitReview(await w.planned())
  return shared(w)[0]!.body
}

describe("sharing with a review", () => {
  for (const verdict of ["approved", "changes"] as const) {
    test(`goes along when files are ${verdict}, as shown, resolved, after the review`, async () => {
      const w = await alone("ann")
      w.verdict("src/a.ts", verdict, "PRIVATE-NOTE")
      w.store.messages = [{ id: "1", prId: ID, path: "src/a.ts", role: "user", text: "PRIVATE-CHAT", status: "done", createdAt: 1 }]
      const plan = await w.publish.plan(w.input)
      expect(await w.publish.submitReview(await w.planned())).toEqual({})
      expect(w.github.writes).toEqual(["review", "create", "minimize"])
      expect(shared(w).map((c) => c.body)).toEqual([plan.sharedContext!.body])
      const body = shared(w)[0]!.body
      expect(body).toContain("Greets people.")
      expect(body).not.toContain("PRIVATE")
      expect(parseContextComment(body)).toBeUndefined()
      expect(parseContextComment(body, SHARED_MARKER)).toMatchObject({
        files: {},
        sessions: [],
        qa: [],
        inferred: { key: await keyOf(w), context: { summary: "Greets people.", files: { "src/a.ts": "Holds the greeting." } } },
      })
    })
  }

  test("not when there is none, sessions are known, the author uploaded one, or a colleague shared it", async () => {
    const none = await alone("ann", null)
    const recorded = await alone("ann")
    recorded.store.pr.sessions = World.ready().store.pr.sessions
    const real = await alone("ann")
    real.store.remote = { url: "u", author: "author", updatedAt: "", context: {} }
    const taken = await alone("ann", written({ sharedBy: "bob" }))
    for (const w of [none, recorded, real, taken]) {
      expect((await w.publish.plan(w.input)).sharedContext).toBeNull()
      await w.publish.submitReview(await w.planned())
      expect(w.github.writes).toEqual(["review"])
    }
  })

  test("a colleague who was faster is not repeated, and an own older one is updated", async () => {
    const body = await fromAnn()
    const w = await alone("bob")
    const planned = await w.planned()
    w.github.addComment("ann", body)
    await w.publish.submitReview(planned)
    expect(w.github.writes).toEqual(["review"])

    const again = await alone("ann")
    again.github.addComment("ann", `${SHARED_MARKER}\nold`)
    await again.publish.submitReview(await again.planned())
    expect(again.github.writes).toEqual(["review", "update", "minimize"])
    expect(shared(again)).toHaveLength(1)
  })

  test("a failure leaves the review posted and says so", async () => {
    const w = await alone("ann")
    w.github.createComment = async () => {
      throw new AppError("network", "GitHub is down")
    }
    expect(await w.publish.submitReview(await w.planned())).toEqual({ contextError: "GitHub is down" })
    expect(w.github.reviews).toHaveLength(1)
    expect(w.store.pr.submittedReview).toMatchObject({ event: "APPROVE" })
  })

  test("context that changed since the plan is shown again first", async () => {
    const w = await alone("ann")
    const planned = await w.planned()
    saveWritten(w.deps.store, ID, await keyOf(w), written({ summary: "Something else." }))
    await expect(w.publish.submitReview(planned)).rejects.toMatchObject({ code: "conflict" })
    expect(w.github.writes).toEqual([])
  })

  test("secrets and local paths are taken out, and listed", async () => {
    const w = await alone(
      "ann",
      written({ summary: `Uses ${FAKE.github} in /home/bob/x`, questions: [FAKE.github], files: { "src/a.ts": FAKE.github } }),
    )
    const plan = await w.publish.plan(w.input)
    expect(plan.secrets.length).toBeGreaterThan(0)
    expect(plan.sharedContext!.body).not.toContain(FAKE.github)
    expect(JSON.stringify(parseContextComment(plan.sharedContext!.body, SHARED_MARKER))).not.toMatch(new RegExp(`${FAKE.github}|/home/bob`))
  })
})

describe("the next reviewer", () => {
  test("takes it from a colleague while the pull request is the same, and says whose it is", async () => {
    const body = await fromAnn()
    const w = await alone("bob", null)
    w.github.addComment("ann", body)
    expect(await w.remote.importContext(ID)).toBeNull()
    expect(readWritten(w.deps.store, ID, await keyOf(w))?.context).toMatchObject({
      summary: "Greets people.",
      order: ["src/a.ts"],
      sharedBy: "ann",
    })

    const moved = await alone("bob", null)
    moved.github.head = "f".repeat(40)
    moved.github.addComment("ann", body)
    await moved.remote.importContext(ID)
    expect(readWritten(moved.deps.store, ID)).toBeUndefined()
  })

  test("not from strangers or the author, and never over what was worked out here", async () => {
    const body = await fromAnn()
    for (const [author, role] of [
      ["eve", "NONE"],
      ["eve", "CONTRIBUTOR"],
      ["author", "MEMBER"],
    ] as const) {
      const w = await alone("bob", null)
      w.github.addComment(author, body, undefined, role)
      await w.remote.importContext(ID)
      expect(readWritten(w.deps.store, ID)).toBeUndefined()
    }
    const own = await alone("bob", written({ summary: "Mine." }))
    own.github.addComment("ann", body)
    await own.remote.importContext(ID)
    expect(readWritten(own.deps.store, ID)?.context.summary).toBe("Mine.")
  })
})

describe("the author's upload", () => {
  test("carries what was worked out when no session was found, marked as such, and the reviewer gets it", async () => {
    const w = await alone("author")
    const { preview } = await w.previewAndPublish()
    expect(preview.inferred).toBe(true)
    expect(preview.body.startsWith(MARKER)).toBe(true)
    expect(preview.body).toContain("No agent session was found, so `m` worked this out")

    const r = await alone("bob", null)
    r.github.addComment("author", preview.body)
    expect(await r.remote.importContext(ID)).not.toBeNull()
    expect(writtenFor(r.deps.store, r.store.pr, await keyOf(r))).toMatchObject({ summary: "Greets people.", sharedBy: "author" })
    expect(r.remote.digest(ID)).toContain("worked out by a model and not told by the author")
    expect(r.remote.fileHistory(ID, "src/a.ts")).toContain("Holds the greeting.")
  })

  test("with sessions, nothing worked out goes along", async () => {
    const w = World.ready()
    saveWritten(w.deps.store, ID, await keyOf(w), written())
    expect((await w.publish.contextPreview(w.previewInput())).inferred).toBeUndefined()
  })

  test("cannot hide a file with their own brief", async () => {
    const w = await alone("bob", null)
    const details = (await w.github.details()).data
    w.store.briefs = []
    w.store.states.clear()
    w.brief("src/a.ts", { severity: 1, concerns: [], origin: "imported" })
    w.store.remote = {
      url: "u",
      author: "author",
      updatedAt: "",
      context: { inferred: { key: await keyOf(w), context: written({ unannounced: [], skip: { "src/a.ts": "Nothing here" } }) } },
    }
    const reason = () =>
      triage(w.deps.store, w.store.pr, details).skipReason(w.github.fileList[0]!, w.github.diff["src/a.ts"], w.hash("src/a.ts"))
    expect(reason()).toBeUndefined()
    w.store.briefs[0]!.origin = "local"
    expect(reason()).toContain("Nothing here")
  })
})
