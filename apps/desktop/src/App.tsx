import { lazy, Suspense } from "react"
import { AppShell } from "./app/AppShell.tsx"

const ComponentShowcase = lazy(() =>
  import("./components/ComponentShowcase.tsx").then((m) => ({ default: m.ComponentShowcase })),
)

export function App() {
  if (import.meta.env.DEV && new URLSearchParams(location.search).has("showcase")) {
    return (
      <Suspense fallback={null}>
        <ComponentShowcase />
      </Suspense>
    )
  }
  return <AppShell />
}
