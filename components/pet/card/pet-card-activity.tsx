"use client"

// The activity tray in the card (ADR-0273 §8): a bell that lists what needs the
// person, what is unread and what is working, across everything but the pet's
// own conversation. The main window builds the list; a row opens its work
// there, and unread work can be marked as seen from here.

import { useState } from "react"
import { useFormatter, useNow, useTranslations } from "next-intl"
import { BellIcon, CheckCheckIcon, CheckIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { PetCardSession } from "@/hooks/pet/use-pet-card-session"
import {
  PET_ACTIVITY_SECTIONS,
  type PetActivity,
  type PetActivityRow,
  type PetActivitySection,
} from "@/lib/pet/activity/tray"
import { cn } from "@/lib/utils"

const SECTION_DOT: Record<PetActivitySection, string> = {
  "needs-you": "bg-amber-500",
  unread: "bg-primary",
  working: "bg-emerald-500",
}

const BADGE_MAX = 99

export interface PetCardActivityProps {
  activity: PetActivity
  request: PetCardSession["request"]
  onError(error: unknown): void
}

export function PetCardActivity({ activity, request, onError }: PetCardActivityProps) {
  const t = useTranslations("pet.card.activity")
  const format = useFormatter()
  const now = useNow({ updateInterval: 60_000 })
  const [open, setOpen] = useState(false)
  const { counts, rows } = activity
  // What waits for the person; running work alone draws no number.
  const waiting = counts["needs-you"] + counts.unread
  const total = waiting + counts.working

  const openRow = (row: PetActivityRow) => {
    setOpen(false)
    void request("openActivity", { rowId: row.id }).catch(onError)
  }
  const clear = (cleared: readonly PetActivityRow[]) =>
    void request("clearActivity", { rowIds: cleared.map((row) => row.id) }).catch(onError)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          size="icon"
          variant="ghost"
          className="relative size-7"
          aria-label={
            total === 0
              ? t("label")
              : t("labelCount", {
                  needsYou: counts["needs-you"],
                  unread: counts.unread,
                  working: counts.working,
                })
          }
          title={t("label")}
          data-testid="pet-card-activity"
        >
          <BellIcon className="size-4" aria-hidden />
          {waiting > 0 ? (
            <span
              className={cn(
                "absolute -top-0.5 -right-0.5 min-w-3.5 rounded-full px-0.5 text-center text-[9px] leading-3.5 font-semibold tabular-nums",
                counts["needs-you"] > 0
                  ? "bg-amber-500 text-black"
                  : "bg-primary text-primary-foreground"
              )}
              aria-hidden
              data-testid="pet-card-activity-badge"
            >
              {waiting > BADGE_MAX ? `${BADGE_MAX}+` : waiting}
            </span>
          ) : counts.working > 0 ? (
            <span
              className={cn("absolute top-1 right-1 size-1.5 rounded-full", SECTION_DOT.working)}
              aria-hidden
              data-testid="pet-card-activity-working"
            />
          ) : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        collisionPadding={8}
        className="flex max-h-[min(26rem,var(--radix-popover-content-available-height))] w-[min(20rem,calc(100vw-1rem))] flex-col gap-0 p-0"
        aria-label={t("title")}
        data-testid="pet-card-activity-tray"
      >
        {rows.length === 0 ? (
          <p className="p-4 text-center text-xs text-pretty text-muted-foreground">{t("empty")}</p>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {PET_ACTIVITY_SECTIONS.map((section) => {
              const listed = rows.filter((row) => row.section === section)
              if (listed.length === 0) return null
              const hidden = counts[section] - listed.length
              const headingId = `pet-activity-${section}`
              return (
                <section
                  key={section}
                  aria-labelledby={headingId}
                  className="pb-1"
                  data-testid={`pet-card-activity-${section}`}
                >
                  <div className="flex items-center gap-1.5 px-1.5 py-1">
                    <h3
                      id={headingId}
                      className="flex-1 text-2xs font-medium text-muted-foreground"
                    >
                      {t(`section.${section}`)}{" "}
                      <span className="tabular-nums">{counts[section]}</span>
                    </h3>
                    {section === "unread" ? (
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-6"
                        aria-label={t("clearAll")}
                        title={t("clearAll")}
                        onClick={() => clear(listed)}
                        data-testid="pet-card-activity-clear-all"
                      >
                        <CheckCheckIcon className="size-3.5" aria-hidden />
                      </Button>
                    ) : null}
                  </div>
                  <ul>
                    {listed.map((row) => {
                      const title = row.title || t("untitled")
                      return (
                        <li key={row.id} className="group flex items-center gap-1">
                          <button
                            type="button"
                            className="flex min-w-0 flex-1 items-start gap-2 rounded-md px-1.5 py-1.5 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                            title={t("open", { title })}
                            onClick={() => openRow(row)}
                            data-testid="pet-card-activity-row"
                            data-section={section}
                          >
                            <span
                              className={cn(
                                "mt-1.5 size-1.5 shrink-0 rounded-full",
                                row.state === "failed" ? "bg-destructive" : SECTION_DOT[section]
                              )}
                              aria-hidden
                            />
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-xs font-medium">{title}</span>
                              <span className="block truncate text-2xs text-muted-foreground">
                                {t(`kind.${row.kind}`)} · {t(`state.${row.state}`)} ·{" "}
                                {format.relativeTime(
                                  new Date(Math.min(row.at, now.getTime())),
                                  now
                                )}
                              </span>
                            </span>
                          </button>
                          {section === "unread" ? (
                            <Button
                              size="icon"
                              variant="ghost"
                              className="size-6 shrink-0"
                              aria-label={t("clear")}
                              title={t("clear")}
                              onClick={() => clear([row])}
                              data-testid="pet-card-activity-clear"
                            >
                              <CheckIcon className="size-3.5" aria-hidden />
                            </Button>
                          ) : null}
                        </li>
                      )
                    })}
                  </ul>
                  {hidden > 0 ? (
                    <p className="px-1.5 pb-1 text-2xs text-muted-foreground">
                      {t("more", { count: hidden })}
                    </p>
                  ) : null}
                </section>
              )
            })}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
