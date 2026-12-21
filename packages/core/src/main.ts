/** The sidecar process. stdout carries protocol only, so it is claimed before anything can print. */
import { homedir } from "node:os"
import { join } from "node:path"
import pkg from "../package.json" with { type: "json" }
import { composeCore } from "./compose.ts"
import { claimStdout, CoreEventBus, createDispatcher, createStderrLogger, errorInfo, serve } from "./server/index.ts"

const output = claimStdout()
const logger = createStderrLogger()
process.on("uncaughtException", (err) => {
  logger.error("uncaught", errorInfo(err))
  process.exit(1) // The Rust supervisor starts a new one.
})
process.on("unhandledRejection", (err) => logger.error("unhandled rejection", errorInfo(err)))

const events = new CoreEventBus(logger)
const defaultHome = join(homedir(), ".local/share/meatfirewall")
const home = process.env.MEATFIREWALL_HOME || defaultHome
const core = await composeCore({
  home,
  // A core started with its own home is a test or a second copy: it must not touch the real agent settings.
  userHome: home === defaultHome ? homedir() : join(home, "user"),
  version: pkg.version,
  clock: { now: () => Date.now() },
  events,
  logger,
  shutdown: () => server.close(),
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
