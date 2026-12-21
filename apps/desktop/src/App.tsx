import { AppShell } from "./app/AppShell.tsx"
import { ComponentShowcase } from "./components/index.ts"

export function App() {
  if (import.meta.env.DEV && new URLSearchParams(location.search).has("showcase")) return <ComponentShowcase />
  return <AppShell />
}
