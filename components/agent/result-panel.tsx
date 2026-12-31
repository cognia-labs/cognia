"use client"

/**
 * What a piece of agent work handed back, and the one place a person decides
 * what happens to it: accept it, send it back, end it, go on with it or open it
 * again (ADR-0288). The task board and the issue panel both open it, so nobody
 * judges a result they have not been shown.
 */

import { useId, useRef, useState } from "react"
import Link from "next/link"
import { useFormatter, useTranslations } from "next-intl"
import {
  CheckIcon,
  CircleHelpIcon,
  CircleSlashIcon,
  MessageSquareIcon,
  PlayIcon,
  RotateCcwIcon,
  Undo2Icon,
} from "lucide-react"
import type { ResultVerdict, WorkContinuation } from "@cognia/plugin-contract/types/issues/index"
import { MarkdownRenderer } from "@/components/chat/markdown-renderer"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { RESULT_VERDICT_REASON_MAX } from "@/lib/agent-tasks/attempt-result"
import type { AttemptReview } from "@/types/agent/agent-task"

/**
 * What a person can do with the result in front of them. `continue` takes up
 * work that stopped, `reopen` goes back to work that was accepted.
 */
export type ResultAction = "accept" | "rework" | "end" | "continue" | "reopen"

/** Actions that mean nothing without the person's words. */
const NEEDS_REASON: ReadonlySet<ResultAction> = new Set(["rework", "end", "reopen"])

const ACTION_ICONS = {
  accept: CheckIcon,
  rework: Undo2Icon,
  end: CircleSlashIcon,
  continue: PlayIcon,
  reopen: RotateCcwIcon,
} as const satisfies Record<ResultAction, typeof CheckIcon>

export interface ResultPanelProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  subtitle?: string
  /** The result is still being read. */
  loading?: boolean
  /** The work has not ended, so there is no result yet. */
  running?: boolean
  /** What the agent said. Absent when it ended without words. */
  text?: string
  /** Why the work stopped, when it failed. */
  error?: string
  /** What the engine reported behind `error`, in its own words. */
  errorDetail?: string
  conversationHref?: string
  /** Said above the result: it is not the latest one, for example. */
  notice?: React.ReactNode
  /** The earlier work this went on from. */
  continues?: WorkContinuation & { newConversation?: true }
  verdict?: ResultVerdict
  /** Why a person is asked about this result, or why nobody was. Shown until there is a verdict. */
  review?: AttemptReview
  /** What a person can do now, the least likely first. */
  actions?: readonly ResultAction[]
  /**
   * Carries one out, with what the person wrote. Resolves true once it is
   * recorded, which closes the panel; the caller says why not.
   */
  onAct?: (action: ResultAction, text?: string) => Promise<boolean>
  /** Where focus goes when the element that opened the panel is gone. */
  returnFocus?: () => HTMLElement | null
  children?: React.ReactNode
}

export function ResultPanel({
  open,
  onOpenChange,
  title,
  subtitle,
  loading = false,
  running = false,
  text,
  error,
  errorDetail,
  conversationHref,
  notice,
  continues,
  verdict,
  review,
  actions = [],
  onAct,
  returnFocus,
  children,
}: ResultPanelProps) {
  const t = useTranslations("resultVerdict")
  const opener = useRef<Element | null>(null)
  const body = useRef<HTMLDivElement>(null)

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        className="w-full gap-0 sm:max-w-xl"
        data-testid="result-panel"
        onOpenAutoFocus={(event) => {
          // On the result, so it can be read and scrolled with the keyboard. The
          // first control can be a text field, which opens a phone's keyboard.
          event.preventDefault()
          opener.current = document.activeElement
          body.current?.focus()
        }}
        onCloseAutoFocus={(event) => {
          // Opened by a click, a drop or a link, so there is no trigger for the
          // dialog to go back to by itself.
          event.preventDefault()
          const back = opener.current
          const target =
            back instanceof HTMLElement && back.isConnected && back !== document.body
              ? back
              : returnFocus?.()
          target?.focus()
        }}
      >
        <SheetHeader className="border-b pr-12">
          <SheetTitle className="break-words">{title}</SheetTitle>
          <SheetDescription>{subtitle ?? t("description")}</SheetDescription>
        </SheetHeader>
        <div
          ref={body}
          role="region"
          aria-label={t("result")}
          tabIndex={0}
          className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
        >
          {notice}
          {continues ? <ContinuesLine continues={continues} /> : null}
          {verdict ? (
            <VerdictLine verdict={verdict} />
          ) : review ? (
            <ReviewLine review={review} />
          ) : null}
          {error ? (
            <p
              className="rounded-md border border-destructive/40 bg-destructive/5 p-2 text-sm break-words text-destructive"
              data-testid="result-panel-error"
            >
              {error}
              {errorDetail ? <span className="mt-1 block text-xs">{errorDetail}</span> : null}
            </p>
          ) : null}
          {loading ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner />
              {t("loading")}
            </p>
          ) : text ? (
            <div data-testid="result-panel-text">
              <MarkdownRenderer content={text} rhythm="document" />
            </div>
          ) : (
            <p className="text-sm text-muted-foreground" data-testid="result-panel-empty">
              {running ? t("stillRunning") : conversationHref ? t("noTextOpen") : t("noText")}
            </p>
          )}
          {conversationHref ? (
            <Button asChild size="sm" variant="outline" className="w-fit">
              <Link href={conversationHref} data-testid="result-panel-conversation">
                <MessageSquareIcon className="size-3.5" aria-hidden />
                {t("openConversation")}
              </Link>
            </Button>
          ) : null}
          {children}
        </div>
        {onAct && actions.length > 0 && !loading ? (
          <ResultActions actions={actions} onAct={onAct} onDone={() => onOpenChange(false)} />
        ) : null}
      </SheetContent>
    </Sheet>
  )
}

