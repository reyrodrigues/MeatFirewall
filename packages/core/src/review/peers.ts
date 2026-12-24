// What colleagues said on earlier pull requests, so that a brief can say what they would likely say to this
// one. Only comments that fit the file's change are shown to the model. It names one by its number, and code
// fills in who wrote it and where, so nobody can be credited with something they have no comment for.
import { codeHostOf, markHiddenUnicode, type Brief, type PRRecord } from "@meatfirewall/shared"
import type { PeerComment, Store } from "../ports.ts"
import type { RawRemark } from "./reply.ts"

const MAX_SHOWN = 8
const MAX_SAID = 280

const STOP = new Set(
  "the and for that this with from not you are but can should would could have has was were will what when here there then than just also into your our its let const return import export function class def self true false null none undefined string number type new use using make does".split(
    " ",
  ),
)

/** Words and the parts of identifiers, as `retryCount` is also about "retry". */
export function wordsOf(text: string): Set<string> {
  const out = new Set<string>()
  for (const word of text.match(/[A-Za-z][A-Za-z0-9_]{2,60}/g) ?? [])
    for (const w of [word, ...word.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[ _]+/)]) {
      const low = w.toLowerCase()
      if (low.length > 2 && !STOP.has(low)) out.add(low)
    }
  return out
}

const extension = (path: string) => /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase()

/** The comments that fit this change best, best first. None when nothing fits. */
export function fitting(comments: PeerComment[], path: string, lines: string[], prAuthor: string | undefined): PeerComment[] {
  const theirs = comments.filter((c) => c.author.toLowerCase() !== prAuthor?.toLowerCase())
  const words = theirs.map((c) => wordsOf(`${c.body}\n${c.hunk.split("\n").slice(-4).join("\n")}`))
  // A word that is in most comments says little about any of them.
  const seenIn = new Map<string, number>()
  for (const set of words) for (const w of set) seenIn.set(w, (seenIn.get(w) ?? 0) + 1)
  const here = wordsOf(`${path}\n${lines.join("\n")}`)
  return theirs
    .map((comment, i) => {
      const shared = [...words[i]!].filter((w) => here.has(w))
      const samePath = comment.path === path
      const score = shared.reduce((n, w) => n + Math.log(1 + theirs.length / seenIn.get(w)!), 0) / Math.sqrt(words[i]!.size || 1)
      return {
        comment,
        fits: samePath || shared.length > 1,
        score: score + (samePath ? 2 : 0) + (extension(comment.path) === extension(path) ? 0.5 : 0),
      }
    })
    .filter((x) => x.fits)
    .sort((a, b) => b.score - a.score || b.comment.createdAt - a.comment.createdAt)
    .slice(0, MAX_SHOWN)
    .map((x) => x.comment)
}

export const peersFor = (store: Store, pr: PRRecord, path: string, lines: string[], prAuthor: string | undefined): PeerComment[] =>
  fitting(store.getPeerComments?.(pr.owner, pr.repo, codeHostOf(pr.url).host) ?? [], path, lines, prAuthor)

/** `rows` are placed by the caller, in the coordinates of the steps. */
export function remarksOf(
  raw: RawRemark[],
  peers: PeerComment[],
  place: (rows: [number, number][]) => [number, number][],
): Pick<Brief, "remarks"> {
  const used = new Set<number>()
  const remarks = raw.flatMap(({ from, text, rows }) => {
    const peer = peers[from - 1]
    if (!peer || used.has(from)) return []
    used.add(from)
    const said = markHiddenUnicode(peer.body).replace(/\s+/g, " ").trim()
    return [
      { author: peer.author, url: peer.url, said: said.length > MAX_SAID ? `${said.slice(0, MAX_SAID)}…` : said, text, rows: place(rows) },
    ]
  })
  return remarks.length ? { remarks } : {}
}
