/** The sidecar process. stdout carries protocol only, so it is claimed before anything can print. */
import { homedir } from "node:os"
import { join } from "node:path"
import { AppError } from "@meatfirewall/shared"
import pkg from "../package.json" with { type: "json" }
import { composeCore } from "./compose.ts"
import { claimStdout, CoreEventBus, createDispatcher, createStderrLogger, errorInfo, serve, type CaptureService } from "./server/index.ts"

const output = claimStdout()
const logger = createStderrLogger()
process.on("uncaughtException", (err) => {
  logger.error("uncaught", errorInfo(err))
  process.exit(1) // The Rust supervisor starts a new one.
})
process.on("unhandledRejection", (err) => logger.error("unhandled rejection", errorInfo(err)))

/** Until WP 4A is merged. */
const noCapture: CaptureService = {
  status: async () => [],
  install: async () => { throw new AppError("internal", "Capture is not built in yet") },
  uninstall: async () => { throw new AppError("internal", "Capture is not built in yet") },
  testCapture: async () => ({ received: false }),
}

const events = new CoreEventBus(logger)
const core = composeCore({
  home: process.env.MEATFIREWALL_HOME || join(homedir(), ".local/share/meatfirewall"),
  version: pkg.version,
  clock: { now: () => Date.now() },
  events,
  logger,
  shutdown: () => server.close(),
  capture: () => noCapture,
})
const server = serve({
  input: process.stdin,
  output,
  dispatch: createDispatcher({ handlers: core.handlers, hostHandlers: core.hostHandlers, logger }),
  events,
  logger,
})
await server.done
await core.close()
process.exit(0)
