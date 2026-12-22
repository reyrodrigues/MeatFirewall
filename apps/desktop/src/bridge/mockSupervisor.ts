/**
 * Gives the mock core the life of a real sidecar: `?mock=failed` starts stopped until restarted,
 * and `window.__mfMock.crash()` / `.recover()` take it down and bring it back. The data behind
 * "failed" is the default scenario.
 */
import { AppError, type EventName, type EventPayload, type Input, type Method } from "@meatfirewall/shared"
import type { MockCore } from "./mock/index.ts"
import { RUNNING, type CoreStatus, type CoreSupervisor } from "./status.ts"

export interface SupervisedMockCore extends MockCore, CoreSupervisor {
  /** The core dies; calls fail until it is restarted. */
  crash(): void
  /** The supervisor's own restart after a crash. */
  recover(): Promise<void>
}

const failed: CoreStatus = {
  ...RUNNING,
  state: "failed",
  restarts: 3,
  error: { code: "internal", message: "The core keeps crashing. Restart it or check the logs." },
}

export function superviseMock(mock: MockCore, search = ""): SupervisedMockCore {
  const params = new URLSearchParams(search)
  let status = params.get("mock") === "failed" ? failed : RUNNING
  const latency = Number(params.get("latency") ?? 60)
  const watchers = new Set<(status: CoreStatus) => void>()
  const publish = (next: CoreStatus) => {
    status = next
    for (const cb of [...watchers]) cb(next)
  }
  const call = <M extends Method>(method: M, input: Input<M>) =>
    status.state === "running"
      ? mock.call(method, input)
      : Promise.reject(new AppError("internal", status.error?.message ?? "The core is not running"))
  const start = async (via: CoreStatus) => {
    publish(via)
    await new Promise((resolve) => setTimeout(resolve, latency))
    publish(RUNNING)
  }

  return {
    scenario: mock.scenario,
    emit: mock.emit,
    call,
    on<E extends EventName>(event: E, cb: (payload: EventPayload<E>) => void) {
      // A dead core says nothing.
      return mock.on(event, (payload) => status.state === "running" && cb(payload))
    },
    setConnectionKey: (id, key) => mock.setConnectionKey(id, key),
    idle: () => mock.idle(),
    pushCommit: (prId, path) => mock.pushCommit(prId, path),
    peekStatus: () => status,
    watchStatus(cb) {
      const entry = (s: CoreStatus) => cb(s)
      watchers.add(entry)
      cb(status)
      return () => void watchers.delete(entry)
    },
    async restartCore() {
      if (status.state === "failed" || status.state === "stopped") await start({ ...RUNNING, state: "starting" })
    },
    async openLogs() {},
    crash() {
      if (status.state !== "running") return
      // As the real core does when it next opens its database: unfinished answers are "stopped".
      void mock.call("prs.list", {}).then(({ prs }) => Promise.all(prs.map((p) => mock.call("chat.stop", { prId: p.id }))))
      publish({ ...failed })
    },
    async recover() {
      if (status.state !== "running") await start({ ...status, state: "restarting" })
    },
  } satisfies SupervisedMockCore as SupervisedMockCore
}

