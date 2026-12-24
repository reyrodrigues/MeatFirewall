import { isSafeHttpsUrl } from "../components/MarkdownView.tsx"

const TRUSTED_CODE_HOSTS = new Set(["github.com", "gitlab.com"])
/** A company's own GitLab, once a pull request on it could be read, which takes a sign-in there. */
export const trustCodeHost = (host: string): void => void TRUSTED_CODE_HOSTS.add(host.toLowerCase())

/**
 * Opens an https link in the default browser. In the app the shell's new-window handler
 * (src-tauri/src/lib.rs) does the opening and refuses everything but https.
 * Prompts before opening hosts other than the code host.
 */
export function openExternal(url: string): void {
  const safe = isSafeHttpsUrl(url)
  if (!safe) return
  const host = new URL(safe).hostname.toLowerCase()
  if (!TRUSTED_CODE_HOSTS.has(host) && typeof window.confirm === "function") {
    if (!window.confirm(`Open ${host} in your browser?\n\n${safe}`)) return
  }
  window.open(safe, "_blank", "noopener,noreferrer")
}
