/** Splits a unified git diff into one text per file, keyed by the new path. */
import type { PRFile } from "@meatfirewall/shared"

const SIMPLE_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 }

/** Reads git's C-style quoted string starting at `s[0] === '"'`. Octal escapes are UTF-8 bytes. */
function unquote(s: string): { value: string; end: number } | undefined {
  const bytes: number[] = []
  const encoder = new TextEncoder()
  for (let i = 1; i < s.length; i++) {
    const ch = s[i]!
    if (ch === '"') return { value: new TextDecoder().decode(new Uint8Array(bytes)), end: i + 1 }
    if (ch !== "\\") {
      const point = String.fromCodePoint(s.codePointAt(i)!)
      bytes.push(...encoder.encode(point))
      i += point.length - 1
      continue
    }
    const octal = s.slice(i + 1, i + 4)
    if (/^[0-7]{3}$/.test(octal)) {
      bytes.push(parseInt(octal, 8))
      i += 3
    } else {
      const byte = SIMPLE_ESCAPES[s[i + 1] ?? ""]
      if (byte === undefined) return undefined
      bytes.push(byte)
      i += 1
    }
  }
  return undefined
}

/** A path as written after "rename to " or "+++ ", quoted or not. */
function readPath(text: string): string | undefined {
  if (text.startsWith('"')) return unquote(text)?.value
  // git ends ---/+++ paths that contain spaces with a tab.
  return text.replace(/\t$/, "")
}

/** New path from "diff --git a/X b/Y". Only needed when no other header names it. */
function pathFromGitLine(line: string): string | undefined {
  const rest = line.slice("diff --git ".length)
  if (rest.startsWith('"')) {
    const first = unquote(rest)
    if (!first) return undefined
    const second = readPath(rest.slice(first.end + 1))
    return second?.startsWith("b/") ? second.slice(2) : undefined
  }
  if (rest.endsWith('"')) {
    const at = rest.indexOf(' "b/')
    return at < 0 ? undefined : readPath(rest.slice(at + 1))?.slice(2)
  }
  // Both sides name the same file here (renames carry "rename to"), so split in the middle.
  const length = (rest.length - 5) / 2
  if (Number.isInteger(length) && length > 0) {
    const path = rest.slice(2, 2 + length)
    if (rest === `a/${path} b/${path}`) return path
  }
  const at = rest.lastIndexOf(" b/")
  return at < 0 ? undefined : rest.slice(at + 3)
}

/** Looks only at the headers: hunk lines can look exactly like them. */
function pathOf(lines: string[]): string | undefined {
  let renamed: string | undefined
  let oldPath: string | undefined
  let newPath: string | undefined
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!
    if (line.startsWith("@@") || line === "GIT binary patch") break
    if (line.startsWith("rename to ")) renamed = readPath(line.slice("rename to ".length))
    else if (line.startsWith("copy to ")) renamed = readPath(line.slice("copy to ".length))
    else if (line.startsWith("+++ ")) newPath = readPath(line.slice(4))
    else if (line.startsWith("--- ")) oldPath = readPath(line.slice(4))
  }
  if (renamed !== undefined) return renamed
  if (newPath?.startsWith("b/")) return newPath.slice(2)
  if (newPath === "/dev/null" && oldPath?.startsWith("a/")) return oldPath.slice(2)
  return pathFromGitLine(lines[0]!)
}

/**
 * Each value is byte-for-byte what the plugin's splitDiff produced, which diff hashes
 * depend on. A file that appears twice (a type change) keeps both parts.
 */
export function splitDiff(full: string): Record<string, string> {
  const files = new Map<string, string>()
  let current: string[] = []
  const flush = () => {
    const path = current.length ? pathOf(current) : undefined
    if (path) {
      const before = files.get(path)
      files.set(path, before === undefined ? current.join("\n") : `${before}\n${current.join("\n")}`)
    }
    current = []
  }
  for (const line of full.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush()
      current.push(line)
    } else if (current.length) current.push(line)
  }
  flush()
  // fromEntries defines own properties, so a file called "__proto__" stays a file.
  return Object.fromEntries(files)
}

/** The same text the plugin's fileDiff builds from an API patch, so diff hashes agree. */
export function diffFromPatch(file: PRFile): string | undefined {
  if (!file.patch) return undefined
  const oldPath = file.status === "added" ? "/dev/null" : `a/${file.previousPath ?? file.path}`
  const newPath = file.status === "removed" ? "/dev/null" : `b/${file.path}`
  return [`diff --git a/${file.previousPath ?? file.path} b/${file.path}`, `--- ${oldPath}`, `+++ ${newPath}`, file.patch].join("\n")
}
