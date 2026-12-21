/**
 * What one change does to one stored record. Pure, so a batch behaves like the same changes sent
 * one at a time. An edit made from the current version (`base`) wins whatever the clocks say;
 * otherwise the newer time wins and ties go to what is stored.
 */
import { FIELDS, type Change } from "./schema.ts"

type Data = Record<string, unknown>
type Times = Record<string, number | undefined>
export interface Stored {
  deleted: boolean
  /** The newest time anywhere in the record. */
  updatedAt: number
  seq: number
  data: Data | null
}
export type Merged = { status: "stale" | "unchanged" } | { status: "applied"; deleted: boolean; updatedAt: number; data: Data | null }

/** Equal as JSON, whatever the key order. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && same((a as Data)[k], (b as Data)[k]))
}

/**
 * A record as the pieces that are edited separately, each with a value and a time. A PR's plain
 * fields are one piece, "record", timed by the change itself and kept as `at.record`.
 */
function pieces(kind: "pr" | "fileState", data: Data, recordTime?: number): Map<string, { value: unknown; time: number | undefined }> {
  const at = (data.at ?? {}) as Times
  const out = new Map<string, { value: unknown; time: number | undefined }>(FIELDS[kind].map((f) => [f, { value: data[f], time: at[f] }]))
  if (kind === "pr") {
    const rest = { ...data }
    for (const f of [...FIELDS.pr, "at"]) delete rest[f]
    out.set("record", { value: rest, time: recordTime ?? at.record })
  }
  return out
}

function assemble(all: ReturnType<typeof pieces>): { data: Data; newest: number } {
  const data: Data = {}
  const at: Times = {}
  for (const [name, { value, time }] of all) {
    if (name === "record") Object.assign(data, value)
    else if (value !== undefined) data[name] = value
    if (time !== undefined) at[name] = time
  }
  return { data: { ...data, at }, newest: Math.max(0, ...Object.values(at).map((t) => t!)) }
}

export function merge(old: Stored | undefined, c: Change): Merged {
  if (c.kind === "chatMessage") {
    if (old) return { status: !old.deleted && same(old.data, c.data) ? "unchanged" : "stale" }
    return { status: "applied", deleted: false, updatedAt: c.updatedAt, data: c.data }
  }
  const current = old !== undefined && c.base === old.seq
  /** A time that beats `over` when the edit is current but its Mac's clock is behind. */
  const bumped = (time: number, over: number | undefined) => (current && over !== undefined ? Math.max(time, over + 1) : time)

  if (c.deleted) {
    if (old?.deleted && c.updatedAt <= old.updatedAt) return { status: "unchanged" }
    if (old && !current && c.updatedAt <= old.updatedAt) return { status: "stale" }
    return { status: "applied", deleted: true, updatedAt: bumped(c.updatedAt, old?.updatedAt), data: null }
  }
  if (c.kind === "brief") {
    const equal = old !== undefined && !old.deleted && same(old.data, c.data)
    if (equal && c.updatedAt <= old.updatedAt) return { status: "unchanged" }
    if (old && !current && c.updatedAt <= old.updatedAt) return { status: "stale" }
    return { status: "applied", deleted: false, updatedAt: equal ? c.updatedAt : bumped(c.updatedAt, old?.updatedAt), data: c.data }
  }

  const incoming = pieces(c.kind, c.data as Data, c.kind === "pr" ? c.updatedAt : undefined)
  if (!old || old.deleted) {
    const newest = Math.max(c.updatedAt, assemble(incoming).newest)
    if (old && !current && newest <= old.updatedAt) return { status: "stale" }
    if (old) for (const p of incoming.values()) if (p.time !== undefined) p.time = bumped(p.time, old.updatedAt)
    return { status: "applied", deleted: false, updatedAt: bumped(newest, old?.updatedAt), data: assemble(incoming).data }
  }

  const out = pieces(c.kind, old.data!)
  let changed = false
  let stale = false
  for (const [name, next] of incoming) {
    if (next.time === undefined) continue // this Mac knows nothing about the field
    const kept = out.get(name)!
    if (same(kept.value, next.value)) {
      if (kept.time !== undefined && next.time <= kept.time) continue
      kept.time = next.time
    } else if (current || kept.time === undefined || next.time > kept.time) {
      out.set(name, { value: next.value, time: bumped(next.time, kept.time) })
    } else {
      stale = true
      continue
    }
    changed = true
  }
  if (!changed) return { status: stale ? "stale" : "unchanged" }
  const merged = assemble(out)
  return { status: "applied", deleted: false, updatedAt: Math.max(old.updatedAt, merged.newest), data: merged.data }
}

/** Whether the store holds exactly what was sent, so its `seq` is a safe `base` for the next edit. */
export function holds(stored: Stored, c: Change): boolean {
  if (stored.deleted !== c.deleted) return false
  if (c.deleted) return true
  if (c.kind === "brief" || c.kind === "chatMessage") return same(stored.data, c.data)
  const theirs = pieces(c.kind, c.data as Data, c.updatedAt)
  return [...pieces(c.kind, stored.data!)].every(([name, p]) => same(p.value, theirs.get(name)!.value))
}
