/** Text size: the webview's own zoom, so the layout gets narrower as it does in a browser. */
import { invoke } from "@tauri-apps/api/core"
import { isTauri } from "./client.ts"

const LEVELS = [0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5]
const KEY = "mf.zoom"

export type ZoomStep = "in" | "out" | "reset"

export function currentZoom(): number {
  const saved = Number(localStorage.getItem(KEY))
  return LEVELS.includes(saved) ? saved : 1
}

export function nextZoom(from: number, step: ZoomStep): number {
  if (step === "reset") return 1
  const at = LEVELS.indexOf(from) + (step === "in" ? 1 : -1)
  return LEVELS[Math.min(Math.max(at, 0), LEVELS.length - 1)]!
}

export function applyZoom(factor = currentZoom()): void {
  document.documentElement.dataset.zoom = String(factor)
  if (isTauri()) void invoke("set_zoom", { factor }).catch(() => {})
}

export function zoom(step: ZoomStep): void {
  const next = nextZoom(currentZoom(), step)
  localStorage.setItem(KEY, String(next))
  applyZoom(next)
}
