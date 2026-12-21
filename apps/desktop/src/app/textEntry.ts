/** Is this somewhere a person types? */
const NOT_TEXT = new Set(["button", "checkbox", "radio", "range", "submit", "reset", "color", "file", "image", "hidden"])

export function isTextEntry(node: unknown): node is HTMLElement {
  if (!(node instanceof HTMLElement)) return false
  if (node instanceof HTMLTextAreaElement) return true
  if (node instanceof HTMLInputElement) return !NOT_TEXT.has(node.type)
  return node.isContentEditable || node.getAttribute("contenteditable") === "true"
}
