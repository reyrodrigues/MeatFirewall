/** The chat pane (or a bare TextField with ?field) over a scripted core, driven through window.h. */
import { StrictMode, useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import type { ChatMessage } from "@meatfirewall/shared"
import { ChatPane, TextField } from "../../../src/review/chat/index.ts"
import { ScriptedCore } from "../../../src/review/chat/testing/scriptedCore.ts"
import seed from "../../../../../fixtures/2D/discussion.json"
import "../../../src/styles/tokens.css"

const params = new URLSearchParams(location.search)
const core = new ScriptedCore()
if (params.has("seed")) core.history.push(...(seed as ChatMessage[]))

interface View { prId: string; path: string; chunkIndex?: number }
const initial: View = { prId: "rey-example-1", path: "src/reviewer.ts" }
const log: string[] = []
let show: (next: Partial<View>) => void = () => {}
let rerender: ReturnType<typeof setInterval> | undefined
let tick: () => void = () => {}
let renders = 0

const harness = {
  core,
  log,
  get renders() { return renders },
  show: (next: Partial<View>) => show(next),
  startRerender(everyMs = 100) { rerender = setInterval(() => tick(), everyMs) },
  stopRerender() { clearInterval(rerender) },
}
export type Harness = typeof harness
;(window as unknown as { h: Harness }).h = harness

function App() {
  const [view, setView] = useState(initial)
  const [n, setN] = useState(0)
  useEffect(() => {
    show = (next) => setView((v) => ({ ...v, ...next }))
    tick = () => setN((x) => x + 1)
  }, [])
  renders++
  if (params.has("field")) {
    return (
      <div style={{ padding: 12 }}>
        <TextField
          draftKey={`${view.prId}:${view.path}`}
          aria-label={`Note for ${view.path}`}
          style={{ width: "100%", font: "inherit" }}
          title={`render ${n}`}
          onValueChange={() => {}}
        />
      </div>
    )
  }
  // Fresh identities on every render, as a careless parent under autopilot would pass them.
  return (
    <div style={{ height: "100%", borderLeft: "1px solid var(--border)", fontFamily: "var(--sans)" }}>
      <ChatPane
        core={core}
        prId={view.prId}
        path={view.path}
        chunkIndex={view.chunkIndex}
        model={{ connectionId: "c", modelId: "Claude Sonnet", effort: "High" }}
        onOpenModelPicker={() => log.push("model")}
        onOpenFile={(path, line) => log.push(`file ${path}:${line}`)}
        onOpenLink={(url) => log.push(`link ${url}`)}
        onSend={() => log.push("send")}
        status={params.has("seed") ? (view.chunkIndex === undefined ? "Paused" : "Scoped to chunk") : n ? `Step ${n % 4}` : undefined}
        hint={view.chunkIndex === undefined ? "Sending pauses autopilot" : `Chunk ${view.chunkIndex + 1} of 8 · min 20s`}
      />
    </div>
  )
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>)
