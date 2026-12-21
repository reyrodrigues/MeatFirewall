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
          <span className="mf-onboarding-logo" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor">
              <path d="M12 2c1 4-1 5-3 7S5 13 5 16a7 7 0 0 0 14 0c0-3-2-5-4-7-1 1-2 1-2 1 1-2 1-5-1-8Z" />
            </svg>
          </span>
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
