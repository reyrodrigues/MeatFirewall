import { execFileSync } from "node:child_process"
import { realpathSync } from "node:fs"
import { userInfo } from "node:os"
import path from "node:path"
import { AppError } from "@meatfirewall/shared"

/** Resolves links in the longest part of the path that exists. */
function real(p: string): string {
  const full = path.resolve(p)
  try {
    return realpathSync(full)
  } catch {
    const parent = path.dirname(full)
    return parent === full ? full : path.join(real(parent), path.basename(full))
  }
}

let account: string | undefined
/**
 * The home folder in the account database. Bun's `os.userInfo()` follows $HOME, which
 * tests override, so ask the shell to expand `~name` with an empty environment instead.
 */
export function accountHome(): string {
  if (process.platform === "win32") return userInfo().homedir
  account ??= execFileSync("/bin/sh", ["-c", 'eval "echo ~$(/usr/bin/id -un)"'], { env: {}, encoding: "utf8" }).trim()
  if (!path.isAbsolute(account)) throw new AppError("internal", "Cannot tell where the real home folder is")
  return account
}

/** Tests add temp folders here to prove the refusal without ever naming a real one to an installer. */
export const alsoProtected = new Set<string>()

/**
 * Every capture function takes its folders from the caller. Under `bun test`, refuse the
 * account's real home, data folder and agent config folders, so a forgotten temp folder
 * fails instead of rewriting live hooks.
 */
export function assertSafeHome(...folders: string[]): void {
  for (const folder of folders) {
    if (!path.isAbsolute(folder)) throw new AppError("invalid_input", `Capture needs an absolute folder, got "${folder}"`)
  }
  if (process.env.NODE_ENV !== "test") return
  const own = accountHome()
  const trees = [".local/share/meatfirewall", ".claude", ".gemini", ".config/opencode"].map((p) => real(path.join(own, p)))
  trees.push(...[...alsoProtected].map(real))
  for (const folder of folders) {
    const target = real(folder)
    if (target === real(own) || trees.some((t) => target === t || target.startsWith(t + path.sep))) {
      throw new AppError("internal", `Test tried to use a real folder: ${folder}`)
    }
  }
}
