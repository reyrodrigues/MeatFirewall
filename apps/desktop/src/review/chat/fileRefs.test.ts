import { describe, expect, it } from "vitest"
import { findFileRefs, httpsUrl, parseFileRef } from "./fileRefs.ts"

describe("file references", () => {
  it("finds path:line", () => {
    expect(findFileRefs("see src/a.ts:12, and apps/x/y.test.tsx:3-9.").map((f) => f.ref)).toEqual([
      { path: "src/a.ts", line: 12 },
      { path: "apps/x/y.test.tsx", line: 3 },
    ])
    expect(parseFileRef("README.md:1")).toEqual({ path: "README.md", line: 1 })
  })
  it("leaves hosts, urls, absolute and climbing paths alone", () => {
    for (const text of ["localhost:80", "example.com:443", "https://h.io/a.ts:1", "/etc/x.sh:1", "../x.ts:1", "a/../b.ts:2", "a.ts"]) {
      expect(findFileRefs(text), text).toEqual([])
    }
  })
  it("allows https only, without credentials", () => {
    expect(httpsUrl("https://github.com/a")).toBe("https://github.com/a")
    for (const href of [
      "http://a.io",
      "javascript:alert(1)",
      "data:text/html,x",
      "//a.io",
      "/a",
      "file:///etc",
      "https://u:p@a.io",
      undefined,
    ]) {
      expect(httpsUrl(href), String(href)).toBeNull()
    }
  })
})
