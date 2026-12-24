import { useState } from "react"
import { Badge, Button, ErrorBanner } from "../components/index.ts"
import { OnboardingCard } from "./OnboardingCard.tsx"
import { useCodeHost, type CodeHostState } from "./useCodeHost.ts"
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

const HOSTS = {
  GitHub: { install: isWindows ? "winget install --id GitHub.cli" : "brew install gh", signIn: "gh auth login" },
  GitLab: { install: isWindows ? "winget install --id GLab.GLab" : "brew install glab", signIn: "glab auth login" },
}

function Host({ name, state, logins, open }: { name: keyof typeof HOSTS; state: CodeHostState; logins: string[]; open: boolean }) {
  const [asked, setAsked] = useState(false)
  const { install, signIn } = HOSTS[name]
  const missing = state === "missing"
  const todo = missing || state === "signed-out"
  return (
    <section className="mf-setup-host" aria-label={name}>
      <div className="mf-setup-host__head">
        <h2>{name}</h2>
        <span role="status">
          {state === "checking" && <Badge>Checking…</Badge>}
          {state === "connected" && <Badge variant="green">Signed in as {logins.join(" and ")}</Badge>}
          {state === "signed-out" && <Badge variant="amber">Signed out</Badge>}
          {missing && <Badge variant={open ? "amber" : undefined}>{name} CLI not installed</Badge>}
        </span>
        {todo && !open && !asked && (
          <Button size="sm" variant="ghost" onClick={() => setAsked(true)}>
            Set up {name}
          </Button>
        )}
      </div>
      {todo && (open || asked) && (
        <>
          <p>{missing ? "Run these in a terminal, one after the other:" : "Run this in a terminal:"}</p>
          {missing && <Command>{install}</Command>}
          <Command>{signIn}</Command>
          {name === "GitLab" && (
            <p>
              For your company's own GitLab, add <code>--hostname</code> and its address.
            </p>
          )}
          <p>This page notices when you are done.</p>
        </>
      )}
    </section>
  )
}

/** Step 1: where the pull requests are. */
export function CodeHostStep({ onNext }: { onNext: () => void }) {
  const { state, github, gitlab, error, checking, recheck } = useCodeHost(false, true)
  const connected = state === "connected"

  return (
    <OnboardingCard
      step={1}
      title="Connect GitHub or GitLab"
      description="One is enough. Uses the sign-in already on this computer, and never asks for a token."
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
      {error && <ErrorBanner title="Could not check the sign-in" message={error.message} />}
      {/* What is not needed any more, or probably not wanted, waits behind a button. */}
      <Host name="GitHub" {...github} open={!connected && !(gitlab.state === "signed-out" && github.state === "missing")} />
      <Host name="GitLab" {...gitlab} open={!connected && gitlab.state === "signed-out"} />
    </OnboardingCard>
  )
}
