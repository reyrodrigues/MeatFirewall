import { expect, test } from "bun:test"
import { AppError } from "@meatfirewall/shared"
import { exec } from "../../src/tools/exec.ts"
import { createToolRunner, windowsDirs, withoutPath } from "../../src/tools/runner.ts"

test("looks where Windows installers put programs, and only in folders that are set", () => {
  const dirs = windowsDirs("C:\\Users\\jane", { ProgramFiles: "C:\\Program Files", LOCALAPPDATA: "C:\\Users\\jane\\AppData\\Local" })
  expect(dirs).toContain("C:\\Program Files\\GitHub CLI")
  expect(dirs).toContain("C:\\Program Files\\Git\\cmd")
  expect(dirs).toContain("C:\\Users\\jane\\AppData\\Local\\Microsoft\\WinGet\\Links")
  expect(dirs).toContain("C:\\Users\\jane\\scoop\\shims")
  expect(dirs.some((d) => d.includes("chocolatey"))).toBe(false)
})

test("a child gets one PATH, however Windows spells it", () => {
  expect(withoutPath({ Path: "a", PATH: "b", HOME: "c" })).toEqual({ HOME: "c" })
})

// These run on every system; the Windows job in build.yml is where they matter most.
test("finds the real git and runs it", async () => {
  const runner = createToolRunner()
  expect((await runner.run("git", ["--version"])).stdout).toStartWith("git version")
})

test("a timeout ends what the program started as well", async () => {
  // The child prints the number of a grandchild, which would otherwise outlive it.
  const script = `const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" }); console.log(c.pid); setTimeout(() => {}, 60000)`
  const failure = await exec(process.execPath, ["-e", script], { env: process.env, timeoutMs: 3000 }).catch((e) => e)
  expect(failure).toBeInstanceOf(AppError)
  expect(failure.code).toBe("timeout")
  const pid = Number(String(failure.details.stdout).trim())
  expect(pid).toBeGreaterThan(0)
  let gone = false
  for (let i = 0; i < 40 && !gone; i++) {
    try {
      process.kill(pid, 0)
      await Bun.sleep(50)
    } catch {
      gone = true
    }
  }
  expect(gone).toBe(true)
}, 15_000)
