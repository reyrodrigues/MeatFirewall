/** Careful file writes for configs that belong to someone else. */
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { AppError } from "@meatfirewall/shared"

const missing = (err: unknown) => ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")

export function readIfPresent(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8")
  } catch (err) {
    if (missing(err)) return undefined
    throw new AppError("internal", `Could not read ${file}: ${(err as Error).message}`)
  }
}

/** Follows symlinks by hand, so a link to a file that does not exist yet still resolves. */
export function linkTarget(file: string): string {
  let current = file
  for (let hop = 0; hop < 16; hop++) {
    try {
      if (!lstatSync(current).isSymbolicLink()) return current
      current = path.resolve(path.dirname(current), readlinkSync(current))
    } catch (err) {
      if (missing(err)) return current
      throw err
    }
  }
  throw new AppError("invalid_input", `${file} is a symbolic link loop`)
}

export function writeAtomic(file: string, content: string, mode: number): void {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.mf-tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  try {
    const fd = openSync(tmp, "wx", mode)
    try {
      writeFileSync(fd, content)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    chmodSync(tmp, mode)
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
}

const KEPT_BACKUPS = 10

function backup(dir: string, label: string, content: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  writeFileSync(path.join(dir, `${label}.${stamp}.${Math.random().toString(36).slice(2, 6)}`), content, { mode: 0o600, flag: "wx" })
  const same = readdirSync(dir)
    .filter((n) => n.startsWith(`${label}.`))
    .sort()
  for (const old of same.slice(0, -KEPT_BACKUPS)) rmSync(path.join(dir, old), { force: true })
}

/**
 * Replaces a config's content: keeps its mode and any symlink, backs the old content up,
 * and gives up if the file changed since it was read. Writing the same content is a no-op.
 */
export function replaceConfig(file: string, before: string | undefined, after: string, backupDir: string): boolean {
  if (before === after) return false
  const target = linkTarget(file)
  if (readIfPresent(target) !== before)
    throw new AppError("conflict", `${file} changed while it was being edited. Nothing was written; try again.`)
  const mode = before === undefined ? 0o600 : statSync(target).mode & 0o7777
  if (before !== undefined) backup(backupDir, path.basename(file), before)
  writeAtomic(target, after, mode)
  return true
}
