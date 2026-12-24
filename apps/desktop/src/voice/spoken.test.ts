import { describe, expect, it } from "vitest"
import { isSend, parseSpoken, spokenName } from "./spoken.ts"

const files = [
  "src/app/sitemap.ts",
  "src/components/AuthGuard.tsx",
  "src/a/layout.tsx",
  "src/b/layout.tsx",
  "src/i18n/namespaces.test.ts",
].map((path) => ({ path }))

describe("parseSpoken", () => {
  // The first of each pair is what the Mac's recogniser really wrote.
  it.each([
    ["Skip", { action: "next_file" }],
    ["next chunk", { action: "next_chunk" }],
    ["Next, chunk.", { action: "next_chunk" }],
    ["Chunk three", { action: "open_chunk", chunkIndex: 2 }],
    ["Go to chunk 12.", { action: "open_chunk", chunkIndex: 11 }],
    ["Next song", { action: "next_chunk" }],
    ["Previous junk.", { action: "previous_chunk" }],
    ["Junk three", { action: "open_chunk", chunkIndex: 2 }],
    ["Cause", { action: "pause" }],
    ["Resume autopilot", { action: "play" }],
    ["Open sitemap", { action: "open_file", path: "src/app/sitemap.ts" }],
    ["open the auth guard file", { action: "open_file", path: "src/components/AuthGuard.tsx" }],
    // From the Windows and Linux recogniser.
    ["Start autopiled", { action: "play" }],
    ["Stock autopilot", { action: "pause" }],
    ["Next fowl", { action: "next_file" }],
    ["Open sittle map", { action: "open_file", path: "src/app/sitemap.ts" }],
    ["Open AuthGuard.tsx", { action: "open_file", path: "src/components/AuthGuard.tsx" }],
    ["open namespaces test", { action: "open_file", path: "src/i18n/namespaces.test.ts" }],
  ])("%s", (text, move) => expect(parseSpoken(text, files)).toEqual(move))

  it.each([
    "open layout",
    "open layouts",
    "open site",
    "stop the pilot",
    "start a pilot study",
    "Open North guard",
    "what is next on the list",
    "we can skip lunch",
    "approve",
    "chunk",
    "play the next song please now",
    "a big change",
    "cause it broke",
  ])("ignores %j", (text) => expect(parseSpoken(text, files)).toBeNull())
})

it("knows how names are said, and the word that sends", () => {
  expect(spokenName("src/routeAccess.test.ts")).toBe("route access test")
  expect(isSend("Send it.")).toBe(true)
  expect(isSend("send the list to the server")).toBe(false)
})
