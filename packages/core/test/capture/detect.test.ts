import { describe, expect, test } from "bun:test"
import { extractPRUrl, isPRCreateCommand, parseStrictPRUrl } from "../../src/capture/detect.ts"

describe("detection", () => {
  test.each([
    ["gh pr create --fill", true],
    ["cd repo && gh pr create", true],
    ["FOO=1 command gh pr create", true],
    ["git push\ngh pr create -t x", true],
    ["(gh pr create)", true],
    ["echo gh pr create", false],
    ['echo "a && gh pr create"', false],
    ["cat <<EOF\ngh pr create\nEOF", false],
    ["cat <<'EOF' > f\ntext\nEOF\ngh pr create", true],
    ["gh pr view", false],
    ["git push && glab mr create --fill --yes", true],
    ["glab mr new", true],
    ["glab mr view", false],
    ["glab pr create", false],
    ["echo glab mr create", false],
  ])("%p is detected correctly", (command, expected) => {
    expect(isPRCreateCommand(command)).toBe(expected)
  })

  test("prefers the URL gh printed on its own line", () => {
    expect(extractPRUrl("see https://github.com/a/b/pull/1 for context\nhttps://github.com/o/r/pull/2\n")).toBe(
      "https://github.com/o/r/pull/2",
    )
    expect(extractPRUrl("a pull request already exists: https://github.com/o/r/pull/3.")).toBe("https://github.com/o/r/pull/3")
    expect(extractPRUrl("https://gitlab.com/o/r/pull/3")).toBeUndefined()
    expect(
      extractPRUrl("Creating merge request for f into main in o/s/r\n\n!4 Title (f)\n https://gitlab.com/o/s/r/-/merge_requests/4\n"),
    ).toBe("https://gitlab.com/o/s/r/-/merge_requests/4")
    expect(extractPRUrl("Opened (https://git.corp.example/o/r/-/merge_requests/5).")).toBe(
      "https://git.corp.example/o/r/-/merge_requests/5",
    )
  })

  test("accepts only canonical URLs", () => {
    expect(parseStrictPRUrl("https://github.com/o/r.js/pull/12/")).toMatchObject({
      id: "o-r.js-12",
      url: "https://github.com/o/r.js/pull/12",
    })
    for (const bad of [
      "http://github.com/o/r/pull/1",
      "https://github.com/o/r/pull/0",
      "https://github.com/o/r/pull/1/files",
      "https://github.com/o/r/issues/1",
      " https://github.com/o/r/pull/1",
      "https://gitlab.com/o/r/-/merge_requests/1/diffs",
      " https://gitlab.com/o/r/-/merge_requests/1",
    ]) {
      expect(parseStrictPRUrl(bad)).toBeUndefined()
    }
  })
})
