import { describe, expect, test } from "bun:test"
import { createSseParser, type SseEvent } from "../../src/llm/sse.ts"

const text = ': a comment\r\nevent: one\r\ndata: {"t":"é 🌍 日本"}\r\n\r\ndata:two\ndata: lines\n\nid: 9\rretry: 5\rdata: cr only\r\r\n'
const expected: SseEvent[] = [
  { event: "one", data: '{"t":"é 🌍 日本"}' },
  { event: "", data: "two\nlines" },
  { event: "", data: "cr only" },
]
const parse = (chunks: Uint8Array[]) => {
  const p = createSseParser()
  return [...chunks.flatMap((c) => p.push(c)), ...p.end()]
}

describe("SSE parser", () => {
  const bytes = new TextEncoder().encode(text)

  test("gives the same events for every split point", () => {
    for (let i = 0; i <= bytes.length; i++) expect(parse([bytes.slice(0, i), bytes.slice(i)])).toEqual(expected)
  })

  test("survives one byte at a time", () => {
    expect(parse([...bytes].map((b) => new Uint8Array([b])))).toEqual(expected)
  })

  test("marks an event the stream ended inside", () => {
    expect(parse([new TextEncoder().encode("data: a\n\ndata: {\"cu")])).toEqual([
      { event: "", data: "a" },
      { event: "", data: '{"cu', unterminated: true },
    ])
  })
})
