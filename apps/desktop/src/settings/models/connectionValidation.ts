import type { Connection, ConnectionKind, ErrorCode } from "@meatfirewall/shared"
import {
  PROVIDER_PRESETS,
  baseUrlFields,
  checkBaseUrl,
  resolveBaseUrl,
  type ProviderGroup,
  type ProviderPreset,
} from "@meatfirewall/shared/catalogue"

export const PROVIDER_GROUP_ORDER: readonly ProviderGroup[] = [
  "frontier",
  "app",
  "plan",
  "router",
  "europe",
  "china",
  "cloud",
  "own",
]

export const PROVIDER_GROUP_LABELS: Record<ProviderGroup, string> = {
  frontier: "Frontier",
  app: "Agents on this computer",
  europe: "Europe",
  china: "Chinese model makers",
  plan: "Coding plans",
  router: "Many models, one key",
  cloud: "Other clouds",
  own: "Your own",
}

export interface PresetGroup {
  group: ProviderGroup
  label: string
  presets: ProviderPreset[]
}

/** The provider presets grouped in canonical §4.5 order. */
export function groupedPresets(): PresetGroup[] {
  const groups: PresetGroup[] = []
  for (const group of PROVIDER_GROUP_ORDER) {
    const matching = PROVIDER_PRESETS.filter((p) => p.group === group)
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
  /** The API format chosen. A changed one needs the key again, like a changed address. */
  kind?: ConnectionKind
}

export interface ConnectionValidationResult {
  valid: boolean
  normalizedUrl?: string
  baseUrlChanged: boolean
  kindChanged: boolean
  errors: {
    name?: string
    baseUrl?: string
    apiKey?: string
    terms?: string
  }
}

/** Printable ASCII without spaces: what can travel in an HTTP header. */
const API_KEY = /^[\x21-\x7e]+$/

function hostAndPath(address: string): { host: string; path: string } | undefined {
  try {
    const url = new URL(address)
    return { host: url.hostname.replace(/\.$/, ""), path: url.pathname.toLowerCase().replace(/\/+$/, "") }
  } catch {
    return undefined
  }
}

const addresses = (p: ProviderPreset) => [p.baseUrl, ...(p.regions ?? []).map((r) => r.baseUrl)]

/**
 * The preset whose terms warning applies to this address, whatever host was picked in the form.
 * A host that also serves a preset without a warning is told apart by the path.
 */
export function termsWarningFor(address: string): ProviderPreset | undefined {
  const target = hostAndPath(address)
  if (!target) return undefined
  return PROVIDER_PRESETS.find(
    (p) =>
      p.termsWarning &&
      addresses(p).some((a) => {
        const warned = hostAndPath(a)
        if (warned?.host !== target.host) return false
        const shared = PROVIDER_PRESETS.some((o) => !o.termsWarning && addresses(o).some((b) => hostAndPath(b)?.host === target.host))
        return !shared || target.path === warned.path || target.path.startsWith(`${warned.path}/`)
      }),
  )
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

  // A program on this computer has no address.
  const urlCheck = preset.cli ? ({ ok: true, url: "" } as const) : checkBaseUrl(candidateUrl)
  const normalizedUrl = urlCheck.ok ? urlCheck.url : undefined
  if (!urlCheck.ok) {
    errors.baseUrl = urlCheck.reason
  }

  const baseUrlChanged = Boolean(
    existing &&
      ((normalizedUrl !== undefined && normalizedUrl !== existing.baseUrl) ||
        (normalizedUrl === undefined && candidateUrl !== existing.baseUrl)),
  )

  const kindChanged = Boolean(existing && values.kind && values.kind !== existing.kind)
  const key = values.apiKey.trim()
  const hasEnteredKey = key.length > 0

  if (hasEnteredKey && !API_KEY.test(key)) {
    errors.apiKey = "An API key has no spaces or special characters. Check what you pasted."
  } else if (existing) {
    if ((baseUrlChanged || kindChanged) && (preset.keyRequired || existing.hasKey) && !hasEnteredKey) {
      errors.apiKey = `Changing the ${baseUrlChanged ? "address" : "API format"} requires entering the API key again.`
    } else if (preset.keyRequired && !existing.hasKey && !hasEnteredKey) {
      errors.apiKey = "An API key is required for this host."
    }
  } else if (preset.keyRequired && !hasEnteredKey) {
    errors.apiKey = "An API key is required for this host."
  }

  if ((preset.termsWarning || termsWarningFor(normalizedUrl ?? "")) && !values.termsAccepted) {
    errors.terms = "Confirm that you have read the terms warning before enabling this host."
  }

  return {
    valid: Object.keys(errors).length === 0,
    normalizedUrl,
    baseUrlChanged,
    kindChanged,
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
