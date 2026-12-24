/**
 * The one owner of "where the reviewer is": PR, file, chunk, step and the diff on screen.
 * Everything is keyed by PR, so a late answer for another PR or file changes nothing visible.
 */
import type { DiffChunk } from "@meatfirewall/shared"

export interface ShownDiff {
  /** The diff pane instance that loaded it. */
  epoch: number
  prId: string
  path: string
  hash: string
  chunks: DiffChunk[]
  diff?: string | null
}

export interface ReviewState {
  prId: string | null
  paths: Readonly<Record<string, string>>
  chunks: Readonly<Record<string, number>>
  steps: Readonly<Record<string, number>>
  /** Changes with every new selection; the diff pane is remounted for each. */
  epoch: number
  shown: ShownDiff | null
}

export const initialReviewState: ReviewState = { prId: null, paths: {}, chunks: {}, steps: {}, epoch: 0, shown: null }

export const fileKey = (prId: string, path: string) => `${prId}\u0000${path}`

export type ReviewAction =
  | { type: "selectPr"; prId: string | null }
  | { type: "selectFile"; prId: string; path: string }
  /** Keep a default choice, so a later refresh cannot move it. Not a new selection. */
  | { type: "pin"; prId: string; path?: string }
  | { type: "setChunk"; prId: string; path: string; chunk: number }
  | { type: "setStep"; prId: string; path: string; step: number }
  | { type: "diffShown"; diff: ShownDiff }
  | { type: "diffFailed"; epoch: number }
  | { type: "reloadDiff" }

export function reviewReducer(state: ReviewState, action: ReviewAction): ReviewState {
  switch (action.type) {
    case "selectPr":
      if (action.prId === state.prId) return state
      return { ...state, prId: action.prId, epoch: state.epoch + 1, shown: null }
    case "selectFile": {
      if (state.paths[action.prId] === action.path) return state
      const paths = { ...state.paths, [action.prId]: action.path }
      const steps = { ...state.steps }
      delete steps[fileKey(action.prId, action.path)]
      // A late callback from a PR no longer on screen is only remembered.
      if (action.prId !== state.prId) return { ...state, paths, steps }
      return { ...state, paths, steps, epoch: state.epoch + 1, shown: null }
    }
    case "pin": {
      const prId = state.prId ?? action.prId
      const paths =
        action.path === undefined || state.paths[action.prId] === action.path ? state.paths : { ...state.paths, [action.prId]: action.path }
      return prId === state.prId && paths === state.paths ? state : { ...state, prId, paths }
    }
    case "setChunk": {
      const key = fileKey(action.prId, action.path)
      return state.chunks[key] === action.chunk ? state : { ...state, chunks: { ...state.chunks, [key]: action.chunk } }
    }
    case "setStep":
      return { ...state, steps: { ...state.steps, [fileKey(action.prId, action.path)]: action.step } }
    case "diffShown":
      // The selection can also change without a new epoch, when the file on screen leaves the PR.
      if ((state.paths[action.diff.prId] ?? action.diff.path) !== action.diff.path) return state
      return action.diff.epoch === state.epoch ? { ...state, shown: action.diff } : state
    case "diffFailed":
      return action.epoch === state.epoch && state.shown ? { ...state, shown: null } : state
    case "reloadDiff":
      return { ...state, epoch: state.epoch + 1, shown: null }
  }
}

/** The diff on screen, only if it is the one for this PR and path. */
export function shownFor(state: ReviewState, prId: string | null, path: string | null): ShownDiff | null {
  const s = state.shown
  return s && s.epoch === state.epoch && s.prId === prId && s.path === path ? s : null
}
