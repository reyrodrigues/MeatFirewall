// What a model-supplied path may name. Pure checks; repo/tools.ts additionally
// resolves every path against the git tree of the PR's head commit.

const SECRET_DIRS = /(^|\/)(\.ssh|\.aws|\.gnupg|\.azure|\.kube|\.docker)(\/|$)/i
const SECRET_NAMES: RegExp[] = [
  /^\.env/i,
  /\.env$/i,
  /\.(pem|key|p8|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg|mobileprovision|tfvars|tfstate)(\.json|\.backup)?$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /^\.?(npmrc|netrc|pypirc|htpasswd|git-credentials|pgpass)$/i,
  // Data files only: `credentials.ts` is source code and stays readable.
  /^\.?(credentials|secrets?)([_-][\w-]+|\.[\w-]+(?=\.))*(\.(json|ya?ml|toml|ini|env|properties|xml|txt|enc))?$/i,
  /^(service[-_]?account|client[-_]secret)[\w.-]*\.json$/i,
]

export function isSecretPath(path: string): boolean {
  if (SECRET_DIRS.test(path)) return true
  const name = path.slice(path.lastIndexOf("/") + 1)
  return SECRET_NAMES.some((re) => re.test(name))
}

const isGitDir = (segment: string) => /^(\.git|git~\d+)[. ]*$/i.test(segment)

export type PathCheck = { ok: true; path: string } | { ok: false; reason: string }

/** Accepts a repo-relative path and returns it normalized (no "./" or doubled slashes). */
export function checkRepoPath(input: unknown): PathCheck {
  const no = (reason: string): PathCheck => ({ ok: false, reason })
  if (typeof input !== "string" || input.length === 0) return no("A path is required.")
  if (input.length > 1000) return no("The path is too long.")
  if (/[\u0000-\u001f\u007f]/.test(input)) return no("The path contains control characters.")
  if (input.startsWith("/") || input.startsWith("\\") || input.startsWith("~") || /^[a-zA-Z]:/.test(input))
    return no("Only paths relative to the repository root are allowed.")
  if (input.includes("\\")) return no("Use forward slashes.")
  const segments = input.split("/").filter((s) => s !== "" && s !== ".")
  if (segments.length === 0) return no("A path is required.")
  if (segments.includes("..")) return no("Paths may not leave the repository.")
  if (segments.some(isGitDir)) return no("The .git directory is not readable.")
  const path = segments.join("/")
  if (isSecretPath(path)) return no("This file may hold secrets and is not readable.")
  return { ok: true, path }
}
