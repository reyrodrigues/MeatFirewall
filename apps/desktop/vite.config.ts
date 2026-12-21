import react from "@vitejs/plugin-react"
import { defineConfig } from "vitest/config"

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: { port: Number(process.env.PORT ?? 5199), strictPort: true, host: "127.0.0.1" },
  build: { target: "safari17", outDir: "dist" },
  test: { environment: "jsdom", include: ["src/**/*.test.{ts,tsx}"] },
})
