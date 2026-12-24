import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react"
import type { Connection, ModelInfo, ModelRef } from "@meatfirewall/shared"
import { Badge, NoticeBanner, SearchInput, SegmentedControl, cx } from "../components/index.ts"
import {
  connectionMonogram,
  filterModels,
  effortOptions,
  formatContextWindow,
  formatToolsCapability,
  groupModelsByConnection,
  isSameModelRef,
  modelRefFor,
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

/** What a model lacks, or what its host does not say. A question mark is "not known"; a line through is "no". */
function Capability({ of, label, unknown }: { of: "context" | "tools"; label: string; unknown: boolean }) {
  return (
    <span className="mf-mp-cap" role="img" aria-label={label} title={label}>
      <svg
        width="13"
        height="13"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {of === "context" ? (
          <path d="M6 3h9l4 4v14H6zM9.5 10h6M9.5 14h6M9.5 18h3" />
        ) : (
          <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94z" />
        )}
        {!unknown && <path d="M3 3l18 18" />}
      </svg>
      {unknown && <span aria-hidden="true">?</span>}
    </span>
  )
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

  /** Where the arrow keys went. Moving there does not choose it. */
  const [focusedKey, setFocusedKey] = useState<string | null>(null)
  const keyOf = (m: ModelInfo) => `${m.connectionId}:${m.id}`
  // The one row Tab reaches: where the arrows are, else the chosen one, else the first.
  const tabStop =
    flatModels.find((m) => keyOf(m) === focusedKey) ??
    flatModels.find((m) => isSameModelRef(value, { connectionId: m.connectionId, modelId: m.id })) ??
    flatModels[0]

  const selectModel = (model: ModelInfo) => {
    const keepEffort = isSameModelRef(value, { connectionId: model.connectionId, modelId: model.id }) ? value?.effort : undefined
    const next = modelRefFor(model, resolveEffort(model, keepEffort))
    onChange(next)
    onActivateModel?.(next)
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
      const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>("button.mf-mp-row")
      buttons?.[nextIndex]?.focus()
    }
  }

  // The levels open below the row, which for the last one in view is out of sight.
  const chosen = value ? `${value.connectionId}:${value.modelId}` : null
  useEffect(() => {
    listRef.current?.querySelector(".mf-mp-effort")?.scrollIntoView?.({ block: "nearest" })
  }, [chosen])

  let flatIdx = -1

  return (
    <div className={cx("mf-mp-list-wrap", className)}>
      <SearchInput value={query} onValueChange={setQuery} placeholder={searchPlaceholder} aria-label={searchPlaceholder} />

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
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) setFocusedKey(null)
        }}
        style={maxListHeight ? { maxHeight: `${maxListHeight}px` } : undefined}
      >
        {loading && flatModels.length === 0 ? (
          <div className="mf-mp-empty">Loading models…</div>
        ) : groups.length === 0 ? (
          <div className="mf-mp-empty">{query.trim() ? `No models match “${query.trim()}”.` : emptyMessage}</div>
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
                const tabIndex = model === tabStop ? 0 : -1

                return (
                  <div key={`${model.connectionId}:${model.id}`}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      tabIndex={tabIndex}
                      className={cx("mf-mp-row", selected && "is-selected")}
                      onClick={() => selectModel(model)}
                      onFocus={() => setFocusedKey(keyOf(model))}
                      onKeyDown={(e) => handleRowKeyDown(e, currentIdx)}
                    >
                      <span className="mf-mp-icon" aria-hidden="true">
                        {connectionMonogram(group.connectionName)}
                      </span>
                      <span className="mf-mp-info">
                        <span className="mf-mp-name">
                          <span>{model.name}</span>
                          {contextText === "Unknown" ? (
                            <Capability of="context" label="Context unknown" unknown />
                          ) : (
                            <Badge>{contextText} context</Badge>
                          )}
                          {/* Most models have tools, so only the others say anything. */}
                          {model.tools !== true && (
                            <Capability
                              of="tools"
                              label={toolsText === "Unknown" ? "Tools unknown" : toolsText}
                              unknown={model.tools === null}
                            />
                          )}
                        </span>
                        <span className="mf-mp-meta">{model.id}</span>
                      </span>
                      <span className="mf-mp-radio" aria-hidden="true" />
                    </button>

                    {selected && model.efforts.length > 0 && (
                      <div className="mf-mp-effort">
                        <span className="mf-mp-effort__label">Effort</span>
                        <SegmentedControl
                          aria-label={`Effort level for ${model.name}`}
                          value={resolveEffort(model, value?.effort) ?? ""}
                          options={effortOptions(model)}
                          onChange={(effort) => onChange(modelRefFor(model, effort))}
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
