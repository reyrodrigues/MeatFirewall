/**
 * Compiles the two Tauri sidecars: the core, and the speech helper (Swift).
 *
 *   bun tools/build-core.ts [entry] [--target <rust-triple>]
 *   bun tools/build-core.ts --stub     # the test stand-in, until packages/core/src/main.ts exists
 */
import { existsSync, mkdirSync, statSync } from "node:fs"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const tauri = join(root, "apps/desktop/src-tauri")
const bunTargets: Record<string, string> = {
  "aarch64-apple-darwin": "bun-darwin-arm64",
  "x86_64-apple-darwin": "bun-darwin-x64",
}

function die(message: string): never {
  console.error(`build-core: ${message}`)
  process.exit(1)
}

const args = process.argv.slice(2)
let triple = process.env.TAURI_ENV_TARGET_TRIPLE
let entry: string | undefined
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--target") triple = args[++i]
  else if (args[i] === "--stub") entry = join(tauri, "fixtures/stub-core.ts")
  else entry = resolve(args[i]!)
}
triple ||= Bun.spawnSync(["rustc", "-vV"]).stdout.toString().match(/^host: (\S+)/m)?.[1]
const bunTarget = bunTargets[triple ?? ""] ?? die(`unsupported target ${triple}`)
entry ??= join(root, "packages/core/src/main.ts")
if (!existsSync(entry)) die(`${entry} does not exist. Pass an entry file, or --stub.`)

const outDir = join(tauri, "binaries")
mkdirSync(outDir, { recursive: true })
const outFile = join(outDir, `meatfirewall-core-${triple}`)
// Bun writes temporary files into the working directory, so run it inside outDir.
const build = Bun.spawnSync(
  [process.execPath, "build", "--compile", `--target=${bunTarget}`, "--outfile", outFile, entry],
  { cwd: outDir, stdout: "inherit", stderr: "inherit" },
)
if (build.exitCode !== 0) die("bun build failed")
console.log(`build-core: ${outFile} (${(statSync(outFile).size / 1e6).toFixed(0)} MB)`)

const swift = join(tauri, "listen/main.swift")
const listen = join(outDir, `meatfirewall-listen-${triple}`)
if (!existsSync(listen) || statSync(listen).mtimeMs < statSync(swift).mtimeMs) {
  const arch = triple!.startsWith("aarch64") ? "arm64" : "x86_64"
  const swiftc = Bun.spawnSync(["xcrun", "swiftc", "-O", "-target", `${arch}-apple-macosx13.0`, swift, "-o", listen], { stdout: "inherit", stderr: "inherit" })
  if (swiftc.exitCode !== 0) die("swiftc failed. The speech helper needs Xcode 26 or its command line tools.")
}
console.log(`build-core: ${listen}`)
