import { type ReactNode } from "react"
import type { Connection, ModelInfo, ModelRef } from "@meatfirewall/shared"
import { useConnectionsAndModels } from "../bridge/hooks.ts"
import { Button, Popover, cx } from "../components/index.ts"
import { ModelListPicker } from "./ModelListPicker.tsx"
import { formatModelRefLabel } from "./modelUtils.ts"
import "./model-picker.css"

export interface ModelPickerPopoverProps {
  value: ModelRef | null
  /** What the model is for. */
  title?: string
  /** Offers to follow another setting instead; null is then that choice. */
  inherit?: { label: string; onChoose(): void }
  onChange: (next: ModelRef) => void
  /** Optional pre-loaded connections; when omitted, fetched via CoreClient. */
  connections?: readonly Connection[]
  /** Optional pre-loaded models; when omitted, fetched via CoreClient. */
  models?: readonly ModelInfo[]
  /** Controlled open state. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  placement?: "top" | "bottom"
  align?: "start" | "end"
  /** Optional button to jump to Settings → Models. */
  onManageConnections?: () => void
  /** Custom trigger renderer; defaults to a compact composer model button. */
  trigger?: (props: {
    label: string
    open: boolean
    toggle: () => void
    "aria-expanded": boolean
    "aria-controls": string
    "aria-haspopup": "dialog"
  }) => ReactNode
  className?: string
}

export function ModelPickerPopover({
  value,
  title = "Reviewer model",
  inherit,
  onChange,
  connections: providedConnections,
  models: providedModels,
  open,
  onOpenChange,
  placement = "top",
  align = "start",
  onManageConnections,
  trigger,
  className,
}: ModelPickerPopoverProps) {
  const shouldFetchConnections = providedConnections === undefined
  const shouldFetchModels = providedModels === undefined

  const fetched = useConnectionsAndModels({
    connections: shouldFetchConnections,
    models: shouldFetchModels,
    filterUnsaved: false,
  })

  const connections = providedConnections ?? fetched.connections
  const models = providedModels ?? fetched.models
  const errors = providedModels ? [] : fetched.modelErrors
  const loading = fetched.loading
  const refreshing = fetched.refreshing

  const label = !value && inherit ? inherit.label : formatModelRefLabel(value, models, connections)

  const handleRefresh = fetched.refreshAll

  return (
    <Popover
      open={open}
      onOpenChange={onOpenChange}
      placement={placement}
      align={align}
      aria-label={`Choose ${title.toLowerCase()}`}
      className={className}
      panelClassName="mf-mp-popover-panel"
      trigger={(triggerProps) =>
        trigger ? (
          trigger({ ...triggerProps, label })
        ) : (
          <button
            type="button"
            className="mf-mp-trigger"
            onClick={triggerProps.toggle}
            aria-expanded={triggerProps["aria-expanded"]}
            aria-controls={triggerProps["aria-controls"]}
            aria-haspopup={triggerProps["aria-haspopup"]}
            aria-label={`${title}: ${label}`}
          >
            <span className={`mf-mp-trigger__dot${value ? "" : " mf-mp-trigger__dot--empty"}`} aria-hidden="true" />
            <span>{label}</span>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
        )
      }
    >
      {({ close }) => (
        <>
          <div className="mf-mp-popover-head">
            <span className="mf-mp-popover-title">{title}</span>
            {shouldFetchModels && (
              <Button size="sm" variant="ghost" loading={refreshing} onClick={() => void handleRefresh()}>
                Refresh
              </Button>
            )}
          </div>

          {inherit && (
            <button
              type="button"
              className={cx("mf-mp-row mf-mp-inherit", !value && "is-selected")}
              aria-pressed={!value}
              onClick={() => {
                inherit.onChoose()
                close()
              }}
            >
              <span className="mf-mp-name">{inherit.label}</span>
              <span className="mf-mp-radio" aria-hidden="true" />
            </button>
          )}

          <ModelListPicker
            ariaLabel={`${title}s`}
            models={models}
            connections={connections}
            value={value}
            loading={loading}
            errors={errors}
            maxListHeight={280}
            emptyMessage="No models yet. Connect a host in Settings → Models."
            onChange={onChange}
            onActivateModel={(next) => {
              const selected = models.find((m) => m.connectionId === next.connectionId && m.id === next.modelId)
              // Keep popover open when the chosen model has effort levels so the user can adjust effort,
              // otherwise close immediately.
              if (!selected || selected.efforts.length === 0) {
                close()
              }
            }}
          />

          <div className="mf-mp-popover-foot">
            {onManageConnections ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  close()
                  onManageConnections()
                }}
              >
                Manage hosts…
              </Button>
            ) : (
              <span>
                {models.length} {models.length === 1 ? "model" : "models"}
              </span>
            )}
            <Button size="sm" variant="primary" onClick={close}>
              Done
            </Button>
          </div>
        </>
      )}
    </Popover>
  )
}
