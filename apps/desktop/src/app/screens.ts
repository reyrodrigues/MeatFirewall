/** Screens built in src/settings and src/onboarding, loaded when first shown. */
import { lazy } from "react"

export const SettingsScreen = lazy(() => import("./SettingsScreen.tsx"))
export const OnboardingScreen = lazy(() => import("./OnboardingScreen.tsx"))
