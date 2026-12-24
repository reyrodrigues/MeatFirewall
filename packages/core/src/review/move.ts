// The one tool that touches the app: it moves the reviewer to another place, only when they
// asked in a message they typed. It records no verdict and marks nothing as reviewed.
import { MOVE_ACTIONS, type LlmTool, type PRFile, type ReviewMove } from "@meatfirewall/shared"

export const MOVE_TOOL: LlmTool = {
  name: "move_review",
  description:
    'Move the review window, only when the reviewer asks for it in their message, in any words ("let\'s move along" is next_file). Call it at once, without a summary. next_file also means skipping the current file; next means the next chunk, or the next file after the last chunk; back returns to where they were before the last move; play and pause control autopilot. This ends your answer, so do not answer about the new place: put that question in then_ask.',
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: [...MOVE_ACTIONS] },
      path: { type: "string", description: "For open_file: a path from the changed files" },
      chunk: { type: "integer", description: "For open_chunk: the chunk number, from 1" },
      then_ask: {
        type: "string",
        description: "Only if the reviewer also asked something about the new place: that question, in their words",
      },
    },
    required: ["action"],
  },
}

const LABELS: Record<ReviewMove["action"], string> = {
  next: "Next",
  next_file: "Next file",
  previous_file: "Previous file",
  open_file: "Open",
  next_chunk: "Next chunk",
  previous_chunk: "Previous chunk",
  open_chunk: "Chunk",
  next_step: "Next step",
  previous_step: "Previous step",
  back: "Back",
  play: "Start autopilot",
  pause: "Pause autopilot",
}
const ARROW = "\u2192 "
export const moveLabel = (m: ReviewMove) =>
  `${ARROW}${LABELS[m.action]}${m.action === "open_file" ? ` ${m.path}` : m.action === "open_chunk" ? ` ${m.chunkIndex! + 1}` : ""}`
/** What an answer said besides moving. */
export const withoutMoveLabel = (text: string) => text.replace(/(?:^|\n\n)\u2192 [^\n]*$/, "").trimEnd()

/** The move, or what is wrong with the arguments. */
export function parseMove(input: unknown, files: readonly PRFile[]): ReviewMove | string {
  const args = (input && typeof input === "object" ? input : {}) as Record<string, unknown>
  const action = MOVE_ACTIONS.find((a) => a === args.action)
  if (!action) return `Unknown action. Use one of: ${MOVE_ACTIONS.join(", ")}.`
  const move: ReviewMove = { action }
  if (action === "open_file") {
    const asked = typeof args.path === "string" ? args.path.trim() : ""
    const found = files.filter((f) => f.path === asked)
    const matches = found.length ? found : files.filter((f) => asked && f.path.endsWith(`/${asked}`))
    if (matches.length !== 1)
      return matches.length ? "Several changed files match that path. Give the whole path." : "That path is not one of the changed files."
    move.path = matches[0]!.path
  }
  if (action === "open_chunk") {
    if (!Number.isInteger(args.chunk) || (args.chunk as number) < 1) return "Give the chunk number, from 1."
    move.chunkIndex = (args.chunk as number) - 1
  }
  if (typeof args.then_ask === "string" && args.then_ask.trim()) move.thenAsk = args.then_ask.trim().slice(0, 2000)
  return move
}
