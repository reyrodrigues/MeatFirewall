import { createDraftStore, type DraftStore } from "../chat"

/**
 * Change notes and review summaries not yet sent. One store for the page, so the text survives
 * Esc, Cancel, a file change and a closed dialog.
 */
export const submitDrafts: DraftStore = createDraftStore()
