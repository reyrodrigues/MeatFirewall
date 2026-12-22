/**
 * Speaks to the real speech helper with this Mac's own voices, without a microphone, and checks what
 * the app would do. Needs macOS 26 with Apple's speech model. Run `bun tools/build-core.ts` first.
 *
 *   bun tools/check-voice.ts
 *   bun tools/check-voice.ts --portable <model folder>   # the Windows and Linux helper, built for this Mac:
 *                                                        # cargo build --release -p mf-listen
 */
import { mkdtempSync, rmSync } from "node:fs"
import { arch, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parseSpoken, spokenNames } from "../apps/desktop/src/voice/spoken.ts"
import { parseAct } from "../apps/desktop/src/voice/verdicts.ts"

const model = process.argv[2] === "--portable" ? resolve(process.argv[3] ?? "") : null
const helper = resolve(import.meta.dir, model ? "../apps/desktop/src-tauri/target/release/meatfirewall-listen" : `../apps/desktop/src-tauri/binaries/meatfirewall-listen-${arch() === "arm64" ? "aarch64" : "x86_64"}-apple-darwin`)
const files = ["src/app/sitemap.ts", "src/components/AuthGuard.tsx", "src/chunks.ts"].map((path) => ({ path }))
const script: [string, string | null][] = [
  ["skip", "next_file"], ["next chunk", "next_chunk"], ["previous chunk", "previous_chunk"], ["chunk three", "open_chunk"], ["open sitemap", "open_file"],
  ["go back", "back"], ["next step", "next_step"], ["pause", "pause"], ["resume autopilot", "play"], ["what tests should cover this?", null],
  ["approve", "approve"], ["request changes", "changes"], ["publish", "publish"], ["confirm", "confirm"], ["cancel", "cancel"], ["save", "save"], ["scroll down", "down"], ["I would not approve of that", null],
]
const dir = mkdtempSync(join(tmpdir(), "mf-voice-"))
let wrong = 0
await Promise.all(["Samantha", "Daniel", "Karen"].map(async (voice) => {
  const recording = join(dir, `${voice}.wav`)
  await Bun.spawn(["say", "-v", voice, "--data-format=LEI16@22050", "-o", recording, `[[slnc 600]] ${script.map(([t]) => t).join(" [[slnc 1300]] ")} [[slnc 900]]`]).exited
  const run = Bun.spawn([helper, "--file", recording, ...(model ? ["--model", model] : [])], { stdin: "pipe", stdout: "pipe", stderr: "ignore" })
  run.stdin.write(`${JSON.stringify({ words: spokenNames(files) })}\n`)
  run.stdin.flush()
  const events = (await new Response(run.stdout).text()).trim().split("\n").map((l) => JSON.parse(l))
  const failed = events.find((e) => e.type === "error")
  if (failed) throw new Error(`${voice}: ${failed.message}`)
  const heard: string[] = events.filter((e) => e.type === "utterance").map((e) => e.text)
  const lines = script.map(([said, want], i) => {
    const got = heard[i] === undefined ? undefined : (parseAct(heard[i]!) ?? parseSpoken(heard[i]!, files)?.action ?? null)
    if (got !== want) wrong++
    return `${got === want ? "ok   " : "WRONG"} ${said} -> ${heard[i] ?? "(nothing)"}`
  })
  if (heard.length !== script.length) wrong++
  console.log(`${voice} (${heard.length} phrases)\n  ${lines.join("\n  ")}`)
}))
rmSync(dir, { recursive: true })
process.exit(wrong ? 1 : 0)
