import { useEffect, useRef } from "react"
import { Button } from "../components/index.ts"
import type { OnboardingScreenProps } from "./screenProps.ts"

export default function OnboardingPlaceholder({ onOpenModels, onSkip }: OnboardingScreenProps) {
  const card = useRef<HTMLDivElement>(null)
  useEffect(() => card.current?.querySelector("button")?.focus(), [])
  return (
    <div className="app-screen__card" ref={card}>
      <h1>Choose the reviewer model</h1>
      <p>MeatFirewall uses it to brief each file and answer your questions. Nothing is sent to a model before you choose one.</p>
      <div className="app-screen__actions">
        <Button variant="primary" onClick={onOpenModels}>Set up a model</Button>
        <Button variant="ghost" onClick={onSkip}>Continue without briefs</Button>
      </div>
    </div>
  )
}
