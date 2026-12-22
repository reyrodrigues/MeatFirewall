import { useState } from "react"
import { Badge, Button, ErrorBanner } from "../components/index.ts"
import { OnboardingCard } from "./OnboardingCard.tsx"
import { useCodeHost } from "./useCodeHost.ts"
import { isWindows } from "../platform.ts"

function Command({ children }: { children: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(children)
      setCopied(true)
    } catch {
      // The command is on screen and can be selected.
      setCopied(false)
    }
  }
  return (
    <div className="mf-setup-command">
      <code>{children}</code>
      <Button size="sm" variant="ghost" aria-label={`Copy ${children}`} onClick={() => void copy()}>
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  )
}

/** Step 1: where the pull requests are. */
export function CodeHostStep({ onNext }: { onNext: () => void }) {
  const { state, login, error, checking, recheck } = useCodeHost()
  const connected = state === "connected"

  return (
    <OnboardingCard
      step={1}
      title="Connect GitHub or GitLab"
      description="Uses the sign-in already on this computer. Never asks for a token."
      footer={
        <>
          {!connected && (
            <Button variant="ghost" onClick={onNext}>
              Skip this step
            </Button>
          )}
          <span className="mf-onboarding-foot__spacer" />
          {connected ? (
            <Button variant="primary" onClick={onNext}>
              Continue
            </Button>
          ) : (
            <Button variant="primary" loading={checking || state === "checking"} onClick={() => void recheck()}>
              Check again
            </Button>
          )}
        </>
      }
    >
      <section className="mf-setup-host" aria-label="GitHub">
        <div className="mf-setup-host__head">
          <h2>GitHub</h2>
          <span role="status">
            {state === "checking" && <Badge>Checking…</Badge>}
            {connected && <Badge variant="green">Signed in as @{login}</Badge>}
            {state === "signed-out" && <Badge variant="amber">Signed out</Badge>}
            {state === "missing" && <Badge variant="amber">GitHub CLI not installed</Badge>}
          </span>
        </div>
        {error && <ErrorBanner title="Could not check GitHub" message={error.message} />}
        {state === "missing" && (
          <>
            <p>Run these in a terminal, one after the other:</p>
            <Command>{isWindows ? "winget install --id GitHub.cli" : "brew install gh"}</Command>
            <Command>gh auth login</Command>
          </>
        )}
        {state === "signed-out" && (
          <>
            <p>Run this in a terminal:</p>
            <Command>gh auth login</Command>
          </>
        )}
        {(state === "missing" || state === "signed-out") && <p>This page notices when you are done.</p>}
      </section>

      <p className="mf-setup-later">GitLab is not available yet.</p>
    </OnboardingCard>
  )
}
