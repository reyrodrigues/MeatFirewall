import { AppError, type LlmClient, type ModelInfo, type ModelRef, type PRRecord } from "@meatfirewall/shared"
import type { ReviewDeps } from "./types.ts"

export interface Model {
  ref: ModelRef
  client: LlmClient
  /** Undefined when the host has not listed it: limits are unknown, not guessed. */
  info?: ModelInfo
}

export function resolveModel(deps: ReviewDeps, pr: PRRecord, override?: ModelRef): Model {
  const ref = override ?? pr.reviewModel ?? deps.store.getSettings().reviewerModel
  if (!ref) throw new AppError("no_model", "Choose a reviewer model first.")
  const client = deps.llm.client(ref.connectionId)
  const info = deps.store.getModels(ref.connectionId)?.models.find((m) => m.id === ref.modelId)
  return { ref, client, info }
}
