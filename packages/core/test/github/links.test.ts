import { expect, test } from "bun:test"
import { diffLines, pageOf, pathDigest } from "@meatfirewall/shared"

const gh = "https://github.com/acme/app/pull/7"
const gl = "https://gitlab.example.com/group/sub/app/-/merge_requests/7"
const headSha = "a".repeat(40)
// One line removed, two added in its place.
const [same, removed, added, second] = diffLines("@@ -10,2 +10,3 @@\n same\n-old\n+new\n+more")

test("a file, and a line that is there after the change, open in the file at the reviewed commit", () => {
  expect(pageOf({ prUrl: gh, headSha, path: "src/a b#.ts" })).toBe(`https://github.com/acme/app/blob/${headSha}/src/a%20b%23.ts`)
  expect(pageOf({ prUrl: gh, headSha, path: "src/a.ts", line: added })).toBe(`https://github.com/acme/app/blob/${headSha}/src/a.ts#L11`)
  expect(pageOf({ prUrl: gh, headSha, path: "README.md", line: same })).toBe(
    `https://github.com/acme/app/blob/${headSha}/README.md?plain=1#L10`,
  )
  expect(pageOf({ prUrl: gl, headSha, path: "src/a.ts", line: second })).toBe(
    `https://gitlab.example.com/group/sub/app/-/blob/${headSha}/src/a.ts#L12`,
  )
})

test("a removed line or file opens in the changes", async () => {
  const digest = await pathDigest(gh, "go.mod")
  // As GitHub names go.mod on the page of any pull request.
  expect(digest).toBe("33ef32bf6c23acb95f5902d7097b7a1d5128ca061167ec0716715b0b9eeaa5f6")
  expect(pageOf({ prUrl: gh, headSha, path: "go.mod", digest, line: removed })).toBe(`${gh}/files#diff-${digest}L11`)
  expect(pageOf({ prUrl: gh, headSha, path: "go.mod", digest, removed: true })).toBe(`${gh}/files#diff-${digest}`)
  const sha1 = await pathDigest(gl, "go.mod")
  expect(sha1).toHaveLength(40)
  expect(pageOf({ prUrl: gl, headSha, path: "go.mod", digest: sha1, line: removed })).toBe(`${gl}/diffs#${sha1}_11_11`)
})

test("without a commit or a digest it is still the pull request's page", () => {
  expect(pageOf({ prUrl: gh, path: "a.ts" })).toBe(`${gh}/files`)
  expect(pageOf({ prUrl: gh, headSha: "x/../y", path: "a.ts" })).toBe(`${gh}/files`)
})
