import { ComponentShowcase } from "./components/index.ts"

/** Placeholder shell. The integrator assembles the review, settings and onboarding screens here. */
export function App() {
  if (import.meta.env.DEV && new URLSearchParams(location.search).has("showcase")) return <ComponentShowcase />
  return <main>MeatFirewall</main>
}
