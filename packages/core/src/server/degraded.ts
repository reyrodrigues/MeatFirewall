/** What answers when the core cannot start: hello, and the reason for everything else. */
import { hostMethods, methods, toAppError } from "@meatfirewall/shared"
import { RPC_APP_ERROR, RPC_METHOD_NOT_FOUND, RpcError, type Dispatch } from "./dispatch.ts"

export function degradedDispatcher(opts: { version: string; home: string; cause: unknown; shutdown(): void }): Dispatch {
  const reason = toAppError(opts.cause).message.slice(0, 500)
  return async (method) => {
    if (method === "core.hello") return { version: opts.version, home: opts.home }
    if (method === "host.shutdown") {
      queueMicrotask(opts.shutdown)
      return { ok: true }
    }
    if (!Object.hasOwn(methods, method) && !Object.hasOwn(hostMethods, method))
      throw new RpcError(RPC_METHOD_NOT_FOUND, "not_found", "Unknown method")
    // An error, never a refusal: the host must not delete keys on the strength of this.
    throw new RpcError(RPC_APP_ERROR, "conflict", reason)
  }
}
