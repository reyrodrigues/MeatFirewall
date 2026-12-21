import react from "@vitejs/plugin-react"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

const noMock = fileURLToPath(new URL("./src/app/noMock.ts", import.meta.url))

export default defineConfig({
  plugins: [
    react(),
    // src/bridge imports the mock core statically; a production build gets a stub instead.
    {
      name: "no-mock-in-production",
      apply: "build",
      enforce: "pre",
      resolveId: (source, importer) =>
        (source === "./mock/index.ts" || source === "./mockSupervisor.ts") && importer?.includes("/src/bridge/") ? noMock : null,
    },
  ],
  clearScreen: false,
  server: { port: Number(process.env.PORT ?? 5199), strictPort: true, host: "127.0.0.1" },
  build: { target: "safari17", outDir: "dist" },
  test: { environment: "jsdom", include: ["src/**/*.test.{ts,tsx}"], setupFiles: ["src/testSetup.ts"], testTimeout: 20_000 },
})
