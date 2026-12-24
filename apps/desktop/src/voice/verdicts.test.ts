import { expect, it } from "vitest"
import { parseAct } from "./verdicts.ts"

it.each([
  ["Approve.", "approve"],
  ["Looks good.", "approve"],
  ["Mark this as checked", "approve"],
  ["Flag it", "changes"],
  ["Upload context", "publish"],
  ["approve this file", "approve"],
  ["Request changes", "changes"],
  ["request a change", "changes"],
  ["Clear the verdict", "clear"],
  ["Publish.", "publish"],
  ["submit review", "publish"],
  ["Confirm", "confirm"],
  ["Never mind.", "cancel"],
  ["Counsel", "cancel"],
  ["Save it.", "save"],
  ["Start over", "erase"],
  ["Scroll down", "down"],
  ["page up", "up"],
])("%s", (text, act) => expect(parseAct(text)).toBe(act))

it.each([
  "I approve of that",
  "approved",
  "approve all files",
  "I can confirm that",
  "confirm button",
  "yes",
  "changes",
  "publish the package",
  "save the world",
  "submit a ticket",
  "improve",
  "a proof",
])("ignores %j", (text) => expect(parseAct(text)).toBeNull())
