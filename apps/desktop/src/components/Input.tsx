import {
  forwardRef,
  useId,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react"
import { cx } from "./cx"
import { IconButton } from "./Button"
import { Kbd } from "./Tooltip"

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  label?: string
  help?: string
  error?: string
  size?: "sm" | "md"
  leftIcon?: ReactNode
  rightSlot?: ReactNode
  wrapperClassName?: string
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  {
    label,
    help,
    error,
    size = "md",
    leftIcon,
    rightSlot,
    id: providedId,
    disabled,
    className,
    wrapperClassName,
    ...rest
  },
  ref,
) {
  const generatedId = useId()
  const id = providedId ?? generatedId
  const helpId = help ? `${id}-help` : undefined
  const errorId = error ? `${id}-error` : undefined
  const describedBy = [errorId, helpId].filter(Boolean).join(" ") || undefined

  const control = (
    <div
      className={cx(
        "mf-input-wrap",
        size === "sm" && "mf-input-wrap--sm",
        Boolean(error) && "mf-input-wrap--error",
        disabled && "mf-input-wrap--disabled",
        wrapperClassName,
      )}
    >
      {leftIcon && (
        <span className="mf-input-wrap__icon" aria-hidden="true">
          {leftIcon}
        </span>
      )}
      <input
        ref={ref}
        id={id}
        disabled={disabled}
        aria-invalid={Boolean(error) || undefined}
        aria-describedby={describedBy}
        className={cx("mf-input", className)}
        {...rest}
      />
      {rightSlot}
    </div>
  )

  // Always the same wrapper: a changed one would remount the field and lose focus and text.
  return (
    <div className={cx("mf-field", !label && !help && !error && "mf-field--bare")}>
      {label && (
        <label htmlFor={id} className="mf-field__label">
          {label}
        </label>
      )}
      {control}
      {error && (
        <span id={errorId} className="mf-field__error" role="alert">
          {error}
        </span>
      )}
      {help && (
        <span id={helpId} className="mf-field__help">
          {help}
        </span>
      )}
    </div>
  )
})

export interface SearchInputProps extends Omit<InputProps, "type" | "leftIcon" | "rightSlot"> {
  value: string
  onValueChange: (next: string) => void
  shortcut?: string
  clearLabel?: string
}

export const SearchInput = forwardRef<HTMLInputElement, SearchInputProps>(function SearchInput(
  { value, onValueChange, shortcut, clearLabel = "Clear search", onChange, ...rest },
  ref,
) {
  return (
    <Input
      ref={ref}
      type="search"
      value={value}
      onChange={(e) => {
        onValueChange(e.target.value)
        onChange?.(e)
      }}
      leftIcon={
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
      }
      rightSlot={
        value ? (
          <IconButton
            size="sm"
            aria-label={clearLabel}
            onClick={() => onValueChange("")}
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </IconButton>
        ) : shortcut ? (
          <Kbd keys={shortcut} />
        ) : undefined
      }
      {...rest}
    />
  )
})

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  label?: string
  help?: string
  error?: string
}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  { label, help, error, id: providedId, className, ...rest },
  ref,
) {
  const generatedId = useId()
  const id = providedId ?? generatedId
  const helpId = help ? `${id}-help` : undefined
  const errorId = error ? `${id}-error` : undefined
  const describedBy = [errorId, helpId].filter(Boolean).join(" ") || undefined

  const control = (
    <textarea
      ref={ref}
      id={id}
      aria-invalid={Boolean(error) || undefined}
      aria-describedby={describedBy}
      className={cx("mf-textarea", Boolean(error) && "mf-textarea--error", className)}
      {...rest}
    />
  )

  // Always the same wrapper: a changed one would remount the field and lose focus and text.
  return (
    <div className={cx("mf-field", !label && !help && !error && "mf-field--bare")}>
      {label && (
        <label htmlFor={id} className="mf-field__label">
          {label}
        </label>
      )}
      {control}
      {error && (
        <span id={errorId} className="mf-field__error" role="alert">
          {error}
        </span>
      )}
      {help && (
        <span id={helpId} className="mf-field__help">
          {help}
        </span>
      )}
    </div>
  )
})

export interface SelectOption {
  value: string
  label: string
  disabled?: boolean
}

export interface SelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, "size"> {
  label?: string
  help?: string
  error?: string
  size?: "sm" | "md"
  options?: ReadonlyArray<SelectOption>
}

export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { label, help, error, size = "md", options, id: providedId, className, children, ...rest },
  ref,
) {
  const generatedId = useId()
  const id = providedId ?? generatedId
  const helpId = help ? `${id}-help` : undefined
  const errorId = error ? `${id}-error` : undefined
  const describedBy = [errorId, helpId].filter(Boolean).join(" ") || undefined

  const control = (
    <span className="mf-select-wrap">
      <select
        ref={ref}
        id={id}
        aria-invalid={Boolean(error) || undefined}
        aria-describedby={describedBy}
        className={cx("mf-select", size === "sm" && "mf-select--sm", Boolean(error) && "mf-select--error", className)}
        {...rest}
      >
        {options
          ? options.map((opt) => (
              <option key={opt.value} value={opt.value} disabled={opt.disabled}>
                {opt.label}
              </option>
            ))
          : children}
      </select>
      <svg
        className="mf-select-wrap__chev"
        width="12"
        height="12"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        aria-hidden="true"
      >
        <path d="m6 9 6 6 6-6" />
      </svg>
    </span>
  )

  // Always the same wrapper: a changed one would remount the field and lose focus and text.
  return (
    <div className={cx("mf-field", !label && !help && !error && "mf-field--bare")}>
      {label && (
        <label htmlFor={id} className="mf-field__label">
          {label}
        </label>
      )}
      {control}
      {error && (
        <span id={errorId} className="mf-field__error" role="alert">
          {error}
        </span>
      )}
      {help && (
        <span id={helpId} className="mf-field__help">
          {help}
        </span>
      )}
    </div>
  )
})