const VERDICT_ICONS = {
  accepted: ACTION_ICONS.accept,
  rework: ACTION_ICONS.rework,
  ended: ACTION_ICONS.end,
} as const satisfies Record<ResultVerdict["outcome"], typeof CheckIcon>

/** Only sending back can be an assistant's doing (ADR-0288 §13). */
function decidedAs(verdict: ResultVerdict) {
  if (verdict.outcome !== "rework" || verdict.by.kind === "human") return verdict.outcome
  return verdict.confirmed ? "reworkConfirmed" : "reworkByAssistant"
}

/** What was decided, when, and why, in one line. */
export function VerdictLine({ verdict }: { verdict: ResultVerdict }) {
  const t = useTranslations("resultVerdict")
  const format = useFormatter()
  const Icon = VERDICT_ICONS[verdict.outcome]
  return (
    <p
      className="flex items-start gap-1.5 text-xs text-muted-foreground"
      data-testid={`result-verdict-${verdict.outcome}`}
    >
      <Icon className="mt-0.5 size-3 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">
        {t(`decided.${decidedAs(verdict)}`, {
          at: format.dateTime(verdict.at, { dateStyle: "medium", timeStyle: "short" }),
        })}
        {verdict.reason ? <span className="block">{verdict.reason}</span> : null}
      </span>
    </p>
  )
}

/** Why a person is asked about a result, or why nobody was (ADR-0288 §5). */
export function ReviewLine({ review }: { review: AttemptReview }) {
  const t = useTranslations("resultVerdict")
  const format = useFormatter()
  const Icon = review.asked ? CircleHelpIcon : CheckIcon
  return (
    <p
      className="flex items-start gap-1.5 text-xs text-muted-foreground"
      data-testid="result-review"
    >
      <Icon className="mt-0.5 size-3 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">
        {t(review.asked ? "why.asked" : "why.notAsked", {
          reasons: format.list(review.reasons.map((reason) => t(`why.reason.${reason}`))),
        })}
      </span>
    </p>
  )
}

/** What this work goes on from, and what was asked of it. */
export function ContinuesLine({
  continues,
}: {
  continues: WorkContinuation & { newConversation?: true }
}) {
  const t = useTranslations("resultVerdict")
  return (
    <p className="text-xs break-words text-muted-foreground" data-testid="result-continues">
      {t(`continues.${continues.kind}`)}
      {continues.by.kind === "agent" ? (
        <> {t(continues.confirmed ? "continues.byAssistantConfirmed" : "continues.byAssistant")}</>
      ) : null}
      {continues.reason ? (
        <span className="block whitespace-pre-wrap">{continues.reason}</span>
      ) : null}
      {continues.newConversation ? (
        <span className="block">{t("continues.newConversation")}</span>
      ) : null}
    </p>
  )
}

function ResultActions({
  actions,
  onAct,
  onDone,
}: {
  actions: readonly ResultAction[]
  onAct: NonNullable<ResultPanelProps["onAct"]>
  onDone: () => void
}) {
  const t = useTranslations("resultVerdict")
  const textId = useId()
  const hintId = useId()
  /** The action whose words are being written. */
  const [writing, setWriting] = useState<Exclude<ResultAction, "accept"> | null>(null)
  const [text, setText] = useState("")
  const [busy, setBusy] = useState(false)
  // The result can be decided elsewhere while the reason is being written.
  const open = writing && actions.includes(writing) ? writing : null
  const required = open !== null && NEEDS_REASON.has(open)

  const act = async (action: ResultAction) => {
    if (busy) return
    setBusy(true)
    try {
      const words = action === "accept" ? "" : text.trim()
      if (await onAct(action, words || undefined)) onDone()
    } finally {
      setBusy(false)
    }
  }

  return (
    <SheetFooter className="border-t pb-[max(1rem,env(safe-area-inset-bottom))]">
      {open ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            if (!required || text.trim()) void act(open)
          }}
        >
          <Label htmlFor={textId}>{t(`write.${open}.label`)}</Label>
          <Textarea
            id={textId}
            autoFocus
            required={required}
            rows={3}
            maxLength={RESULT_VERDICT_REASON_MAX}
            value={text}
            disabled={busy}
            aria-describedby={hintId}
            onChange={(event) => setText(event.target.value)}
          />
          <p id={hintId} className="text-xs text-muted-foreground">
            {t(`write.${open}.hint`)}
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" disabled={busy} onClick={() => setWriting(null)}>
              {t("back")}
            </Button>
            <Button
              type="submit"
              variant={open === "end" ? "destructive" : "default"}
              disabled={busy || (required && !text.trim())}
            >
              {busy ? <Spinner className="size-3.5" /> : null}
              {t(`write.${open}.confirm`)}
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap justify-end gap-2">
          {actions.map((action, index) => {
            const Icon = ACTION_ICONS[action]
            return (
              <Button
                key={action}
                type="button"
                variant={index === actions.length - 1 ? "default" : "outline"}
                disabled={busy}
                onClick={() => (action === "accept" ? void act(action) : setWriting(action))}
              >
                {busy && action === "accept" ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <Icon className="size-3.5" aria-hidden />
                )}
                {t(`action.${action}`)}
              </Button>
            )
          })}
        </div>
      )}
    </SheetFooter>
  )
}
