/** The chat package's own WebKit run: PORT=5231 playwright test -c e2e/chat/playwright.config.ts */
import { fileURLToPath } from "node:url"
import { defineConfig, devices } from "@playwright/test"

const port = Number(process.env.PORT ?? 5231)
const vite = fileURLToPath(new URL("../../../../node_modules/.bin/vite", import.meta.url))

export default defineConfig({
  testDir: ".",
  testMatch: "**/*.chat.ts",
  outputDir: "./.results",
  reporter: "line",
  fullyParallel: true,
  workers: 2,
  use: { ...devices["Desktop Safari"], viewport: { width: 372, height: 640 }, baseURL: `http://127.0.0.1:${port}` },
  projects: [{ name: "webkit" }],
  webServer: {
    command: `"${vite}" --config vite.config.ts`,
    url: `http://127.0.0.1:${port}`,
    env: { PORT: String(port) },
    reuseExistingServer: false,
  },
})
