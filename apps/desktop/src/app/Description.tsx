/** What the pull request's author wrote about it, opened from its title. */
import type { PRView } from "@meatfirewall/shared"
import { Button, MarkdownView, Modal } from "../components/index.ts"

export function Description({
  view,
  host,
  open,
  onClose,
  onOpenExternalUrl,
}: {
  view: PRView | undefined
  host: string
  open: boolean
  onClose(): void
  onOpenExternalUrl(url: string): void
}) {
  const details = view?.details
  if (!view || !details) return null
  // Templates leave their instructions behind in comments, which GitHub does not show either.
  const body = details.body.replace(/<!--[\s\S]*?-->/g, "").trim()
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="wide"
      title={details.title}
      description={`${view.pr.repo} #${view.pr.number} by @${details.author}, ${details.headRef} into ${details.baseRef}`}
      footer={<Button onClick={() => onOpenExternalUrl(view.pr.url)}>Open on {host}</Button>}
    >
      <div className="app-description" role="region" aria-label="Description" tabIndex={0}>
        {body ? (
          <MarkdownView content={body} onOpenExternalUrl={onOpenExternalUrl} />
        ) : (
          <p className="mf-muted-note">The author wrote no description.</p>
        )}
      </div>
    </Modal>
  )
}
