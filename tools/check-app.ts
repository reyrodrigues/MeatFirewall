/**
 * Does a built app run on this Mac? Its core has to answer, on this Mac's own kind of processor.
 *
 *   bun tools/check-app.ts <MeatFirewall.app or .dmg> [--launch] [--notarized]
 *
 * --launch also opens the window and waits for its core. That reads this app's Keychain item, so it is
 * meant for GitHub's Macs. --notarized asks macOS whether it would let someone open a download.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const flags = process.argv.slice(2).filter((a) => a.startsWith("--"))
const target = resolve(process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "")
const work = mkdtempSync(join(tmpdir(), "mf-check-"))
const mount = join(work, "disk")
const sh = (...cmd: string[]) => {
  const { exitCode, stdout, stderr } = Bun.spawnSync(cmd)
  if (exitCode !== 0) throw new Error(`${cmd.slice(0, 2).join(" ")}: ${stderr.toString().trim() || stdout.toString().trim()}`)
  return stdout.toString().trim()
}

async function check() {
  let app = target
  if (target.endsWith(".dmg")) {
    if (flags.includes("--notarized")) sh("spctl", "--assess", "--type", "open", "--context", "context:primary-signature", target)
    sh("hdiutil", "attach", target, "-nobrowse", "-readonly", "-mountpoint", mount)
    app = join(mount, readdirSync(mount).find((f) => f.endsWith(".app"))!)
  }
  if (flags.includes("--notarized")) {
    sh("codesign", "--verify", "--deep", "--strict", app)
    sh("spctl", "--assess", "--type", "execute", app)
    sh("xcrun", "stapler", "validate", app)
  }
  const programs = join(app, "Contents/MacOS")
  const here = process.arch === "arm64" ? "arm64" : "x86_64"
  for (const name of readdirSync(programs)) {
    const archs = sh("lipo", "-archs", join(programs, name))
    if (archs !== here) throw new Error(`${name} is for ${archs}, this Mac is ${here}`)
  }

  const home = join(work, "core")
  const core = Bun.spawn([join(programs, "meatfirewall-core")], { env: { ...process.env, MEATFIREWALL_HOME: home }, stdin: "pipe", stdout: "pipe", stderr: "ignore" })
  core.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "prs.list", params: {} })}\n`)
  core.stdin.flush()
  const timer = setTimeout(() => core.kill(), 30_000)
  let text = ""
  for await (const chunk of core.stdout) {
    text += new TextDecoder().decode(chunk)
    if (text.includes('"id":1') && text.includes("\n")) break
  }
  core.stdin.end()
  await core.exited
  clearTimeout(timer)
  if (!/"result":\{"prs":\[/.test(text)) throw new Error(`the core did not list its pull requests: ${text.slice(0, 300) || "no answer"}`)
  console.log("check-app: the core answers")

  if (!flags.includes("--launch")) return
  const own = join(work, "window")
  const window = Bun.spawn([join(programs, "meatfirewall")], { env: { ...process.env, MEATFIREWALL_HOME: own }, stdout: "ignore", stderr: "pipe" })
  for (let i = 0; i < 60 && window.exitCode === null && !existsSync(join(own, "app.db")); i++) await Bun.sleep(500)
  await Bun.sleep(3000)
  const running = window.exitCode === null
  window.kill()
  await window.exited
  const log = join(own, "logs/core.log")
  if (!running || !existsSync(join(own, "app.db"))) throw new Error(`the app did not start: ${await new Response(window.stderr).text()}\n${existsSync(log) ? readFileSync(log, "utf8") : ""}`)
  console.log("check-app: the window opens and starts its core")
}

let failure: unknown
try {
  await check()
} catch (err) {
  failure = err
}
if (existsSync(mount)) Bun.spawnSync(["hdiutil", "detach", mount, "-force"])
rmSync(work, { recursive: true, force: true })
if (failure) {
  console.error(`check-app: ${failure instanceof Error ? failure.message : failure}`)
  process.exit(1)
}
