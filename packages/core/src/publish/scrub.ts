/** Removes what identifies the author's machine: local paths and the account name. */
import os from "node:os"

export interface Machine {
  home: string
  user: string
}

export const thisMachine = (): Machine => {
  let user = ""
  try {
    user = os.userInfo().username
  } catch {
    /* no passwd entry */
  }
  return { home: os.homedir(), user }
}

const GENERIC_USERS = new Set([
  "root",
  "user",
  "users",
  "admin",
  "runner",
  "node",
  "app",
  "dev",
  "test",
  "build",
  "ubuntu",
  "git",
  "agent",
  "code",
])

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/**
 * `roots` are checkout folders: paths under them become repo-relative.
 * `publicNames` are GitHub names that appear in the PR anyway, so they are not hidden.
 */
export function scrubber(machine: Machine, roots: string[], publicNames: string[]): (text: string) => string {
  const rootRes = [...new Set(roots.map((r) => r.replace(/[\/\\]+$/, "")).filter((r) => r.length > 1))]
    .sort((a, b) => b.length - a.length)
    .map((root) => new RegExp(`${escapeRe(root)}(?:[\\/\\\\]|(?![\\w.-]))`, "g"))
  const homeRe = machine.home.length > 1 ? new RegExp(`${escapeRe(machine.home)}(?![\\w-])`, "g") : undefined
  const hideUser =
    machine.user.length >= 3 &&
    !GENERIC_USERS.has(machine.user.toLowerCase()) &&
    !publicNames.some((n) => n.toLowerCase() === machine.user.toLowerCase())
  const userRe = hideUser ? new RegExp(`(?<![A-Za-z0-9])${escapeRe(machine.user)}(?![A-Za-z0-9])`, "gi") : undefined
  return (text) => {
    let t = text
    for (const re of rootRes) t = t.replace(re, (m) => (/[\/\\]$/.test(m) ? "" : "."))
    if (homeRe) t = t.replace(homeRe, "~")
    t = t
      .replace(/(?:\/private)?\/var\/folders\/[^\s"'`)]+/g, "<tmp>")
      .replace(/(?:\/private)?\/tmp\/claude-[^\s"'`)]+/g, "<tmp>")
      .replace(/\b[A-Za-z]:\\+Users\\+[^\\\s"'`]+/g, "~")
      .replace(/(?<![\w.])\/(?:Users|home)\/[^\/\s"'`)\]:,]+/g, "~")
      // Claude Code names project folders after the absolute path: -Users-jane-work-repo
      .replace(/-(?:Users|home)-[A-Za-z0-9._]+(?:-[A-Za-z0-9._]+)*/g, "<project>")
    return userRe ? t.replace(userRe, "[user]") : t
  }
}
