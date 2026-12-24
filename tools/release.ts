/**
 * Builds, signs and notarizes MeatFirewall for Macs with Apple silicon, with what the updater needs, and adds
 * a Windows installer that was built on Windows. A build for Intel Macs can join the release later.
 * docs/releasing.md explains the one-time setup.
 *
 *   bun tools/release.ts                 # the Mac app, into dist-release/<version>
 *   bun tools/release.ts --windows <setup.exe>   # sign this installer for the updater too
 *   bun tools/release.ts windows <setup.exe>     # the same, once the Mac app is in dist-release/<version>
 *   bun tools/release.ts --draft         # and put it all in a draft release on GitHub
 *   bun tools/release.ts draft           # only that, with what is in dist-release/<version>
 *   bun tools/release.ts --arch x64      # the app for Intel Macs instead, best on one
 *   bun tools/release.ts intel           # add that one to the release on GitHub, draft or published
 *   bun tools/release.ts version 0.2.0   # set the version everywhere
 *   bun tools/release.ts key             # make the key that signs updates, once
 *
 * On GitHub (.github/workflows/release.yml) the Apple login comes from NOTARY_KEY_PATH, NOTARY_KEY_ID and NOTARY_ISSUER.
 *
 * For trying it out: --skip-notarize, --config <file> instead of release.conf.json, --key <file>,
 * --assets-url <url>, --out <folder>.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"

const root = resolve(import.meta.dir, "..")
const desktop = join(root, "apps/desktop")
const tauri = join(desktop, "src-tauri")
const PROFILE = "meatfirewall"
const REPO = "reyrodrigues/MeatFirewall"

/** `platform` is the updater's name for it. */
const MACS = {
  arm64: { triple: "aarch64-apple-darwin", platform: "darwin-aarch64", file: "aarch64" },
  x64: { triple: "x86_64-apple-darwin", platform: "darwin-x86_64", file: "x64" },
} as const
type Mac = (typeof MACS)[keyof typeof MACS]
const WINDOWS = "windows-x86_64"

function die(message: string): never {
  console.error(`release: ${message}`)
  process.exit(1)
}

const say = (message: string) => console.log(`release: ${message}`)

/** Runs a command and returns what it printed. `show` lets a long one report as it goes. */
async function run(cmd: string[], options: { cwd?: string; env?: Record<string, string>; show?: boolean } = {}): Promise<string> {
  const child = Bun.spawn(cmd, {
    cwd: options.cwd ?? root,
    env: { ...process.env, ...options.env },
    stdout: options.show ? "inherit" : "pipe",
    stderr: options.show ? "inherit" : "pipe",
  })
  const [out, err] = options.show
    ? ["", ""]
    : await Promise.all([new Response(child.stdout as ReadableStream).text(), new Response(child.stderr as ReadableStream).text()])
  // Only the program and its first word: an argument could be a secret.
  if ((await child.exited) !== 0) die(`${cmd.slice(0, 2).join(" ")} failed\n${(err || out).trim()}`)
  return out.trim()
}

const attempt = (cmd: string[]) => {
  const { exitCode, stdout } = Bun.spawnSync(cmd, { cwd: root, stderr: "ignore" })
  return exitCode === 0 ? stdout.toString().trim() : null
}

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    arch: { type: "string", default: "arm64" },
    draft: { type: "boolean", default: false },
    windows: { type: "string" },
    "skip-notarize": { type: "boolean", default: false },
    config: { type: "string", default: join(tauri, "release.conf.json") },
    key: { type: "string", default: join(homedir(), ".tauri/meatfirewall.key") },
    "assets-url": { type: "string" },
    out: { type: "string" },
  },
})

// ------------------------------------------------------------------ version

const VERSIONED = [
  "package.json",
  "apps/desktop/package.json",
  "packages/core/package.json",
  "packages/shared/package.json",
  "apps/desktop/src-tauri/tauri.conf.json",
]

