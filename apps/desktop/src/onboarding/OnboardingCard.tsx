import type { ReactNode } from "react"
import "./onboarding.css"

export interface OnboardingCardProps {
  stepLabel: string
  title: string
  description: string
  children: ReactNode
  footer?: ReactNode
}

export function OnboardingCard({ stepLabel, title, description, children, footer }: OnboardingCardProps) {
  return (
    <div className="mf-onboarding-card">
      <div className="mf-onboarding-head">
        <div className="mf-onboarding-brand">
          <span>{stepLabel}</span>
        </div>
        <h1>{title}</h1>
        <p>{description}</p>
      </div>

      <div className="mf-onboarding-body">{children}</div>

      {footer && <div className="mf-onboarding-foot">{footer}</div>}
    </div>
  )
}
