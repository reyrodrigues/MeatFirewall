import { AppError, hostMethods, methods, type ErrorCode, type Method } from "@meatfirewall/shared"
import type { z } from "zod"
import type { Logger } from "../ports.ts"
import { errorInfo, safeError } from "./errors.ts"

export type HostMethod = keyof typeof hostMethods
type All = typeof methods & typeof hostMethods

/** A method's input after validation (defaults applied). */
export type Params<M extends Method | HostMethod> = z.output<All[M]["input"]>
export type Result<M extends Method | HostMethod> = z.input<All[M]["output"]>

/** Mapped over the contract, so a missing handler does not compile. */
export type Handlers = { [M in Method]: (input: Params<M>) => Result<M> | Promise<Result<M>> }
export type HostHandlers = { [M in HostMethod]: (input: Params<M>) => Result<M> | Promise<Result<M>> }

export const RPC_PARSE_ERROR = -32700
export const RPC_INVALID_REQUEST = -32600
export const RPC_METHOD_NOT_FOUND = -32601
export const RPC_INVALID_PARAMS = -32602
export const RPC_INTERNAL_ERROR = -32603
/** Every expected AppError. The UI reads `data.code`. */
export const RPC_APP_ERROR = -32000

export class RpcError extends Error {
  constructor(
    readonly rpcCode: number,
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message)
    this.name = "RpcError"
  }
}

export type Dispatch = (method: string, params: unknown) => Promise<unknown>

export function createDispatcher(opts: { handlers: Handlers; hostHandlers: HostHandlers; logger: Logger }): Dispatch {
  const { logger } = opts
  return async (method, params) => {
    const isHost = Object.hasOwn(hostMethods, method)
    if (!isHost && !Object.hasOwn(methods, method)) throw new RpcError(RPC_METHOD_NOT_FOUND, "not_found", "Unknown method")
    const contract = isHost ? hostMethods[method as HostMethod] : methods[method as Method]
    const handler = (isHost ? opts.hostHandlers[method as HostMethod] : opts.handlers[method as Method]) as (input: unknown) => unknown

    const input = contract.input.safeParse(params ?? {})
    if (!input.success) {
      // Field names only: the values may be secrets.
      const fields = [...new Set(input.error.issues.map((i) => i.path.join(".") || "params"))].slice(0, 5)
      throw new RpcError(RPC_INVALID_PARAMS, "invalid_input", `Invalid input for ${method}: ${fields.join(", ")}`)
    }

    let result: unknown
    try {
      result = await handler(input.data)
    } catch (err) {
      const safe = safeError(err)
      if (safe.code === "internal") logger.error("request failed", { method, ...errorInfo(err) })
      throw new RpcError(safe.code === "internal" ? RPC_INTERNAL_ERROR : RPC_APP_ERROR, safe.code, safe.message)
    }

    const output = contract.output.safeParse(result)
    if (!output.success) {
      logger.error("invalid result", { method, fields: output.error.issues.slice(0, 5).map((i) => i.path.join(".")) })
      const safe = safeError(new AppError("internal", "invalid result"))
      throw new RpcError(RPC_INTERNAL_ERROR, safe.code, safe.message)
    }
    return output.data
  }
}
