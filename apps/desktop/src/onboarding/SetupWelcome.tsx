import type { ReactNode } from "react"
import type { ModelRef } from "@meatfirewall/shared"
import { Button } from "../components/index.ts"
import type { OnboardingStep } from "./OnboardingFlow.tsx"
import { useCodeHost, type CodeHostState } from "./useCodeHost.ts"
import "./onboarding.css"

const HOST_TEXT: Record<Exclude<CodeHostState, "connected">, string> = {
  checking: "Checking for a sign-in on this computer…",
  "signed-out": "The GitHub CLI is installed, but signed out.",
  missing: "So that pull requests can be read and reviews sent.",
  unknown: "The sign-in could not be checked.",
}

function Step({ n, done, title, text, action }: { n: number; done: boolean; title: string; text: ReactNode; action: ReactNode }) {
  return (
    <li className="mf-setup-step" data-done={done || undefined}>
      <span className="mf-setup-step__mark" aria-hidden="true">{done ? "✓" : n}</span>
      <div className="mf-setup-step__text">
        <h2>{title}{done && <span className="mfc-sr">, done</span>}</h2>
        <p>{text}</p>
      </div>
      {action}
    </li>
  )
}

export interface SetupWelcomeProps {
  /** Undefined while the settings load. */
  model: ModelRef | null | undefined
  covered: boolean
  onSetup: (step: OnboardingStep) => void
  onAddPr: () => void
  onOpenAgents: () => void
}

/** The window while there are no pull requests: what is left to set up, then the first review. */
export function SetupWelcome({ model, covered, onSetup, onAddPr, onOpenAgents }: SetupWelcomeProps) {
  const { state, login } = useCodeHost(covered)
  const connected = state === "connected"
  const ready = connected && Boolean(model)
  // One thing to do next, and only that one is the filled button.
  const next = state === "checking" || model === undefined ? null : !connected ? 1 : !model ? 2 : 3

  return (
    <div className="mf-setup">
      <h1>{ready ? "Ready for your first pull request" : "Two steps to your first review"}</h1>
      <ol className="mf-setup-steps">
        <Step
          n={1}
          done={connected}
          title="Connect GitHub or GitLab"
          text={connected ? `Signed in to GitHub as @${login}` : HOST_TEXT[state]}
          action={
            <Button variant={next === 1 ? "primary" : connected ? "ghost" : "outline"} aria-label={connected ? "Change the GitHub or GitLab connection" : "Connect GitHub or GitLab"} onClick={() => onSetup(1)}>
              {connected ? "Change" : "Connect"}
            </Button>
          }
        />
        <Step
          n={2}
          done={Boolean(model)}
          title="Choose the reviewer model"
          text={model ? model.modelId : "It writes a brief of every file and answers your questions."}
          action={
            <Button variant={next === 2 ? "primary" : model ? "ghost" : "outline"} aria-label={model ? "Change the reviewer model" : "Choose the reviewer model"} onClick={() => onSetup(2)}>
              {model ? "Change" : "Choose"}
            </Button>
          }
        />
      </ol>
      {connected && (
        <div className="mf-setup-first">
          <Button variant={ready ? "primary" : "outline"} onClick={onAddPr}>
            Add a pull request
          </Button>
          <p>
            Or let them arrive by themselves when an agent opens one.{" "}
            <button type="button" className="mf-setup-link" onClick={onOpenAgents}>Set up agents</button>
          </p>
        </div>
      )}
    </div>
  )
}