async function setVersion(version: string | undefined) {
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) die("give a version such as 0.2.0")
  for (const file of VERSIONED) {
    const path = join(root, file)
    writeFileSync(path, readFileSync(path, "utf8").replace(/^(\s*"version": )"[^"]+"/m, `$1"${version}"`))
  }
  const cargo = join(tauri, "Cargo.toml")
  writeFileSync(cargo, readFileSync(cargo, "utf8").replace(/^version = "[^"]+"/m, `version = "${version}"`))
  await run(["cargo", "update", "--offline", "-p", "meatfirewall"], { cwd: tauri })
  say(`version ${version}. Commit and push it before releasing.`)
}

// ------------------------------------------------------------------ the key that signs updates

/** The private half stays in your home folder. The public half goes into the app, which accepts nothing else. */
async function makeKey() {
  const path = resolve(opt.config)
  const text = readFileSync(path, "utf8")
  const known = (JSON.parse(text) as { plugins: { updater: { pubkey: string } } }).plugins.updater.pubkey
  if (!existsSync(opt.key)) {
    if (known)
      die(`the app already trusts a key, and its private half is not at ${opt.key}. Put it there: apps that are installed accept no other.`)
    mkdirSync(dirname(opt.key), { recursive: true })
    await run([process.execPath, "run", "tauri", "signer", "generate", "--ci", "-w", resolve(opt.key)], { cwd: desktop })
  }
  const publicKey = readFileSync(`${opt.key}.pub`, "utf8").trim()
  if (known && known !== publicKey) die(`the app trusts another key than ${opt.key}.pub`)
  writeFileSync(path, text.replace(/"pubkey": "[^"]*"/, `"pubkey": "${publicKey}"`))
  say(`the app now trusts ${opt.key}. Keep a copy of that file somewhere safe, and commit ${basename(path)}.`)
}

// ------------------------------------------------------------------ release

/** The Apple login: the one stored on this Mac, or a key file on GitHub's. */
function login(): string[] {
  const { NOTARY_KEY_PATH: key, NOTARY_KEY_ID: id, NOTARY_ISSUER: issuer } = process.env
  if (!key) return ["--keychain-profile", PROFILE]
  return id && issuer
    ? ["--key", key, "--key-id", id, "--issuer", issuer]
    : die("NOTARY_KEY_PATH also needs NOTARY_KEY_ID and NOTARY_ISSUER")
}

async function notarize(file: string) {
  const answer = JSON.parse(await run(["xcrun", "notarytool", "submit", file, "--wait", "--output-format", "json", ...login()])) as {
    id: string
    status: string
  }
  if (answer.status === "Accepted") return
  die(`Apple did not accept ${basename(file)} (${answer.status})\n${attempt(["xcrun", "notarytool", "log", answer.id, ...login()]) ?? ""}`)
}

const baseConfig = () => JSON.parse(readFileSync(join(tauri, "tauri.conf.json"), "utf8")) as { version: string; productName: string }
const macNames = (product: string, version: string, mac: Mac) =>
  ["dmg", "app.tar.gz"].map((end) => `${product}_${version}_${mac.file}.${end}`)

/** Tauri's own name for it. */
const setupName = (product: string, version: string) => `${product}_${version}_x64-setup.exe`

/** A release is built from a commit that everyone can see, and a version is used once. */
async function checkDraft(version: string) {
  if (attempt(["git", "status", "--porcelain"])) die("commit your changes first: a release is built from a commit")
  await run(["git", "fetch", "origin", "main"])
  if (attempt(["git", "merge-base", "--is-ancestor", "HEAD", "origin/main"]) === null) die("push this commit to main first")
  if (attempt(["gh", "release", "view", `v${version}`, "--repo", REPO]) !== null)
    die(`v${version} exists already. Set a new version: bun tools/release.ts version <x.y.z>`)
}

/** The updater's signature. Apple's and Microsoft's are something else. */
async function sign(file: string, version: string) {
  const env = {
    TAURI_SIGNING_PRIVATE_KEY_PATH: resolve(opt.key),
    TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? "",
  }
  await run([process.execPath, "run", "tauri", "signer", "sign", "--app-version", version, file], { cwd: desktop, env })
  const signature = readFileSync(`${file}.sig`, "utf8").trim()
  rmSync(`${file}.sig`)
  return { signature, url: `${opt["assets-url"] ?? `https://github.com/${REPO}/releases/download/v${version}`}/${basename(file)}` }
}

async function signWindows(setup: string, out: string, version: string) {
  const copy = join(out, basename(setup))
  if (copy !== setup) cpSync(setup, copy)
  return sign(copy, version)
}

/** Adds the installer to a release whose Mac app is done, so neither build waits for the other. */
async function addWindows(given: string | undefined, out: string) {
  const { version, productName } = baseConfig()
  const setup = resolve(given ?? "")
  if (!given || !existsSync(setup) || basename(setup) !== setupName(productName, version)) die(`give ${setupName(productName, version)}`)
  if (!existsSync(opt.key)) die(`the updater's private key is not at ${opt.key}. See docs/releasing.md, step 3.`)
  const path = join(out, "latest.json")
  if (!existsSync(path)) die(`${path} is missing: build the Mac app first`)
  const latest = JSON.parse(readFileSync(path, "utf8")) as { version: string; platforms: Record<string, unknown> }
  if (latest.version !== version) die("latest.json is for another version")
  latest.platforms[WINDOWS] = await signWindows(setup, out, version)
  writeFileSync(path, `${JSON.stringify(latest, null, 2)}\n`)
  say(`${basename(setup)} is signed for the updater`)
}

async function draft(out: string) {
  const { version, productName } = baseConfig()
  await checkDraft(version)
  const files = [...macNames(productName, version, MACS.arm64), setupName(productName, version), "latest.json"].map((f) => join(out, f))
  for (const file of files) if (!existsSync(file)) die(`${file} is missing`)
  const latest = JSON.parse(readFileSync(join(out, "latest.json"), "utf8")) as { version: string; platforms: Record<string, unknown> }
  if (latest.version !== version) die("latest.json is for another version")
  for (const platform of [MACS.arm64.platform, WINDOWS]) if (!latest.platforms[platform]) die(`latest.json has nothing for ${platform}`)
  const link = await run([
    "gh",
    "release",
    "create",
    `v${version}`,
    "--repo",
    REPO,
    "--draft",
    "--generate-notes",
    "--title",
    `${productName} ${version}`,
    "--target",
    attempt(["git", "rev-parse", "HEAD"])!,
    ...files,
  ])
  say(`draft: ${link}\nInstalled apps see it once you publish it there.`)
}

/** Adds the Intel app to a release that did not wait for it. It may be published by now. */
async function addIntel(out: string) {
  const { version, productName } = baseConfig()
  const { platform } = MACS.x64
  type Latest = { version: string; platforms: Record<string, unknown> }
  const read = (path: string) => (existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Latest) : die(`${path} is missing`))
  const files = macNames(productName, version, MACS.x64).map((f) => join(out, f))
  for (const file of files) if (!existsSync(file)) die(`${file} is missing`)
  const built = read(join(out, "latest.json"))
  if (built.version !== version || !built.platforms[platform]) die(`latest.json has nothing for ${platform} ${version}`)

  const tag = `v${version}`
  const { targetCommitish } = JSON.parse(await run(["gh", "release", "view", tag, "--repo", REPO, "--json", "targetCommitish"])) as {
    targetCommitish: string
  }
  if (targetCommitish !== attempt(["git", "rev-parse", "HEAD"])) die(`${tag} is from another commit`)
  const work = mkdtempSync(join(tmpdir(), "mf-intel-"))
  try {
    await run(["gh", "release", "download", tag, "--repo", REPO, "--pattern", "latest.json", "--dir", work])
    const path = join(work, "latest.json")
    const latest = read(path)
    if (latest.version !== version) die("the release's latest.json is for another version")
    latest.platforms[platform] = built.platforms[platform]
    writeFileSync(path, `${JSON.stringify(latest, null, 2)}\n`)
    // latest.json last: installed apps must not be sent to a file that is not there yet.
    await run(["gh", "release", "upload", tag, "--repo", REPO, "--clobber", ...files])
    await run(["gh", "release", "upload", tag, "--repo", REPO, "--clobber", path])
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  say(`the Intel app is in ${tag}`)
}

async function release() {
  const mac: Mac = Object.hasOwn(MACS, opt.arch) ? MACS[opt.arch as keyof typeof MACS] : die("--arch is arm64 or x64")
  const configPath = resolve(opt.config)
  const config = JSON.parse(readFileSync(configPath, "utf8")) as {
    version?: string
    productName?: string
    plugins: { updater: { pubkey: string } }
  }
  const base = baseConfig()
  const version = config.version ?? base.version
  const product = config.productName ?? base.productName
  const notarizing = !opt["skip-notarize"]
  const setup = opt.windows && resolve(opt.windows)
  if (setup && (!existsSync(setup) || basename(setup) !== setupName(product, version)))
    die(`--windows needs ${setupName(product, version)}`)

  // Everything that can be missing, before the long part.
  if (!config.plugins.updater.pubkey) die("there is no key for signing updates yet. Run: bun tools/release.ts key")
  if (!existsSync(opt.key)) die(`the updater's private key is not at ${opt.key}. See docs/releasing.md, step 3.`)
  const identity =
    attempt(["security", "find-identity", "-v", "-p", "codesigning"])?.match(/"(Developer ID Application: [^"]+)"/)?.[1] ??
    die("no Developer ID Application certificate in the keychain")
  if (notarizing && attempt(["xcrun", "notarytool", "history", ...login()]) === null)
    die(`the Apple login is not there or does not work. See docs/releasing.md, step 2.`)
  if (opt.draft) {
    if (mac !== MACS.arm64 || !notarizing || !setup || configPath !== join(tauri, "release.conf.json"))
      die("a draft needs the Mac app for Apple silicon, notarized, and Windows, with the real config")
    await checkDraft(version)
  }

  const out = resolve(opt.out ?? join(root, "dist-release", version))
  mkdirSync(out, { recursive: true })
  const work = mkdtempSync(join(tmpdir(), "mf-release-"))

  try {
    say(`building ${version} for ${mac.triple}`)
    await run([process.execPath, "run", "tauri", "build", "--target", mac.triple, "--bundles", "app", "--config", configPath], {
      cwd: desktop,
      env: { APPLE_SIGNING_IDENTITY: identity },
      show: true,
    })
    const app = join(tauri, "target", mac.triple, "release/bundle/macos", `${product}.app`)
    await run(["codesign", "--verify", "--deep", "--strict", app])

    const name = `${product}_${version}_${mac.file}`
    if (notarizing) {
      const zip = join(work, `${name}.zip`)
      await run(["ditto", "-c", "-k", "--keepParent", app, zip])
      say("waiting for Apple")
      await notarize(zip)
      await run(["xcrun", "stapler", "staple", app])
    }

    const archive = join(out, `${name}.app.tar.gz`)
    // Without COPYFILE_DISABLE, tar adds ._ files that would break the app's signature.
    await run(["tar", "-czf", archive, "-C", resolve(app, ".."), basename(app)], { env: { COPYFILE_DISABLE: "1" } })
    const platforms: Record<string, { signature: string; url: string }> = { [mac.platform]: await sign(archive, version) }

    const disk = join(work, name)
    mkdirSync(disk)
    await run(["ditto", app, join(disk, basename(app))])
    symlinkSync("/Applications", join(disk, "Applications"))
    const dmg = join(out, `${name}.dmg`)
    await run(["hdiutil", "create", "-volname", product, "-srcfolder", disk, "-fs", "HFS+", "-format", "UDZO", "-ov", dmg])
    await run(["codesign", "--sign", identity, "--timestamp", dmg])
    if (notarizing) {
      await notarize(dmg)
      await run(["xcrun", "stapler", "staple", dmg])
      await run(["spctl", "--assess", "--type", "open", "--context", "context:primary-signature", dmg])
    }
    say(`${basename(dmg)} (${(statSync(dmg).size / 1e6).toFixed(0)} MB)`)

    if (setup) platforms[WINDOWS] = await signWindows(setup, out, version)
    writeFileSync(join(out, "latest.json"), `${JSON.stringify({ version, pub_date: new Date().toISOString(), platforms }, null, 2)}\n`)
    say(`everything is in ${out}`)

    if (opt.draft) await draft(out)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

const [command] = positionals
if (command === "version") await setVersion(positionals[1])
else if (command === "key") await makeKey()
else if (command === "windows") await addWindows(positionals[1], resolve(opt.out ?? join(root, "dist-release", baseConfig().version)))
else if (command === "draft") await draft(resolve(opt.out ?? join(root, "dist-release", baseConfig().version)))
else if (command === "intel") await addIntel(resolve(opt.out ?? join(root, "dist-release", baseConfig().version)))
else if (command) die(`unknown command ${command}`)
else await release()
