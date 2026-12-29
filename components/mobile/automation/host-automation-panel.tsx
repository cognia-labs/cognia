"use client"

/**
 * Watch the connected host's automation engine from a phone, and stop it.
 *
 * This is the surface the mobile Computer Use page used to lack. It embedded
 * the desktop `<AutomationSection>`, every tab of which gates on `isTauri()`,
 * so the whole page was one toggle above a notice telling the reader to run a
 * build command.
 *
 * The reads reach the host over the companion RPC plane. Driving the desktop
 * still does not cross the wire, and neither does editing the access rules, so
 * this panel is exactly what a supervisor can do: see the engine's state, see
 * what it decided, and halt it. The three do not wait for each other: the stop
 * is offered to a device that may use it whatever else the host answers.
 *
 * Halting needs the remote-control capability, the same one the consent sheet
 * needs. Without it the button stays visible and disabled with the reason
 * beside it, rather than vanishing: a control that is one grant away reads
 * very differently from one that never existed.
 */

import { Surface } from "@/components/surface/surface"
import { useCallback, useEffect, useState } from "react"
import Link from "next/link"
import { useTranslations } from "next-intl"
import { AlertTriangleIcon, OctagonXIcon, QrCodeIcon, RefreshCwIcon } from "lucide-react"
import { toast } from "sonner"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { MeSection } from "@/components/mobile/me/me-section"
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"
import { useCanControl } from "@/hooks/data/use-can-control"
import type { AuditDecision, Tier } from "@/lib/automation/client"
import { auditCommandLabel } from "@/lib/automation/audit-summary"
import {
  haltAutomation,
  readAutomationEngine,
  readAutomationHistory,
  type AutomationHistory,
} from "@/lib/automation/supervision"

/** Calls the counts cover, and how many of them are listed. */
const HISTORY_LIMIT = 100
const LISTED = 20
const readHistory = () => readAutomationHistory(HISTORY_LIMIT)

const DECISION_VARIANT: Record<AuditDecision, "secondary" | "destructive" | "outline"> = {
  allow: "secondary",
  deny: "destructive",
  consent: "outline",
}

/**
 * One read of the host per `attempt`, on its own: an answer that was overtaken
 * by a newer attempt is dropped.
 */
function useHostRead<T>(read: () => Promise<T>, attempt: number) {
  const [result, setResult] = useState<{ attempt: number; value: T | null; failed: boolean }>({
    attempt: -1,
    value: null,
    failed: false,
  })
  useEffect(() => {
    let current = true
    read().then(
      (value) => {
        if (current) setResult({ attempt, value, failed: false })
      },
      // Any failure means the same thing to the reader: the host did not
      // answer. The transport's own words are not actionable on a phone.
      () => {
        if (current) setResult({ attempt, value: null, failed: true })
      }
    )
    return () => {
      current = false
    }
  }, [read, attempt])
  return { value: result.value, failed: result.failed, loading: result.attempt !== attempt }
}

