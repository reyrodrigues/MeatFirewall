/**
 * Spoken words that decide something. Kept apart from the moves (`spoken.ts`): these must be said
 * exactly and never come from the model. Only "cancel" takes words that sound like it, since taking
 * something back decides nothing.
 */
export type SpokenAct = "approve" | "changes" | "clear" | "publish" | "confirm" | "cancel" | "save" | "erase" | "down" | "up"

const ACTS: [RegExp, SpokenAct][] = [
  [/^approve(?: (?:it|this|(?:this |the )?file))?$/, "approve"],
  // What the buttons say on your own PR.
  [/^(?:(?:it |this )?looks good|(?:mark (?:it |this |the file )?(?:as )?)?checked)$/, "approve"],
  [/^request (?:a )?changes?$/, "changes"],
  [/^flag(?: (?:it|this|(?:this |the )?file|for colleagues))?$/, "changes"],
  [/^clear (?:the |my )?verdict$/, "clear"],
  [/^(?:publish|submit|upload)(?: (?:it|(?:the |my |this )?(?:review|context)))?$/, "publish"],
  [/^confirm$/, "confirm"],
  [/^(?:cancel|counsel|council|consol|console|pencil|never ?mind)$/, "cancel"],
  [/^save(?: (?:it|(?:the )?note))?$/, "save"],
  [/^(?:start over|erase (?:it|that|the note))$/, "erase"],
  [/^(?:scroll|page) down$/, "down"],
  [/^(?:scroll|page) up$/, "up"],
]

export function parseAct(text: string): SpokenAct | null {
  const plain = text
    .toLowerCase()
    .replace(/[^a-z ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  return ACTS.find(([pattern]) => pattern.test(plain))?.[1] ?? null
}
