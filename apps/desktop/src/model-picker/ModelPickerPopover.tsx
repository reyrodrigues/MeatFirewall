import { useCallback, useState, type ReactNode } from "react"
import type { Connection, ModelInfo, ModelRef } from "@meatfirewall/shared"
import { useCore, useEvent, useQuery } from "../bridge/index.tsx"
import { Button, Popover } from "../components/index.ts"
import { ModelListPicker } from "./ModelListPicker.tsx"
import { formatModelRefLabel } from "./modelUtils.ts"
import "./model-picker.css"

export interface ModelPickerPopoverProps {
  value: ModelRef | null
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
  const client = useCore()
  const shouldFetchConnections = providedConnections === undefined
  const shouldFetchModels = providedModels === undefined

  const connQuery = useQuery("connections.list", {}, { enabled: shouldFetchConnections })
  const modelsQuery = useQuery("models.list", {}, { enabled: shouldFetchModels })
  const [refreshing, setRefreshing] = useState(false)

  useEvent("models.changed", () => {
    if (shouldFetchConnections) void connQuery.refetch()
    if (shouldFetchModels) void modelsQuery.refetch()
  })

  const connections = providedConnections ?? connQuery.data?.connections ?? []
  const models = providedModels ?? modelsQuery.data?.models ?? []
  const errors = providedModels ? [] : (modelsQuery.data?.errors ?? [])
  const loading = (shouldFetchConnections && connQuery.loading) || (shouldFetchModels && modelsQuery.loading)

  const label = formatModelRefLabel(value, models, connections)

  const handleRefresh = useCallback(async () => {
    setRefreshing(true)
    try {
      await client.call("models.list", { refresh: true })
      await modelsQuery.refetch()
    } finally {
      setRefreshing(false)
    }
  }, [client, modelsQuery])

  return (
    <Popover
      open={open}
      onOpenChange={onOpenChange}
      placement={placement}
      align={align}
      aria-label="Choose reviewer model"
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
            aria-label={`Reviewer model: ${label}`}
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
            <span className="mf-mp-popover-title">Reviewer model</span>
            {shouldFetchModels && (
              <Button size="sm" variant="ghost" loading={refreshing} onClick={() => void handleRefresh()}>
                Refresh
              </Button>
            )}
          </div>

          <ModelListPicker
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
                Manage connections…
              </Button>
            ) : (
              <span>{models.length} {models.length === 1 ? "model" : "models"}</span>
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
