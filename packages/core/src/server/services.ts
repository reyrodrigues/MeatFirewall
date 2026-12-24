/** The services other work packages provide to the RPC layer. */
import type { Output } from "@meatfirewall/shared"
import type { Params, Result } from "./dispatch.ts"

type Agent = Params<"agents.install">["agent"]

/** WP 1E review/ */
export interface ReviewService {
  getBriefs(prId: string): Promise<Result<"briefs.get">>
  startBriefs(input: Params<"briefs.start">): Promise<Result<"briefs.start">>
  chunkBrief(input: Params<"briefs.chunk">): Promise<Result<"briefs.chunk">>
  judgeComments(input: Params<"comments.judge">): Promise<void>
  listMessages(input: Params<"chat.list">): Promise<Result<"chat.list">>
  send(input: Params<"chat.send">): Promise<Result<"chat.send">>
  stop(input: Params<"chat.stop">): Promise<void>
  /** The PR is being removed: abort its briefs and chat, and write nothing more for it. With `keep` it is only closed, and a half-written answer stays. */
  forget(prId: string, keep?: boolean): Promise<void>
}

/** WP 5A publish/ */
export interface PublishService {
  plan(input: Params<"submit.plan">): Promise<Result<"submit.plan">>
  submitReview(input: Params<"submit.review">): Promise<{ contextError?: string; notice?: string }>
  contextPreview(input: Params<"submit.contextPreview">): Promise<Result<"submit.contextPreview">>
  publishContext(input: Params<"submit.context">): Promise<Result<"submit.context">>
  resolveContext(input: Params<"submit.resolveContext">): Promise<Result<"submit.resolveContext">>
}

/** WP 4A capture/ */
export interface CaptureService {
  status(): Promise<Output<"agents.status">["agents"]>
  install(agent: Agent): Promise<Output<"agents.install">["status"]>
  uninstall(agent: Agent): Promise<Output<"agents.uninstall">["status"]>
  testCapture(): Promise<{ received: boolean }>
}
