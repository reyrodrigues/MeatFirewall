/** The three review panes wired as the app wires them, or (?dialog) the shared overlays. */
import { StrictMode, useState } from "react"
import { createRoot } from "react-dom/client"
import { CoreProvider, useCore } from "../../../src/bridge/index.tsx"
import { Button, Input, Modal, Popover } from "../../../src/components/index.ts"
import { ChatPane } from "../../../src/review/chat/index.ts"
import { DiffPane } from "../../../src/review/diff/index.ts"
import { LeftPane, usePrData } from "../../../src/review/files/index.ts"

function Review() {
  const core = useCore()
  const [wanted, setPr] = useState<string | null>(null)
  const [picked, setPath] = useState<string | null>(null)
  const pr = usePrData(wanted, setPr)
  const { prId, view } = pr
  const path = picked ?? view?.order[0] ?? null
  const file = view?.files.find((f) => f.path === path) ?? null
  return (
    <div style={{ display: "flex", height: "100%" }}>
      <div style={{ width: 300, display: "flex", flexDirection: "column" }}>
        <LeftPane
          prs={pr.prs}
          prsLoading={pr.prsLoading}
          prsError={pr.prsError}
          selectedPrId={prId}
          onSelectPr={setPr}
          prView={view}
          prViewLoading={pr.viewLoading}
          prViewError={pr.viewError}
          order={view?.order}
          selectedFilePath={path}
          onSelectFile={setPath}
          onAddPr={async () => {}}
          onRefreshPr={async () => {}}
          onClosePr={async () => {}}
        />
      </div>
      <div style={{ width: 520, display: "flex", flexDirection: "column", minWidth: 0 }}>
        <DiffPane prId={prId} file={file} />
      </div>
      <div style={{ width: 360, display: "flex", flexDirection: "column" }}>
        {prId && path ? <ChatPane core={core} prId={prId} path={path} /> : null}
      </div>
    </div>
  )
}

function Dialogs() {
  const [open, setOpen] = useState(false)
  const [url, setUrl] = useState("")
  return (
    <div style={{ padding: 20 }}>
      <Button onClick={() => setOpen(true)}>Open dialog</Button>
      <Modal open={open} onClose={() => setOpen(false)} title="Request changes">
        <textarea aria-label="Note" autoFocus />
        <Input aria-label="Link" value={url} onChange={(e) => setUrl(e.target.value)} error={url.length >= 2 ? "Not a link" : undefined} />
        <Popover
          aria-label="More"
          trigger={({ toggle }) => (
            <button type="button" onClick={toggle}>
              More
            </button>
          )}
        >
          <input aria-label="In popover" autoFocus />
        </Popover>
      </Modal>
    </div>
  )
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <CoreProvider>{new URLSearchParams(location.search).has("dialog") ? <Dialogs /> : <Review />}</CoreProvider>
  </StrictMode>,
)
