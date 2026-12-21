import { useId, useState, type KeyboardEvent, type ReactNode } from "react"
import { cx } from "./cx"

export interface TabItem {
  id: string
  label: ReactNode
  badge?: ReactNode
  disabled?: boolean
  content?: ReactNode
}

export interface TabsProps {
  items: ReadonlyArray<TabItem>
  activeId?: string
  defaultActiveId?: string
  onChange?: (id: string) => void
  "aria-label": string
  className?: string
}

export function Tabs({
  items,
  activeId: controlledId,
  defaultActiveId,
  onChange,
  "aria-label": ariaLabel,
  className,
}: TabsProps) {
  const baseId = useId()
  const [uncontrolledId, setUncontrolledId] = useState(defaultActiveId ?? items[0]?.id ?? "")
  const activeId = controlledId ?? uncontrolledId

  const select = (id: string) => {
    if (controlledId === undefined) setUncontrolledId(id)
    onChange?.(id)
  }

  const enabled = items.filter((i) => !i.disabled)

  const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>, currentId: string) => {
    const idx = enabled.findIndex((i) => i.id === currentId)
    if (idx === -1) return

    let nextIdx = -1
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % enabled.length
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + enabled.length) % enabled.length
    else if (e.key === "Home") nextIdx = 0
    else if (e.key === "End") nextIdx = enabled.length - 1

    if (nextIdx !== -1) {
      e.preventDefault()
      const next = enabled[nextIdx]
      if (next) {
        select(next.id)
        const el = document.getElementById(`${baseId}-tab-${next.id}`)
        el?.focus()
      }
    }
  }

  const activeItem = items.find((i) => i.id === activeId)

  return (
    <div className={cx("mf-tabs", className)}>
      <div role="tablist" aria-label={ariaLabel} className="mf-tablist">
        {items.map((item) => {
          const isActive = item.id === activeId
          return (
            <button
              key={item.id}
              id={`${baseId}-tab-${item.id}`}
              type="button"
              role="tab"
              aria-selected={isActive}
              aria-controls={item.content !== undefined ? `${baseId}-panel-${item.id}` : undefined}
              tabIndex={isActive ? 0 : -1}
              disabled={item.disabled}
              className={cx("mf-tab", isActive && "is-active")}
              onClick={() => select(item.id)}
              onKeyDown={(e) => handleKeyDown(e, item.id)}
            >
              <span>{item.label}</span>
              {item.badge}
            </button>
          )
        })}
      </div>
      {activeItem && activeItem.content !== undefined && (
        <div
          id={`${baseId}-panel-${activeItem.id}`}
          role="tabpanel"
          aria-labelledby={`${baseId}-tab-${activeItem.id}`}
        >
          {activeItem.content}
        </div>
      )}
    </div>
  )
}

export interface SidebarNavItem {
  id: string
  label: ReactNode
  icon?: ReactNode
  badge?: ReactNode
  disabled?: boolean
}

export interface SidebarNavProps {
  title?: ReactNode
  items: ReadonlyArray<SidebarNavItem>
  activeId: string
  onSelect: (id: string) => void
  footer?: ReactNode
  "aria-label"?: string
  className?: string
}

export function SidebarNav({
  title,
  items,
  activeId,
  onSelect,
  footer,
  "aria-label": ariaLabel = "Section navigation",
  className,
}: SidebarNavProps) {
  return (
    <nav aria-label={ariaLabel} className={cx("mf-sidebar-nav", className)}>
      {title && <div className="mf-sidebar-nav__title">{title}</div>}
      {items.map((item) => {
        const active = item.id === activeId
        return (
          <button
            key={item.id}
            type="button"
            disabled={item.disabled}
            aria-current={active ? "page" : undefined}
            className={cx("mf-sidebar-nav__item", active && "is-active")}
            onClick={() => onSelect(item.id)}
          >
            {item.icon}
            <span style={{ flex: 1 }}>{item.label}</span>
            {item.badge}
          </button>
        )
      })}
      {footer && <div className="mf-sidebar-nav__footer">{footer}</div>}
    </nav>
  )
}
