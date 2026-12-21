/**
 * Lazy import points for screens built elsewhere. Point these at src/settings (3A, 3B) and
 * src/onboarding when they exist; keep the props in screenProps.ts or adapt them here.
 */
import { lazy } from "react"

export const SettingsScreen = lazy(() => import("./SettingsPlaceholder.tsx"))
export const OnboardingScreen = lazy(() => import("./OnboardingPlaceholder.tsx"))
