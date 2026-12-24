/**
 * Does a built app run on this computer? Its core has to answer, and its speech helper has to start.
 * On a Mac it must also be for this Mac's own kind of processor.
 *
 *   bun tools/check-app.ts <MeatFirewall.app, .dmg or Windows setup.exe> [--launch] [--notarized]
 *
 * --launch also opens the window and waits for its core. That reads this app's saved keys, and a setup.exe
 * is really installed (then removed), so both are meant for GitHub's computers. --notarized asks macOS whether it would let someone open a download.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const flags = process.argv.slice(2).filter((a) => a.startsWith("--"))
const target = resolve(process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "")
const work = mkdtempSync(join(tmpdir(), "mf-check-"))
const mount = join(work, "disk")
const installed = join(work, "installed")
const windows = process.platform === "win32"
const exe = windows ? ".exe" : ""
const sh = (...cmd: string[]) => {
  const { exitCode, stdout, stderr } = Bun.spawnSync(cmd)
  if (exitCode !== 0) throw new Error(`${cmd.slice(0, 2).join(" ")}: ${stderr.toString().trim() || stdout.toString().trim()}`)
  return stdout.toString().trim()
}

/** The folder with the programs, once this Mac agrees to run them. */
function onMac(): string {
  let app = target
  if (target.endsWith(".dmg")) {
    if (flags.includes("--notarized")) sh("spctl", "--assess", "--type", "open", "--context", "context:primary-signature", target)
    sh("hdiutil", "attach", target, "-nobrowse", "-readonly", "-mountpoint", mount)
    app = join(
      mount,
      readdirSync(mount).find((f) => f.endsWith(".app"))!,
    )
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
  return programs
}

function onWindows(): string {
  // /D must come last and takes no quotes.
  sh(target, "/S", `/D=${installed}`)
  return installed
}

async function check() {
  const programs = windows ? onWindows() : onMac()
  const home = join(work, "core")
  const core = Bun.spawn([join(programs, `meatfirewall-core${exe}`)], {
    env: { ...process.env, MEATFIREWALL_HOME: home },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  })
  void core.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "prs.list", params: {} })}\n`)
  void core.stdin.flush()
  const timer = setTimeout(() => core.kill(), 30_000)
  let text = ""
  for await (const chunk of core.stdout) {
    text += new TextDecoder().decode(chunk)
    if (text.includes('"id":1') && text.includes("\n")) break
  }
  void core.stdin.end()
  await core.exited
  clearTimeout(timer)
  if (!/"result":\{"prs":\[/.test(text)) throw new Error(`the core did not list its pull requests: ${text.slice(0, 300) || "no answer"}`)
  console.log("check-app: the core answers")
  const microphones = JSON.parse(sh(join(programs, `meatfirewall-listen${exe}`), "--list")) as { devices?: unknown }
  if (!Array.isArray(microphones.devices)) throw new Error("the speech helper did not list the microphones")
  console.log("check-app: the speech helper starts")

  if (!flags.includes("--launch")) return
  const own = join(work, "window")
  const window = Bun.spawn([join(programs, `meatfirewall${exe}`)], {
    env: { ...process.env, MEATFIREWALL_HOME: own },
    stdout: "ignore",
    stderr: "pipe",
  })
  // The core starts after the window, and the first window on a fresh Windows computer has taken over 20 seconds.
  const began = Date.now()
  while (Date.now() - began < 90_000 && window.exitCode === null && !existsSync(join(own, "app.db"))) await Bun.sleep(500)
  const took = `${Math.round((Date.now() - began) / 1000)} s`
  await Bun.sleep(3000)
  const exitCode = window.exitCode
  const running = exitCode === null
  window.kill()
  await window.exited
  const log = join(own, "logs/core.log")
  if (!running || !existsSync(join(own, "app.db")))
    throw new Error(
      `the app did not start (${running ? "still running" : `exit code ${exitCode}`} after ${took}): ${await new Response(window.stderr).text()}\n${existsSync(log) ? readFileSync(log, "utf8") : ""}`,
    )
  console.log(`check-app: the window opens and starts its core (${took})`)
}

let failure: unknown
try {
  await check()
} catch (err) {
  failure = err
}
if (existsSync(mount)) Bun.spawnSync(["hdiutil", "detach", mount, "-force"])
if (existsSync(join(installed, "uninstall.exe"))) {
  // The uninstaller copies itself elsewhere and returns at once, unless told where it is.
  Bun.spawnSync([join(installed, "uninstall.exe"), "/S", `_?=${installed}`])
}
try {
  rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
} catch (err) {
  // Windows keeps the files of a program that is still closing. What was checked still holds.
  console.warn(`check-app: ${work} is left over (${(err as Error).message})`)
}
if (failure) {
  console.error(`check-app: ${failure instanceof Error ? failure.message : String(failure)}`)
  process.exit(1)
}
