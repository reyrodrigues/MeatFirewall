/**
 * The assembled window on the real core, in WebKit. Reads one public PR and writes nothing to GitHub.
 * Needs the network and a signed-in gh, so it is not part of the default run:
 *   bunx playwright test -c e2e/real/playwright.config.ts
 */
import { defineConfig } from "@playwright/test"
import base from "../../playwright.config.ts"

export default defineConfig(base, { testDir: ".", testMatch: "**/*.real.ts", outputDir: "./.results", timeout: 90_000, workers: 1 })
