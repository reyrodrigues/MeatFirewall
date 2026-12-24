/** Test helpers: a mock core whose calls a test can watch, delay or fail. */
import { render } from "@testing-library/react"
import type { ReactNode } from "react"
import { AppError, type CoreClient } from "@meatfirewall/shared"
import { CoreProvider } from "../bridge/index.tsx"
import { createMockCore, type MockOptions } from "../bridge/mock/index.ts"

type Override = (input: any, real: () => Promise<any>) => Promise<any>

export function createTestCore(options: MockOptions = {}) {
  const mock = createMockCore({ latencyMs: 0, ...options })
  /** By method name; "key" stands for setConnectionKey. */
  const over: Record<string, Override> = {}
  const calls: [string, any][] = []
  const client: CoreClient = {
    call: ((method: any, input: any) => {
      calls.push([method, input])
      const real = () => mock.call(method, input) as Promise<any>
      return over[method] ? over[method](input, real) : real()
    }) as CoreClient["call"],
    on: (event, cb) => mock.on(event, cb),
    setConnectionKey: (id, key) => {
      calls.push(["key", { id, key }])
      const real = () => mock.setConnectionKey(id, key)
      return over.key ? over.key({ id, key }, real) : real()
    },
  }
  return { mock, client, over, calls }
}

export const renderWith = (client: CoreClient, ui: ReactNode) => render(<CoreProvider client={client}>{ui}</CoreProvider>)

export const fail =
  (message: string, code: "internal" | "invalid_input" = "internal") =>
  async () => {
    throw new AppError(code, message)
  }

export function deferred() {
  let release!: () => void
  const promise = new Promise<void>((r) => (release = r))
  return { promise, release }
}
