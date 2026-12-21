import type { Connection, ErrorCode } from "@meatfirewall/shared"
import {
  baseUrlFields,
  checkBaseUrl,
  resolveBaseUrl,
  visiblePresets,
  type ProviderGroup,
  type ProviderPreset,
} from "@meatfirewall/shared/catalogue"

export const PROVIDER_GROUP_ORDER: readonly ProviderGroup[] = [
  "frontier",
  "zdr",
  "europe",
  "china",
  "plan",
  "own",
]

export const PROVIDER_GROUP_LABELS: Record<ProviderGroup, string> = {
  frontier: "Frontier",
  zdr: "Zero data retention",
  europe: "Europe",
  china: "Chinese model makers",
  plan: "Subscription plans",
  own: "Your own",
}

export interface PresetGroup {
  group: ProviderGroup
  label: string
  presets: ProviderPreset[]
}

/** Returns visible (non-hidden) provider presets grouped in canonical §4.5 order. */
export function groupedVisiblePresets(): PresetGroup[] {
  const presets = visiblePresets()
  const groups: PresetGroup[] = []
  for (const group of PROVIDER_GROUP_ORDER) {
    const matching = presets.filter((p) => p.group === group)
    if (matching.length > 0) {
      groups.push({ group, label: PROVIDER_GROUP_LABELS[group], presets: matching })
    }
  }
  return groups
}

/** Parses newline- or comma-separated manual model IDs into a deduplicated list. */
export function parseManualModels(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[\n,]+/)) {
    const trimmed = part.trim()
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  return out
}

export interface ConnectionFormValues {
  name: string
  baseUrl: string
  placeholderValues: Record<string, string>
  apiKey: string
  termsAccepted: boolean
}

export interface ConnectionValidationResult {
  valid: boolean
  normalizedUrl?: string
  baseUrlChanged: boolean
  errors: {
    name?: string
    baseUrl?: string
    apiKey?: string
    terms?: string
  }
}

/**
 * Validates connection form inputs against §4.5 rules:
 * - Plain http allowed only for private/localhost addresses (via checkBaseUrl)
 * - Changing the address on an existing connection requires re-entering the key
 * - Hosts with a termsWarning (e.g. Qwen Token Plan) require explicit confirmation
 */
export function validateConnectionForm(
  preset: ProviderPreset,
  values: ConnectionFormValues,
  existing?: Connection,
): ConnectionValidationResult {
  const errors: ConnectionValidationResult["errors"] = {}

  if (!values.name.trim()) {
    errors.name = "Enter a name for this connection."
  }

  let candidateUrl = values.baseUrl.trim()
  if (baseUrlFields(candidateUrl).length > 0) {
    const resolved = resolveBaseUrl(candidateUrl, values.placeholderValues)
    if (resolved) candidateUrl = resolved
  }

  const urlCheck = checkBaseUrl(candidateUrl)
  const normalizedUrl = urlCheck.ok ? urlCheck.url : undefined
  if (!urlCheck.ok) {
    errors.baseUrl = urlCheck.reason
  }

  const baseUrlChanged = Boolean(
    existing &&
      ((normalizedUrl !== undefined && normalizedUrl !== existing.baseUrl) ||
        (normalizedUrl === undefined && candidateUrl !== existing.baseUrl)),
  )

  const hasEnteredKey = values.apiKey.trim().length > 0

  if (existing) {
    if (baseUrlChanged && (preset.keyRequired || existing.hasKey) && !hasEnteredKey) {
      errors.apiKey = "Changing the address requires entering the API key again."
    } else if (preset.keyRequired && !existing.hasKey && !hasEnteredKey) {
      errors.apiKey = "An API key is required for this host."
    }
  } else if (preset.keyRequired && !hasEnteredKey) {
    errors.apiKey = "An API key is required for this host."
  }

  if (preset.termsWarning && !values.termsAccepted) {
    errors.terms = "Confirm that you have read the terms warning before enabling this host."
  }

  return {
    valid: Object.keys(errors).length === 0,
    normalizedUrl,
    baseUrlChanged,
    errors,
  }
}

/** Maps a connection test error code to the form field it belongs under (§7.2). */
export function classifyTestErrorField(code?: ErrorCode): "apiKey" | "baseUrl" | "general" {
  if (code === "llm_auth") return "apiKey"
  if (code === "network" || code === "timeout" || code === "invalid_url" || code === "invalid_input") {
    return "baseUrl"
  }
  return "general"
}
