import { invalid, tooLarge, HttpError } from "./errors.ts"

/** Reads at most `max` bytes, counting as they arrive, whatever Content-Length claims. */
export async function readBody(req: Request, max: number): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(req.headers.get("content-length") ?? 0) > max) {
    await req.body?.cancel()
    throw tooLarge()
  }
  const chunks: Uint8Array[] = []
  let size = 0
  if (req.body) {
    const reader = req.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > max) {
        await reader.cancel()
        throw tooLarge()
      }
      chunks.push(value)
    }
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.byteLength
  }
  return out
}

// Postgres cannot store NUL or unpaired surrogates, so refuse them up front.
const unstorable = /\u0000|\p{Surrogate}/u

export async function readJson(req: Request, max: number): Promise<unknown> {
  if (!/^application\/json\s*(;|$)/i.test(req.headers.get("content-type") ?? "")) {
    throw new HttpError(415, "invalid_input", "Send application/json")
  }
  const bytes = await readBody(req, max)
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes), (key, value: unknown) => {
      if (unstorable.test(key) || (typeof value === "string" && unstorable.test(value))) throw new Error("unstorable")
      return value
    })
  } catch {
    throw invalid("The body is not valid JSON text")
  }
}
