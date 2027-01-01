"use client"

/**
 * What Source Control can do here, grouped by the answer, so each reason is
 * read once: what works, what can only be looked at, what the computer is
 * better at, what runs in a terminal on the host, and what is not available.
 */

import type { ReactNode } from "react"
import { useTranslations } from "next-intl"
import {
  ArrowRightIcon,
  CheckIcon,
  EyeIcon,
  LockIcon,
  MonitorIcon,
  TerminalIcon,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { useCapabilityGrantLabel } from "@/hooks/devices/use-capability-grant-label"
import { useHandoff } from "@/hooks/git/use-handoff"
import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import {
  sourceControlCapabilities,
  type SourceControlCapability,
  type SourceControlSurface,
} from "@/lib/git/capabilities"
import { AVAILABILITY_MESSAGE_KEY } from "@/lib/workspace/availability-messages"

const ICON = {
  works: CheckIcon,
  viewOnly: EyeIcon,
  computer: MonitorIcon,
  terminal: TerminalIcon,
  blocked: LockIcon,
} as const

interface CapabilityListProps {
  surface: SourceControlSurface
  /** After the computer was asked to go on. */
  onHandedOff?: () => void
}

export function CapabilityList({ surface, onHandedOff }: CapabilityListProps) {
  const t = useTranslations("sourceControl.capabilities")
  const tReason = useTranslations("workspace.actionErrors")
  const grantLabel = useCapabilityGrantLabel()
  const handoff = useHandoff()
  const capabilities = sourceControlCapabilities(useRuntimeSnapshot(), surface)

  const reasonOf = (capability: SourceControlCapability): string | null =>
    "why" in capability
      ? tReason(AVAILABILITY_MESSAGE_KEY[capability.why.state], {
          grant: grantLabel(capability.why.requiredGrant),
        })
      : capability.state === "works"
        ? null
        : t(`reasons.${capability.state}`)

  const sections = (Object.keys(ICON) as (keyof typeof ICON)[]).flatMap((state) => {
    const entries = capabilities.filter((capability) => capability.state === state)
    const reasons = [...new Set(entries.map(reasonOf))]
    return reasons.map((reason) => ({
      state,
      reason,
      entries: entries.filter((entry) => reasonOf(entry) === reason),
    }))
  })

  return (
    <div className="space-y-4" data-testid="capability-list">
      {sections.map(({ state, reason, entries }) => {
        const Icon = ICON[state]
        return (
          <section key={`${state}\u0000${reason}`} data-testid={`capabilities-${state}`}>
            <h3 className="flex items-center gap-2 text-xs font-medium">
              <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              {t(`states.${state}`)}
            </h3>
            {reason ? (
              <p className="mt-0.5 pl-5.5 text-xs text-muted-foreground">{reason}</p>
            ) : null}
            <ul className="mt-1.5 grid grid-cols-2 gap-x-3 pl-5.5 text-xs">
              {entries.map((entry) => {
                const label = t(`features.${entry.id}`)
                const offered = entry.state === "computer" && handoff.available
                return (
                  <li key={entry.id} data-testid={`capability-${entry.id}`}>
                    {offered ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="-ml-2 h-8 max-w-full gap-1 px-2 text-xs font-normal pointer-coarse:h-11"
                        aria-label={t("openOnComputer", { name: label })}
                        disabled={handoff.sending}
                        onClick={() => void handoff.offer(entry.tool).then(onHandedOff)}
                      >
                        <Cut>{label}</Cut>
                        <ArrowRightIcon aria-hidden className="size-3 text-muted-foreground" />
                      </Button>
                    ) : (
                      <span className="flex min-h-6 items-center">
                        <Cut>{label}</Cut>
                      </span>
                    )}
                  </li>
                )
              })}
            </ul>
          </section>
        )
      })}
    </div>
  )
}

function Cut({ children }: { children: ReactNode }) {
  return <span className="min-w-0 truncate">{children}</span>
}
