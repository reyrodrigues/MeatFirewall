import type { AppError } from "@meatfirewall/shared"

/** Failures where showing cached data is better than showing nothing. */
export function isTransient(err: AppError): boolean {
  if (err.code === "network" || err.code === "offline" || err.code === "timeout") return true
  return err.code === "github" && err.details?.rateLimited === true
}

export const OFFLINE =
  /no such host|network is unreachable|no route to host|dial tcp: lookup|error connecting to|check your internet connection/i
export const NETWORK =
  /dial tcp|connection refused|connection reset|i\/o timeout|TLS handshake|x509:|\bEOF\b|proxyconnect|context deadline exceeded|Client\.Timeout|broken pipe|stream error|server closed|operation timed out/i
/** How gh and glab report a request that never got an HTTP answer. */
export const NO_ANSWER = /\b(Get|Post|Patch|Put|Delete) "https?:\/\//
