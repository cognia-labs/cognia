"use client"

/**
 * Inline editor for an issue's title or description.
 *
 * `updateIssue` had no caller anywhere in the app, so once an issue was
 * created neither field could ever be changed. This is the control that fixes
 * that.
 *
 * Commit rules, both chosen because the alternative loses work:
 *  - blur commits, rather than discarding. Clicking away from a field you have
 *    just typed into and finding it reverted is the worst outcome available.
 *  - Escape reverts explicitly, so there IS a way out.
 *  - a title cannot be blanked — an issue with no title is unfindable — so an
 *    empty commit reverts instead.
 */

import { useRef, useState } from "react"
import { useTranslations } from "next-intl"

import { InlineLinkedText } from "@/components/chat/inline-linked-text"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"

export interface IssueTextEditorProps {
  value: string
  /** The revision `value` was read at, for a source that has one. */
  revision?: number
  /**
   * A changed value, with the revision the edit started from. The row may have
   * moved on while the field was open; what was edited is what was on screen
   * when it opened.
   */
  onCommit: (next: string, baseRevision?: number) => void
  multiline?: boolean
  /** Read-only rendering, for federated rows. */
  disabled?: boolean
  placeholder?: string
  className?: string
  ariaLabel: string
  testId: string
  /** Blank is refused and reverts. Titles set this; descriptions do not. */
  required?: boolean
  /** Link issue identifiers in the shown text. Descriptions set this. */
  linkify?: boolean
}

export function IssueTextEditor({
  value,
  revision,
  onCommit,
  multiline,
  disabled,
  placeholder,
  className,
  ariaLabel,
  testId,
  required,
  linkify,
}: IssueTextEditorProps) {
  const t = useTranslations("issues")
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(value)
  const [start, setStart] = useState({ value, revision })
  // Tracks whether Escape already reverted, so the blur that follows does not
  // then commit the reverted draft back over the original.
  const abandoned = useRef(false)

  /**
   * The draft is seeded HERE rather than in an effect that watches `value`.
   *
   * Two reasons: this repo bans `setState` inside an effect, and reading
   * `value` at the moment editing starts is what actually implements the rule
   * — a change from elsewhere (an agent run, an IM card, another device) wins
   * while the field is idle, and never yanks text out from under an edit in
   * progress, because nothing writes the draft while editing except the user.
   */
  function beginEdit() {
    setDraft(value)
    setStart({ value, revision })
    setEditing(true)
  }

  if ((disabled || !editing) && linkify && value) {
    const shownClassName = cn(
      "focus-visible:ring-ring/50 w-full rounded-md text-left focus-visible:outline-none focus-visible:ring-[3px]",
      !disabled && "cursor-text hover:bg-accent/40",
      multiline ? "whitespace-pre-wrap px-2 py-1.5" : "px-2 py-1",
      className
    )
    // A `<button>` cannot hold the links in the text, so the shown text is a
    // focusable region that opens the editor itself. A click on a link follows
    // the link instead.
    return (
      <div
        role={disabled ? undefined : "button"}
        tabIndex={disabled ? undefined : 0}
        aria-label={disabled ? undefined : ariaLabel}
        data-testid={testId}
        className={shownClassName}
        onClick={(event) => {
          if (disabled || (event.target as Element).closest("a")) return
          beginEdit()
        }}
        onKeyDown={(event) => {
          if (disabled || event.target !== event.currentTarget) return
          if (event.key !== "Enter" && event.key !== " ") return
          event.preventDefault()
          beginEdit()
        }}
      >
        <InlineLinkedText text={value} />
      </div>
    )
  }

  if (disabled || !editing) {
    return (
      <button
        type="button"
        disabled={disabled}
        onClick={beginEdit}
        aria-label={ariaLabel}
        data-testid={testId}
        className={cn(
          "focus-visible:ring-ring/50 w-full rounded-md text-left focus-visible:outline-none focus-visible:ring-[3px]",
          !disabled && "hover:bg-accent/40",
          multiline ? "whitespace-pre-wrap px-2 py-1.5" : "px-2 py-1",
          !value && "italic text-muted-foreground",
          className
        )}
      >
        {value || placeholder || t("detail.empty")}
      </button>
    )
  }

  function commit() {
    setEditing(false)
    if (abandoned.current) {
      abandoned.current = false
      return
    }
    const next = multiline ? draft : draft.trim()
    if (required && next.length === 0) return
    // Compared with what the edit started from: an untouched field must not
    // write its old text over a change that arrived while it was open.
    if (next === start.value) return
    if (start.revision === undefined) onCommit(next)
    else onCommit(next, start.revision)
  }

  const shared = {
    autoFocus: true,
    value: draft,
    "aria-label": ariaLabel,
    "data-testid": `${testId}-input`,
    onBlur: commit,
    onKeyDown: (event: React.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        abandoned.current = true
        // Blur runs the revert; doing it here as well would race the state.
        ;(event.target as HTMLElement).blur()
        return
      }
      // Enter commits a single-line field. In a description it is a newline —
      // Cmd/Ctrl+Enter is the commit there.
      if (event.key === "Enter" && (!multiline || event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        ;(event.target as HTMLElement).blur()
      }
    },
  }

  return multiline ? (
    <Textarea
      {...shared}
      rows={4}
      placeholder={placeholder}
      onChange={(event) => setDraft(event.target.value)}
      className={cn("min-h-24 text-sm", className)}
    />
  ) : (
    <Input
      {...shared}
      placeholder={placeholder}
      onChange={(event) => setDraft(event.target.value)}
      className={cn("h-8", className)}
    />
  )
}
