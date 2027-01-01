"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleDotIcon,
  MinusIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { ExternalLink } from "@/components/shared/external-link"
import type { PullRequestCheck, PullRequestCheckState } from "@/lib/github/branch-pull-request"
import { cn } from "@/lib/utils"
import { PullRequestSection } from "./section"

const STATE: Record<PullRequestCheckState, { icon: LucideIcon; className: string }> = {
  failed: { icon: XIcon, className: "text-destructive" },
  running: { icon: CircleDotIcon, className: "text-warning-ink" },
  passed: { icon: CheckIcon, className: "text-success-ink" },
  skipped: { icon: MinusIcon, className: "text-muted-foreground" },
}

/** Checks that failed or still run are listed; the others fold into one line. */
export function PullRequestChecks({ checks }: { checks: readonly PullRequestCheck[] | null }) {
  const t = useTranslations("sourceControl.pullRequest.checks")
  const [open, setOpen] = useState(false)
  const settled = (checks ?? []).filter(({ state }) => state === "passed" || state === "skipped")
  const pending = (checks ?? []).filter((check) => !settled.includes(check))
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon
  return (
    <PullRequestSection title={t("title")} count={checks?.length} testId="pull-request-checks">
      {checks === null ? (
        <p className="px-2 text-xs text-muted-foreground">{t("unavailable")}</p>
      ) : checks.length === 0 ? (
        <p className="px-2 text-xs text-muted-foreground">{t("none")}</p>
      ) : (
        <>
          <CheckList checks={pending} />
          {settled.length > 0 ? (
            <>
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={open}
                className="h-7 gap-1.5 px-2 text-xs font-normal text-muted-foreground has-[>svg]:px-2 pointer-coarse:h-11"
                onClick={() => setOpen((now) => !now)}
                data-testid="pull-request-checks-settled"
              >
                <Chevron className="size-3.5" aria-hidden />
                {t("settled", { count: settled.length })}
              </Button>
              {open ? <CheckList checks={settled} /> : null}
            </>
          ) : null}
        </>
      )}
    </PullRequestSection>
  )
}

function CheckList({ checks }: { checks: readonly PullRequestCheck[] }) {
  const t = useTranslations("sourceControl.pullRequest.checks")
  if (checks.length === 0) return null
  return (
    <ul>
      {checks.map((check) => {
        const { icon: Icon, className } = STATE[check.state]
        const name = check.group ? `${check.group} / ${check.name}` : check.name
        return (
          <li
            key={JSON.stringify([check.group, check.name])}
            className="flex min-h-7 items-center gap-2 rounded-md px-2 text-[13px] hover:bg-accent/50 pointer-coarse:min-h-11"
            data-testid="pull-request-check"
            data-state={check.state}
          >
            <Icon className={cn("size-3.5 shrink-0", className)} aria-hidden />
            {check.url ? (
              <ExternalLink href={check.url} className="min-w-0 truncate hover:underline">
                {name}
              </ExternalLink>
            ) : (
              <span className="min-w-0 truncate">{name}</span>
            )}
            <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
              {[check.required ? t("required") : null, t(`state.${check.state}`)]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </li>
        )
      })}
    </ul>
  )
}
