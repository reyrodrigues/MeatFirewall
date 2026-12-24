import type { Output } from "@meatfirewall/shared"
import { useToolsStatus } from "../bridge/hooks.ts"
import { Badge, Button, ErrorBanner, NoticeBanner } from "../components/index.ts"

type Tool = Output<"tools.status">["tools"][number]

/** One host. With the other connected, it is an offer and not a problem. */
function Host({
  name,
  signIn,
  tool,
  logins,
  optional,
}: {
  name: "GitHub" | "GitLab"
  signIn: string
  tool: Tool | undefined
  logins: string[]
  optional: boolean
}) {
  const connected = Boolean(tool?.ok && logins.length)
  return (
    <section className="block" aria-label={name}>
      <div className="block-head">
        <h3>{name}</h3>
        {!tool ? (
          <Badge>Checking…</Badge>
        ) : connected ? (
          <Badge variant="green">Signed in as {logins.join(" and ")}</Badge>
        ) : (
          <Badge variant={optional ? undefined : "red"}>{tool.path ? "Signed out" : "Not set up"}</Badge>
        )}
      </div>

      {tool?.path && (
        <div className="settings-item-card__meta">
          <code>{tool.path}</code>
          {tool.version && <span>{tool.version}</span>}
        </div>
      )}

      {tool && !connected && (
        <NoticeBanner
          variant={optional ? "info" : "warn"}
          title={tool.path ? `Sign in to ${name}` : optional ? `Use ${name} too` : `${name} CLI not found`}
        >
          {tool.path ? (
            <>
              Run <code>{signIn}</code> in a terminal, then press <b>Check again</b>.
            </>
          ) : (
            <>
              Install <code>{tool.name}</code>, or set its path in General, and run <code>{signIn}</code>. Then press <b>Check again</b>.
            </>
          )}
          {name === "GitLab" && (
            <>
              {" "}
              For your company's own GitLab, add <code>--hostname</code> and its address.
            </>
          )}
          {tool.path && tool.detail && <> It reported: {tool.detail}</>}
        </NoticeBanner>
      )}
    </section>
  )
}

export function AccountSettings() {
  const tools = useToolsStatus()
  const toolOf = (name: Tool["name"]) => tools.data?.tools.find((t) => t.name === name)
  const gh = tools.data?.ghLogin ? [`@${tools.data.ghLogin}`] : []
  const glab = (tools.data?.gitlabLogins ?? [])
    .filter((l) => l.login)
    .map((l) => (l.host === "gitlab.com" ? `@${l.login}` : `@${l.login} on ${l.host}`))
  const error = tools.recheckError ?? tools.queryError

  return (
    <section className="settings-section" aria-label="GitHub and GitLab settings">
      <div className="page-head">
        <h1>GitHub & GitLab</h1>
        <p>Uses their command line tools and your own sign-in. Never asks for a token. One of the two is enough.</p>
      </div>

      {error && (
        <ErrorBanner title="Could not check the sign-in" message={error.message} code={error.code} onRetry={() => void tools.recheck()} />
      )}

      <Host name="GitHub" signIn="gh auth login" tool={toolOf("gh")} logins={gh} optional={glab.length > 0} />
      <Host name="GitLab" signIn="glab auth login" tool={toolOf("glab")} logins={glab} optional={gh.length > 0} />
      <Button variant="secondary" size="sm" loading={tools.rechecking} onClick={() => void tools.recheck()}>
        Check again
      </Button>
    </section>
  )
}
