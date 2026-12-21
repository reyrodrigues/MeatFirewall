import { isSafeHttpsUrl } from "../components/MarkdownView.tsx"

/**
 * Opens an https link in the default browser. In the app the shell's new-window handler
 * (src-tauri/src/lib.rs) does the opening and refuses everything but https.
 */
export function openExternal(url: string): void {
  if (isSafeHttpsUrl(url)) window.open(url, "_blank", "noopener,noreferrer")
}
