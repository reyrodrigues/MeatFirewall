import type { Output } from "@meatfirewall/shared"
import { Badge, Checkbox } from "../../components"

export type SecretFinding = Output<"submit.plan">["secrets"][number]

export interface SecretsSectionProps {
  secrets: ReadonlyArray<SecretFinding>
  keepSecrets: ReadonlyArray<string>
  onToggleKeep: (secretId: string, keep: boolean) => void
  disabled?: boolean
}

/**
 * Displays secret scan findings (CONTRACT fd3ae9d, §5.5).
 * Every finding is redacted by default; the user must explicitly opt in per finding to keep it unredacted.
 */
export function SecretsSection({ secrets, keepSecrets, onToggleKeep, disabled = false }: SecretsSectionProps) {
  if (secrets.length === 0) return null

  const keptCount = secrets.filter((s) => keepSecrets.includes(s.id)).length

  return (
    <section className="mf-submit-section mf-submit-section--warn" aria-label="Secret scan findings">
      <div className="mf-submit-section__head">
        <span>
          {secrets.length} possible {secrets.length === 1 ? "secret" : "secrets"} found
        </span>
        {keptCount > 0 && <Badge variant="red">{keptCount} will be sent</Badge>}
      </div>
      <p className="mf-submit-section__desc">
        Sent as <code>[redacted]</code>, unless you tick it.
      </p>
      {secrets.map((finding) => {
        const kept = keepSecrets.includes(finding.id)
        return (
          <div key={finding.id} className="mf-secret-row">
            <div className="mf-secret-row__info">
              <div className="mf-secret-row__title">
                <span>{finding.kind}</span>
              </div>
              <div className="mf-secret-row__preview">
                {finding.where} · <code>{finding.preview}</code>
              </div>
            </div>
            <Checkbox
              checked={kept}
              disabled={disabled}
              label="Send as it is"
              onChange={(next) => onToggleKeep(finding.id, next)}
            />
          </div>
        )
      })}
    </section>
  )
}
