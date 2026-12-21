import { useMemo, useRef, useState, type KeyboardEvent } from "react"
import type { Connection, ModelInfo, ModelRef } from "@meatfirewall/shared"
import { Badge, NoticeBanner, SearchInput, SegmentedControl, cx } from "../components/index.ts"
import {
  connectionMonogram,
  filterModels,
  formatContextWindow,
  formatEffortLabel,
  formatToolsCapability,
  groupModelsByConnection,
  isSameModelRef,
  resolveEffort,
} from "./modelUtils.ts"
import "./model-picker.css"

export interface ModelListError {
  connectionId: string
  message: string
}

export interface ModelListPickerProps {
  models: readonly ModelInfo[]
  connections: readonly Connection[]
  value: ModelRef | null
  onChange: (next: ModelRef) => void
  /** Optional callback invoked when a model row is explicitly activated (click/Enter). */
  onActivateModel?: (next: ModelRef) => void
  errors?: readonly ModelListError[]
  loading?: boolean
  searchPlaceholder?: string
  emptyMessage?: string
  ariaLabel?: string
  className?: string
  maxListHeight?: number
}

export function ModelListPicker({
  models,
  connections,
  value,
  onChange,
  onActivateModel,
  errors = [],
  loading = false,
  searchPlaceholder = "Search models or hosts…",
  emptyMessage = "No models available.",
  ariaLabel = "Reviewer models",
  className,
  maxListHeight,
}: ModelListPickerProps) {
  const [query, setQuery] = useState("")
  const listRef = useRef<HTMLDivElement>(null)

  const filtered = useMemo(() => filterModels(models, connections, query), [models, connections, query])
  const groups = useMemo(() => groupModelsByConnection(filtered, connections), [filtered, connections])
  const flatModels = useMemo(() => groups.flatMap((g) => g.models), [groups])

  const connMap = useMemo(() => new Map(connections.map((c) => [c.id, c])), [connections])

  const selectModel = (model: ModelInfo, activate = false) => {
    const keepEffort = isSameModelRef(value, { connectionId: model.connectionId, modelId: model.id })
      ? value?.effort
      : undefined
    const next: ModelRef = {
      connectionId: model.connectionId,
      modelId: model.id,
      effort: resolveEffort(model, keepEffort),
    }
    onChange(next)
    if (activate) onActivateModel?.(next)
  }

  const handleRowKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (flatModels.length === 0) return
    let nextIndex = -1
    if (e.key === "ArrowDown") nextIndex = (index + 1) % flatModels.length
    else if (e.key === "ArrowUp") nextIndex = (index - 1 + flatModels.length) % flatModels.length
    else if (e.key === "Home") nextIndex = 0
    else if (e.key === "End") nextIndex = flatModels.length - 1

    if (nextIndex !== -1) {
      e.preventDefault()
      const target = flatModels[nextIndex]
      if (target) {
        selectModel(target, false)
        const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>('button[role="radio"]')
        buttons?.[nextIndex]?.focus()
      }
    }
  }

  let flatIdx = -1

  return (
    <div className={cx("mf-mp-list-wrap", className)}>
      <SearchInput
        value={query}
        onValueChange={setQuery}
        placeholder={searchPlaceholder}
        aria-label={searchPlaceholder}
      />

      {errors.length > 0 && (
        <div className="mf-mp-errors">
          {errors.map((err) => {
            const name = connMap.get(err.connectionId)?.name ?? err.connectionId
            return (
              <NoticeBanner key={`${err.connectionId}:${err.message}`} variant="warn" title={name}>
                {err.message}
              </NoticeBanner>
            )
          })}
        </div>
      )}

      <div
        ref={listRef}
        role="radiogroup"
        aria-label={ariaLabel}
        className="mf-mp-scroll"
        style={maxListHeight ? { maxHeight: `${maxListHeight}px` } : undefined}
      >
        {loading && flatModels.length === 0 ? (
          <div className="mf-mp-empty">Loading models…</div>
        ) : groups.length === 0 ? (
          <div className="mf-mp-empty">
            {query.trim() ? `No models match “${query.trim()}”.` : emptyMessage}
          </div>
        ) : (
          groups.map((group) => (
            <div key={group.connectionId}>
              <div className="mf-mp-group-label">{group.connectionName}</div>
              {group.models.map((model) => {
                flatIdx += 1
                const currentIdx = flatIdx
                const selected = isSameModelRef(value, { connectionId: model.connectionId, modelId: model.id })
                const contextText = formatContextWindow(model.contextWindow)
                const toolsText = formatToolsCapability(model.tools)
                const activeEffort = selected ? resolveEffort(model, value?.effort) : undefined
                const tabIndex = selected || (value === null && currentIdx === 0) ? 0 : -1

                return (
                  <div key={`${model.connectionId}:${model.id}`}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      tabIndex={tabIndex}
                      className={cx("mf-mp-row", selected && "is-selected")}
                      onClick={() => selectModel(model, true)}
                      onKeyDown={(e) => handleRowKeyDown(e, currentIdx)}
                    >
                      <span className="mf-mp-icon" aria-hidden="true">
                        {connectionMonogram(group.connectionName)}
                      </span>
                      <span className="mf-mp-info">
                        <span className="mf-mp-name">
                          <span>{model.name}</span>
                          {model.efforts.length > 0 && <Badge variant="blue">Effort</Badge>}
                          <Badge>{contextText === "Unknown" ? "Context: Unknown" : `${contextText} ctx`}</Badge>
                          <Badge>{toolsText === "Unknown" ? "Tools: Unknown" : toolsText}</Badge>
                        </span>
                        <span className="mf-mp-meta">{model.id}</span>
                      </span>
                      <span className="mf-mp-radio" aria-hidden="true" />
                    </button>

                    {selected && model.efforts.length > 0 && activeEffort && (
                      <div className="mf-mp-effort">
                        <span className="mf-mp-effort__label">Effort</span>
                        <SegmentedControl
                          aria-label={`Effort level for ${model.name}`}
                          value={activeEffort}
                          options={model.efforts.map((level) => ({
                            value: level,
                            label: formatEffortLabel(level),
                          }))}
                          onChange={(nextEffort) =>
                            onChange({
                              connectionId: model.connectionId,
                              modelId: model.id,
                              effort: nextEffort,
                            })
                          }
                        />
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          ))
        )}
      </div>
    </div>
  )
}
