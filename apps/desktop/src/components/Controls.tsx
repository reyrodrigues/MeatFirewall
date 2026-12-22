import { useEffect, useId, useRef, type ReactNode } from "react"
import { cx } from "./cx"

export interface CheckboxProps {
  checked: boolean
  onChange: (checked: boolean) => void
  label: ReactNode
  description?: ReactNode
  card?: boolean
  disabled?: boolean
  id?: string
  className?: string
}

export function Checkbox({
  checked,
  onChange,
  label,
  description,
  card = false,
  disabled = false,
  id: providedId,
  className,
}: CheckboxProps) {
  const generatedId = useId()
  const id = providedId ?? generatedId

  return (
    <label
      htmlFor={id}
      className={cx(
        "mf-checkbox",
        card && "mf-checkbox--card",
        checked && "is-checked",
        disabled && "mf-checkbox--disabled",
        className,
      )}
    >
      <input
        id={id}
        type="checkbox"
        className="mf-checkbox__input"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="mf-checkbox__text">
        <span className="mf-checkbox__label">{label}</span>
        {description && <span className="mf-checkbox__desc">{description}</span>}
      </span>
    </label>
  )
}

export interface ToggleProps {
  checked: boolean
  onChange: (checked: boolean) => void
  "aria-label"?: string
  "aria-labelledby"?: string
  disabled?: boolean
  id?: string
  className?: string
}

export function Toggle({
  checked,
  onChange,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  disabled = false,
  id,
  className,
}: ToggleProps) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      disabled={disabled}
      className={cx("mf-switch", checked && "is-on", className)}
      onClick={() => onChange(!checked)}
    />
  )
}

export interface RadioOption<T extends string = string> {
  value: T
  title: ReactNode
  description?: ReactNode
  disabled?: boolean
}

export interface RadioGroupProps<T extends string = string> {
  name?: string
  options: ReadonlyArray<RadioOption<T>>
  value: T
  onChange: (value: T) => void
  "aria-label": string
  disabled?: boolean
  className?: string
}

export function RadioGroup<T extends string = string>({
  name: providedName,
  options,
  value,
  onChange,
  "aria-label": ariaLabel,
  disabled = false,
  className,
}: RadioGroupProps<T>) {
  const generatedName = useId()
  const name = providedName ?? generatedName

  return (
    <div role="radiogroup" aria-label={ariaLabel} className={cx("mf-radio-group", className)}>
      {options.map((opt) => {
        const selected = opt.value === value
        const isDisabled = disabled || Boolean(opt.disabled)
        return (
          <label
            key={opt.value}
            className={cx(
              "mf-radio-row",
              selected && "is-selected",
              isDisabled && "mf-radio-row--disabled",
            )}
          >
            <input
              type="radio"
              name={name}
              value={opt.value}
              checked={selected}
              disabled={isDisabled}
              className="mf-radio__input"
              onChange={() => onChange(opt.value)}
            />
            <div>
              <div className="mf-radio__title">{opt.title}</div>
              {opt.description && <div className="mf-radio__desc">{opt.description}</div>}
            </div>
          </label>
        )
      })}
    </div>
  )
}

export interface StepperProps {
  value: number
  onChange: (value: number) => void
  min?: number
  max?: number
  step?: number
  "aria-label": string
  disabled?: boolean
  formatValue?: (value: number) => string
  className?: string
}

export function Stepper({
  value,
  onChange,
  min = Number.NEGATIVE_INFINITY,
  max = Number.POSITIVE_INFINITY,
  step = 1,
  "aria-label": ariaLabel,
  disabled = false,
  formatValue,
  className,
}: StepperProps) {
  const canDec = !disabled && value - step >= min
  const canInc = !disabled && value + step <= max

  return (
    <div role="group" aria-label={ariaLabel} className={cx("mf-stepper", className)}>
      <button
        type="button"
        className="mf-stepper__btn"
        aria-label={`Decrease ${ariaLabel}`}
        disabled={!canDec}
        onClick={() => onChange(Math.max(min, value - step))}
      >
        {"\u2212"}
      </button>
      <span className="mf-stepper__val" aria-live="polite">
        {formatValue ? formatValue(value) : String(value)}
      </span>
      <button
        type="button"
        className="mf-stepper__btn"
        aria-label={`Increase ${ariaLabel}`}
        disabled={!canInc}
        onClick={() => onChange(Math.min(max, value + step))}
      >
        +
      </button>
    </div>
  )
}

export interface DisclosureProps {
  summary: ReactNode
  /** Opens it, for example when something in it needs attention. The person can still close it. */
  open?: boolean
  children: ReactNode
  className?: string
}

/** What few people change, one click away. */
export function Disclosure({ summary, open = false, children, className }: DisclosureProps) {
  const ref = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    if (open && ref.current) ref.current.open = true
  }, [open])
  return (
    <details ref={ref} className={cx("mf-more", className)}>
      <summary className="mf-more__summary">
        <svg className="mf-more__chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path d="m9 6 6 6-6 6" />
        </svg>
        {summary}
      </summary>
      <div className="mf-more__body">{children}</div>
    </details>
  )
}

export interface FieldRowProps {
  label: ReactNode
  help?: ReactNode
  htmlFor?: string
  children: ReactNode
  className?: string
}

export function FieldRow({ label, help, htmlFor, children, className }: FieldRowProps) {
  return (
    <div className={cx("mf-field-row", className)}>
      <div className="mf-field-row__info">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="mf-field-row__label">
            {label}
          </label>
        ) : (
          <div className="mf-field-row__label">{label}</div>
        )}
        {help && <div className="mf-field-row__help">{help}</div>}
      </div>
      {children}
    </div>
  )
}