export function HostAutomationPanel() {
  const t = useTranslations("mobile.automation.host")
  const canControl = useCanControl()
  const [attempt, setAttempt] = useState(0)
  const engine = useHostRead(readAutomationEngine, attempt)
  const history = useHostRead(readHistory, attempt)
  const refresh = useCallback(() => setAttempt((count) => count + 1), [])

  return (
    <div className="flex flex-col gap-3" data-testid="host-automation-panel">
      {engine.failed ? (
        <Alert data-testid="host-automation-unreachable">
          <AlertTriangleIcon className="size-4" aria-hidden="true" />
          <AlertTitle>{t("unreachableTitle")}</AlertTitle>
          <AlertDescription>
            <p>{t("unreachableDescription")}</p>
            {/* Both ways out, because a failed read cannot say which applies:
              a desktop that is paired but asleep answers a retry, and a phone
              that was never paired needs the wizard. The text named the fix
              and offered no way to reach it. */}
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={refresh}
                disabled={engine.loading}
                data-testid="host-automation-retry"
              >
                <RefreshCwIcon
                  className={cn("size-3.5", engine.loading && "animate-spin")}
                  aria-hidden
                />
                {t("refresh")}
              </Button>
              <Button size="sm" variant="outline" asChild>
                <Link href="/pair" data-testid="host-automation-pair">
                  <QrCodeIcon className="size-3.5" aria-hidden />
                  {t("pairAction")}
                </Link>
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : (
        // The page around this is sections now, so the panel is made of them
        // too. Reload moves onto the heading line, where the primitive keeps it.
        <MeSection
          title={t("title")}
          description={t("description")}
          action={
            <Button
              variant="ghost"
              size="icon"
              className="size-8 shrink-0 text-muted-foreground"
              aria-label={t("refresh")}
              onClick={refresh}
            >
              <RefreshCwIcon
                className={cn("size-4", (engine.loading || history.loading) && "animate-spin")}
                aria-hidden="true"
              />
            </Button>
          }
        >
          <div className="px-3 py-3">
            {engine.value ? (
              <div className="flex flex-wrap items-center gap-2">
                <Badge
                  variant={
                    engine.value.enabled && !engine.value.killSwitchEngaged
                      ? "secondary"
                      : "outline"
                  }
                  data-testid="host-engine-state"
                >
                  {engine.value.enabled ? t("engineOn") : t("engineOff")}
                </Badge>
                {engine.value.killSwitchEngaged && (
                  <Badge variant="destructive" data-testid="host-halted">
                    {t("halted")}
                  </Badge>
                )}
                <span className="min-w-0 truncate text-xs text-muted-foreground">
                  {t("tier", { tier: tierText(engine.value.defaultTier, t) })}
                </span>
              </div>
            ) : (
              <p className="text-xs text-muted-foreground" data-testid="host-automation-loading">
                {t("loading")}
              </p>
            )}
          </div>
        </MeSection>
      )}

      {/* The same element in every state, so that a read which ends does not
          close a confirmation that is open. Without an answer it is only
          offered where a host has granted this device control. */}
      {(canControl === true || !engine.failed) && (
        <HaltControl canControl={canControl === true} onDone={refresh} />
      )}

      {!engine.failed && (
        <MeSection title={t("recentTitle")}>
          <div className="flex flex-col gap-4 px-3 py-3">
            {history.failed ? (
              <p
                className="text-xs text-muted-foreground"
                role="status"
                data-testid="host-history-failed"
              >
                {t("historyFailed")}
              </p>
            ) : history.value ? (
              <History history={history.value} />
            ) : (
              <Skeleton className="h-24 w-full" data-testid="host-history-loading" />
            )}
          </div>
        </MeSection>
      )}
    </div>
  )
}

function History({ history }: { history: AutomationHistory }) {
  const t = useTranslations("mobile.automation.host")
  const tOutcome = useTranslations("automation.audit.outcomes")
  const { counts, entries } = history
  const decisionLabel: Record<AuditDecision, string> = {
    allow: t("countsAllow"),
    deny: t("countsDeny"),
    consent: t("countsConsent"),
  }
  return (
    <>
      <div className="space-y-1.5">
        <p className="text-xs text-muted-foreground" data-testid="host-counts-scope">
          {t("countsScope", { count: counts.total })}
        </p>
        {/* One bordered block whose cells are separated by a border-coloured
            ground, not four bordered boxes inside an already-bordered section. */}
        <Surface
          className="grid grid-cols-2 gap-px overflow-hidden rounded-md border bg-border sm:grid-cols-4"
          data-hairline-grid
        >
          <CountCell label={t("countsTotal")} value={counts.total} />
          <CountCell label={decisionLabel.allow} value={counts.allow} />
          <CountCell label={decisionLabel.deny} value={counts.deny} />
          <CountCell label={decisionLabel.consent} value={counts.consent} />
        </Surface>
      </div>

      {entries.length === 0 ? (
          <p className="text-xs text-muted-foreground" data-testid="host-recent-empty">
            {t("recentEmpty")}
          </p>
        ) : (
          <ul className="overflow-hidden rounded-md border" data-testid="host-recent-list">
            {entries.slice(0, LISTED).map((row) => (
              <li
                key={row.id}
                className="flex flex-wrap items-center gap-2 px-2 py-1.5 not-last:border-b"
              >
                <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                  {new Date(row.ts).toLocaleTimeString()}
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                  {auditCommandLabel(row)}
                </span>
                {row.action?.outcome && (
                  <span className="shrink-0 text-[10px] text-muted-foreground">
                    {tOutcome(row.action.outcome)}
                  </span>
                )}
                <Badge variant={DECISION_VARIANT[row.decision]} className="shrink-0 text-[10px]">
                  {decisionLabel[row.decision]}
                </Badge>
              </li>
            ))}
          </ul>
        )}
    </>
  )
}

function HaltControl({ canControl, onDone }: { canControl: boolean; onDone: () => void }) {
  const t = useTranslations("mobile.automation.host")
  const tCommon = useTranslations("common")
  const [halting, setHalting] = useState(false)
  /** Stays until the next attempt. A toast alone could be missed, and with it that the desktop still runs. */
  const [failure, setFailure] = useState<string | null>(null)
  const [unsaved, setUnsaved] = useState<string | null>(null)

  const halt = async () => {
    setHalting(true)
    setFailure(null)
    setUnsaved(null)
    try {
      setUnsaved((await haltAutomation()) ?? null)
      toast.success(t("haltDone"))
      onDone()
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err))
    } finally {
      setHalting(false)
    }
  }

  return (
    <div className="space-y-1.5">
      <AlertDialog>
        <AlertDialogTrigger asChild>
          <Button
            variant="destructive"
            className="w-full"
            disabled={!canControl || halting}
            data-testid="host-halt-button"
          >
            <OctagonXIcon className="size-4" aria-hidden="true" />
            {t("halt")}
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("halt")}</AlertDialogTitle>
            <AlertDialogDescription>{t("haltConfirm")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void halt()}>{t("halt")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {failure && (
        <p className="text-xs text-destructive" role="alert" data-testid="host-halt-failed">
          {t("haltNotDone", { error: failure })}
        </p>
      )}
      {unsaved && (
        <p className="text-xs text-destructive" role="alert" data-testid="host-halt-not-saved">
          {t("haltNotSaved", { error: unsaved })}
        </p>
      )}
      {!canControl && (
        <p className="text-xs text-muted-foreground" data-testid="host-halt-forbidden">
          {t("haltForbidden")}
        </p>
      )}
    </div>
  )
}

function CountCell({ label, value }: { label: string; value: number }) {
  return (
    <div className="min-w-0 bg-card px-2 py-1.5">
      <p className="truncate text-[10px] text-muted-foreground">{label}</p>
      <p className="font-mono text-sm">{value}</p>
    </div>
  )
}

function tierText(tier: Tier, t: (key: string) => string): string {
  if (tier === "off") return t("tierOff")
  if (tier === "whitelist") return t("tierWhitelist")
  return t("tierPerCall")
}
