import { useEffect, useRef } from "react"
import { Button } from "../components/index.ts"
import type { SettingsScreenProps } from "./screenProps.ts"

export default function SettingsPlaceholder({ section, model, onClose }: SettingsScreenProps) {
  const card = useRef<HTMLDivElement>(null)
  useEffect(() => card.current?.querySelector("button")?.focus(), [])
  return (
    <div className="app-screen__card" ref={card}>
      <h1>Settings · {section}</h1>
      <p>This screen is not built yet.</p>
      <p>Current reviewer model: <code>{model ? [model.modelId, model.effort].filter(Boolean).join(" · ") : "none chosen"}</code></p>
      <Button variant="primary" onClick={onClose}>Back to review</Button>
    </div>
  )
}
