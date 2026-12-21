import { fileURLToPath } from "node:url"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url))

export default defineConfig({
  root: here("./harness"),
  plugins: [react()],
  cacheDir: here("./.vite"),
  clearScreen: false,
  server: { port: Number(process.env.PORT ?? 5231), strictPort: true, host: "127.0.0.1", fs: { allow: [here("../../../..")] } },
})
