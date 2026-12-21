import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { createAppClient } from "./app/client.ts"
import { App } from "./App.tsx"
import { CoreProvider } from "./bridge/index.tsx"
import "./styles/index.css"

const root = createRoot(document.getElementById("root")!)
createAppClient().then(
  (client) => root.render(<StrictMode><CoreProvider client={client}><App /></CoreProvider></StrictMode>),
  (err) => root.render(<main role="alert">MeatFirewall could not start: {String(err)}</main>),
)
