import { expect, test } from "bun:test"
import { DOWNLOAD_TARGETS, downloadPath } from "../data/site"
import worker from "./index"

function visit(path: string, init?: RequestInit, write?: () => void) {
  const points: unknown[] = []
  const env = { DOWNLOADS: { writeDataPoint: write ?? ((point: unknown) => void points.push(point)) } }
  const request = new Request(`https://www.meatfirewall.com${path}`, init)
  const response = worker.fetch(request, env)
  return { response, points }
}

test("every download is counted and sent on, without a cookie", () => {
  for (const { id, href } of DOWNLOAD_TARGETS) {
    const { response, points } = visit(downloadPath(id))
    expect(response.status).toBe(302)
    expect(response.headers.get("location")).toBe(href)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(response.headers.has("set-cookie")).toBe(false)
    expect(points).toEqual([{ indexes: [id] }])
  }
})

test("nothing about the visitor is stored", () => {
  const headers = { "user-agent": "Mozilla/5.0", "cf-connecting-ip": "203.0.113.7", referer: "https://example.com/" }
  expect(visit("/get/macos-arm64", { headers }).points).toEqual([{ indexes: ["macos-arm64"] }])
})

test("crawlers, prefetches and HEAD are sent on but not counted", () => {
  const ignored: RequestInit[] = [
    { method: "HEAD" },
    { headers: { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)" } },
    { headers: { "sec-purpose": "prefetch" } },
  ]
  for (const init of ignored) {
    const { response, points } = visit("/get/macos-arm64", init)
    expect(response.status).toBe(302)
    expect(points).toEqual([])
  }
})

test("a download still works when counting fails", () => {
  const { response } = visit("/get/windows-x64", undefined, () => {
    throw new Error("down")
  })
  expect(response.status).toBe(302)
})

test("an unknown download goes to the download page, uncounted", () => {
  const { response, points } = visit("/get/linux")
  expect(response.headers.get("location")).toBe("https://www.meatfirewall.com/download/")
  expect(points).toEqual([])
})
