import { useToolsStatus } from "../bridge/hooks.ts"
import { Badge, Button, ErrorBanner, NoticeBanner } from "../components/index.ts"

export function AccountSettings() {
  const tools = useToolsStatus()

  const ghTool = tools.data?.tools.find((t) => t.name === "gh")
  const ghLogin = tools.data?.ghLogin ?? null

  const error = tools.recheckError ?? tools.queryError

  return (
    <section className="settings-section" aria-label="GitHub settings">
      <div className="page-head">
        <h1>GitHub</h1>
        <p>Uses the GitHub CLI and your own sign-in. Never asks for a token.</p>
      </div>

      {error && (
        <ErrorBanner title="Could not check GitHub" message={error.message} code={error.code} onRetry={() => void tools.recheck()} />
      )}

      <div className="block">
        <div className="block-head">
          <h3>GitHub CLI</h3>
          {ghTool ? (
            ghTool.ok && ghLogin ? (
              <Badge variant="green">Signed in as @{ghLogin}</Badge>
            ) : (
              <Badge variant="red">{ghTool.path ? "Signed out" : "Not found"}</Badge>
            )
          ) : (
            <Badge>Checking…</Badge>
          )}
          <span className="spacer" />
          <Button variant="secondary" size="sm" loading={tools.rechecking} onClick={() => void tools.recheck()}>
            Check again
          </Button>
        </div>

        {ghTool?.path && (
          <div className="settings-item-card__meta">
            <code>{ghTool.path}</code>
            {ghTool.version && <span>{ghTool.version}</span>}
          </div>
        )}

        {ghTool && (!ghTool.ok || !ghLogin) && (
          <NoticeBanner variant="warn" title={ghTool.path ? "Sign in to GitHub" : "GitHub CLI not found"}>
            {ghTool.path ? (
              <>
                Run <code>gh auth login</code> in a terminal, then press <b>Check again</b>.
              </>
            ) : (
              <>
                Install it, or set its path in General, then press <b>Check again</b>.
              </>
            )}
            {ghTool.detail && <> It reported: {ghTool.detail}</>}
          </NoticeBanner>
        )}
      </div>
    </section>
  )
}
