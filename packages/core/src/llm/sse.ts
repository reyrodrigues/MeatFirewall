/**
 * Server-sent events from a byte stream. Chunk boundaries may fall anywhere: inside a line,
 * between CR and LF, or inside a multi-byte character.
 */
export interface SseEvent {
  event: string
  data: string
  /** The stream ended without the blank line that closes an event, so `data` may be cut off. */
  unterminated?: boolean
  /** A comment line, which hosts send to keep a quiet connection open. Only reported when asked for. */
  comment?: boolean
}

export function createSseParser(opts: { comments?: boolean } = {}) {
  const decoder = new TextDecoder()
  let buffer = ""
  let event = ""
  let data: string[] = []

  const flush = (out: SseEvent[], unterminated?: boolean) => {
    if (data.length) out.push({ event, data: data.join("\n"), ...(unterminated ? { unterminated } : {}) })
    event = ""
    data = []
  }
  const line = (text: string, out: SseEvent[]) => {
    if (text === "") return flush(out)
    if (text.startsWith(":")) {
      if (opts.comments) out.push({ event: "", data: "", comment: true })
      return
    }
    const colon = text.indexOf(":")
    const field = colon < 0 ? text : text.slice(0, colon)
    let value = colon < 0 ? "" : text.slice(colon + 1)
    if (value.startsWith(" ")) value = value.slice(1)
    if (field === "data") data.push(value)
    else if (field === "event") event = value
  }
  const drain = (out: SseEvent[], end: boolean) => {
    const breaks = /\r\n|\n|\r/g
    let start = 0
    for (let m = breaks.exec(buffer); m; m = breaks.exec(buffer)) {
      // A CR at the very end may be the first half of CRLF.
      if (m[0] === "\r" && breaks.lastIndex === buffer.length && !end) break
      line(buffer.slice(start, m.index), out)
      start = breaks.lastIndex
    }
    buffer = buffer.slice(start)
  }

  return {
    push(chunk: Uint8Array): SseEvent[] {
      const out: SseEvent[] = []
      buffer += decoder.decode(chunk, { stream: true })
      drain(out, false)
      return out
    },
    end(): SseEvent[] {
      const out: SseEvent[] = []
      buffer += decoder.decode()
      drain(out, true)
      if (buffer) line(buffer, out)
      buffer = ""
      flush(out, true)
      return out
    },
  }
}

export async function* parseSse(chunks: AsyncIterable<Uint8Array>, opts: { comments?: boolean } = {}): AsyncGenerator<SseEvent> {
  const parser = createSseParser(opts)
  for await (const chunk of chunks) yield* parser.push(chunk)
  yield* parser.end()
}
