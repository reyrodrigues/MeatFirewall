/** A tiny screen over the bridge, so the smoke test can exercise it in WebKit. */
import { StrictMode, useState } from "react"
import { createRoot } from "react-dom/client"
import { CoreProvider, useCore, useEvent, useQuery } from "../src/bridge/index.tsx"

function Harness() {
  const core = useCore()
  const list = useQuery("prs.list", {})
  const [answer, setAnswer] = useState("")
  const [done, setDone] = useState(false)
  useEvent("chat.delta", (e) => setAnswer((a) => a + e.delta))
  useEvent("chat.updated", (e) => e.message.role === "assistant" && setDone(e.message.status === "done"))
  const [updated, setUpdated] = useState("")
  useEvent("pr.updated", (e) => setUpdated(e.prId))
  const prId = list.data?.prs[0]?.id
  return (
    <main>
      <h1>{list.data ? (list.data.prs[0]?.title ?? "No pull requests") : "Loading"}</h1>
      <button disabled={!prId} onClick={() => void core.call("chat.send", { prId: prId!, path: "src/detect.ts", text: "Why?" })}>
        Ask
      </button>
      <p data-testid="answer" data-done={done}>
        {answer}
      </p>
      <p data-testid="updated">{updated}</p>
    </main>
  )
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <CoreProvider>
      <Harness />
    </CoreProvider>
  </StrictMode>,
)
