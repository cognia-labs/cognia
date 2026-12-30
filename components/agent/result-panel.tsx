"use client"

/**
 * What a piece of agent work handed back, and the one place a person accepts
 * it or ends it (ADR-0288). The task board and the issue panel both open it,
 * so nobody judges a result they have not been shown.
 */

import { useId, useRef, useState } from "react"
import Link from "next/link"
import { useFormatter, useTranslations } from "next-intl"
import { CheckIcon, CircleSlashIcon, MessageSquareIcon } from "lucide-react"
import type {
  ResultVerdict,
  ResultVerdictOutcome,
} from "@cognia/plugin-contract/types/issues/index"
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

export interface ResultPanelProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  subtitle?: string
  /** The result is still being read. */
  loading?: boolean
  /** What the agent said. Absent when it ended without words. */
  text?: string
  /** Why the work stopped, when it failed. */
  error?: string
  conversationHref?: string
  /** Said above the result: it is not the latest one, for example. */
  notice?: React.ReactNode
  verdict?: ResultVerdict
  /**
   * Present while the result waits for a person. Resolves true once the
   * decision is recorded, which closes the panel; the caller says why not.
   */
  onJudge?: (outcome: ResultVerdictOutcome, reason?: string) => Promise<boolean>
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
  text,
  error,
  conversationHref,
  notice,
  verdict,
  onJudge,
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
          {verdict ? <VerdictLine verdict={verdict} /> : null}
          {error ? (
            <p
              className="rounded-md border border-destructive/40 bg-destructive/5 p-2 text-sm break-words text-destructive"
              data-testid="result-panel-error"
            >
              {error}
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
              {conversationHref ? t("noTextOpen") : t("noText")}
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
        {onJudge && !loading ? (
          <VerdictActions onJudge={onJudge} onDone={() => onOpenChange(false)} />
        ) : null}
      </SheetContent>
    </Sheet>
  )
}

/** Who decided, when, and why, in one line. */
export function VerdictLine({ verdict }: { verdict: ResultVerdict }) {
  const t = useTranslations("resultVerdict")
  const format = useFormatter()
  const accepted = verdict.outcome === "accepted"
  const Icon = accepted ? CheckIcon : CircleSlashIcon
  return (
    <p
      className="flex items-start gap-1.5 text-xs text-muted-foreground"
      data-testid={`result-verdict-${verdict.outcome}`}
    >
      <Icon className="mt-0.5 size-3 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">
        {t(`decided.${verdict.outcome}`, {
          at: format.dateTime(verdict.at, { dateStyle: "medium", timeStyle: "short" }),
        })}
        {verdict.reason ? <span className="block">{verdict.reason}</span> : null}
      </span>
    </p>
  )
}

function VerdictActions({
  onJudge,
  onDone,
}: {
  onJudge: NonNullable<ResultPanelProps["onJudge"]>
  onDone: () => void
}) {
  const t = useTranslations("resultVerdict")
  const reasonId = useId()
  const [ending, setEnding] = useState(false)
  const [reason, setReason] = useState("")
  const [busy, setBusy] = useState(false)

  const judge = async (outcome: ResultVerdictOutcome) => {
    if (busy) return
    setBusy(true)
    try {
      if (await onJudge(outcome, outcome === "ended" ? reason.trim() : undefined)) onDone()
    } finally {
      setBusy(false)
    }
  }

  return (
    <SheetFooter className="border-t pb-[max(1rem,env(safe-area-inset-bottom))]">
      {ending ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            if (reason.trim()) void judge("ended")
          }}
        >
          <Label htmlFor={reasonId}>{t("reasonLabel")}</Label>
          <Textarea
            id={reasonId}
            autoFocus
            required
            rows={3}
            maxLength={RESULT_VERDICT_REASON_MAX}
            value={reason}
            disabled={busy}
            onChange={(event) => setReason(event.target.value)}
          />
          <p className="text-xs text-muted-foreground">{t("endHint")}</p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" disabled={busy} onClick={() => setEnding(false)}>
              {t("back")}
            </Button>
            <Button type="submit" variant="destructive" disabled={busy || !reason.trim()}>
              {busy ? <Spinner className="size-3.5" /> : null}
              {t("confirmEnd")}
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" disabled={busy} onClick={() => setEnding(true)}>
            {t("end")}
          </Button>
          <Button type="button" disabled={busy} onClick={() => void judge("accepted")}>
            {busy ? (
              <Spinner className="size-3.5" />
            ) : (
              <CheckIcon className="size-3.5" aria-hidden />
            )}
            {t("accept")}
          </Button>
        </div>
      )}
    </SheetFooter>
  )
}
