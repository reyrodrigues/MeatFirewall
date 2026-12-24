/**
 * UI tests in WebKit, the engine the macOS app uses, against vite and the mock core.
 * Each run takes its own port so several worktrees can test at once; set PORT to choose one.
 */
import { execFileSync } from "node:child_process"
import { defineConfig, devices } from "@playwright/test"

function freePort(): string {
  const script =
    'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{process.stdout.write(String(s.address().port));s.close()})'
  return execFileSync(process.execPath, ["-e", script], { encoding: "utf8" })
}

// Workers load this file again; they inherit the variable and so agree on the port.
process.env.PORT ||= freePort()
const baseURL = `http://127.0.0.1:${process.env.PORT}`

// The app may be running from this folder too: Vite refuses a second server unless told otherwise.
export default defineConfig({
  testDir: "./e2e",
  outputDir: "./e2e/.results",
  forbidOnly: Boolean(process.env.CI),
  reporter: "list",
  use: { baseURL, trace: "retain-on-failure" },
  projects: [{ name: "webkit", use: { ...devices["Desktop Safari"], viewport: { width: 1440, height: 900 } } }],
  webServer: { command: "bun run dev --bypass-lock", url: baseURL, env: { PORT: process.env.PORT }, reuseExistingServer: false },
})
