import type { ReactNode } from "react"
import { Brick } from "../components/index.ts"
import "./onboarding.css"

export interface OnboardingCardProps {
  step: 1 | 2
  title: string
  description: string
  children: ReactNode
  footer?: ReactNode
}

export function OnboardingCard({ step, title, description, children, footer }: OnboardingCardProps) {
  return (
    <div className="mf-onboarding-card">
      <div className="mf-onboarding-head">
        <div className="mf-onboarding-title">
          <h1>{title}</h1>
          <span className="mf-onboarding-step">
            <Brick state={step === 2 ? "approved" : "open"} fresh={step === 2} />
            <Brick state="open" />
            Step {step} of 2
          </span>
        </div>
        <p>{description}</p>
      </div>

      <div className="mf-onboarding-body">{children}</div>

      {footer && <div className="mf-onboarding-foot">{footer}</div>}
    </div>
  )
}
