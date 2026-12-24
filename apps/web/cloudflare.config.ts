import { bindings, defineConfig } from "cf/config"
import * as entrypoint from "./src/worker/index.ts" with { type: "cf-worker" }

export default defineConfig({
  worker: {
    name: "meatfirewall-web",
    compatibilityDate: "2026-12-22",
    entrypoint,
    env: {
      DOWNLOADS: bindings.analyticsEngineDataset({ name: "meatfirewall_downloads" }),
    },
    // Off on purpose: logs and traces would keep each visitor's browser and location.
    observability: {
      enabled: false,
      traces: {
        enabled: false,
      },
    },
    assets: {
      notFoundHandling: "404-page",
      runWorkerFirst: ["/get/*"],
    },
    domains: ["www.meatfirewall.com", "meatfirewall.com"],
  },
})
