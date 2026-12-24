// The model's JSON, parsed strictly. Field errors are returned so one repair
// request can name them; bad step entries are dropped, since code fills the gaps.
import { z } from "zod"
import type { RawStep } from "./steps.ts"

const text = (max: number) => z.string().transform((s) => s.trim().slice(0, max))

const rows = z.array(z.tuple([z.number().int(), z.number().int()])).max(100)
/** Below this the model itself is not sure that a concern is real and worth acting on. */
export const SURE_ENOUGH = 70
/** A model that leaves these out, or gets them wrong, is taken at its word. */
const weight = { kind: z.string().optional().catch(undefined), confidence: z.number().optional().catch(undefined) }
/** Asking the model to leave small things out works less well than having it say which they are. */
const worthIt = (c: { text: string; kind?: string; confidence?: number }) =>
  Boolean(c.text) && c.kind !== "nit" && (c.confidence ?? 100) >= SURE_ENOUGH

/** Rows are a help, not a condition: a concern without usable ones is still a concern. */
const rawConcern = z.union([
  text(600).transform((said) => ({ text: said, rows: [] as [number, number][] })),
  z.object({ text: text(600), rows: rows.catch([]).default([]), ...weight }),
])

const common = {
  severity: z.number().int().min(1).max(5),
  title: text(140).pipe(z.string().min(1)),
  what: text(4000),
  why: text(4000),
  intent: z.enum(["matches", "partial", "diverges", "unexplained"]),
  concerns: z.array(rawConcern).transform((a) =>
    a
      .filter(worthIt)
      .slice(0, 8)
      .map(({ text, rows }) => ({ text, rows })),
  ),
  sessions: z.array(z.string()).transform((a) => a.slice(0, 16)),
}

const rawRemark = z.object({
  from: z.coerce.number().int(),
  text: text(400).pipe(z.string().min(1)),
  rows: rows.catch([]).default([]),
  confidence: weight.confidence,
})
export type RawRemark = Pick<z.infer<typeof rawRemark>, "from" | "text" | "rows">
const MAX_REMARKS = 3

const rawStep = z.object({ title: text(120), note: text(1200), rows })

export const stepsReply = z.object({
  ...common,
  /** An extra: a reply is good without it, or with one that cannot be read. */
  remarks: z
    .array(z.unknown())
    .catch([])
    .default([])
    .transform((a): RawRemark[] =>
      a
        .flatMap((r) => {
          const p = rawRemark.safeParse(r)
          return p.success && (p.data.confidence ?? 100) >= SURE_ENOUGH ? [{ from: p.data.from, text: p.data.text, rows: p.data.rows }] : []
        })
        .slice(0, MAX_REMARKS),
    ),
  steps: z.array(z.unknown()).transform((a): RawStep[] =>
    a.slice(0, 40).flatMap((s) => {
      const p = rawStep.safeParse(s)
      return p.success ? [p.data] : []
    }),
  ),
})
export type StepsReply = z.infer<typeof stepsReply>

export const overviewReply = z.object({ ...common, chunkTitles: z.array(text(100)) })
export type OverviewReply = z.infer<typeof overviewReply>

export type Parsed<T> = { ok: true; data: T } | { ok: false; problem: string }

function candidates(reply: string): string[] {
  const out: string[] = []
  // The outermost braces first: a fence inside a JSON string would cut a fenced match short.
  const open = reply.indexOf("{")
  const close = reply.lastIndexOf("}")
  if (open >= 0 && close > open) out.push(reply.slice(open, close + 1))
  for (const m of reply.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n```/g)) out.push(m[1]!)
  return out
}

export function parseReply<S extends z.ZodType>(reply: string, schema: S): Parsed<z.output<S>> {
  let problem = "The reply did not contain a JSON object."
  for (const candidate of candidates(reply)) {
    let value: unknown
    try {
      value = JSON.parse(candidate)
    } catch {
      problem = "The JSON did not parse."
      continue
    }
    const parsed = schema.safeParse(value)
    if (parsed.success) return { ok: true, data: parsed.data }
    problem = parsed.error.issues
      .slice(0, 8)
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ")
  }
  return { ok: false, problem }
}
