"use client"

import Image from "next/image"
import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { BugIcon, CheckIcon, CopyIcon, LayoutListIcon } from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  APP_NAME,
  APP_VERSION,
  getAppName,
  getBuildInfo,
  getNativeBuildNumber,
  getReleaseChannel,
} from "@/lib/app-metadata"
import type { ReleaseChannel } from "@/lib/app-metadata"
import { isCapacitor, isTauri } from "@/lib/tauri"
import { writeClipboardText } from "@/lib/tauri/clipboard"
import { openUpdateCenter } from "@/lib/updates/open-update-center"
import { useUIStore } from "@/stores/ui/ui-store"

const CHANNEL_VARIANT: Record<ReleaseChannel, "secondary" | "warning" | "outline"> = {
  stable: "secondary",
  rc: "warning",
  beta: "warning",
  alpha: "warning",
  dev: "outline",
}

/**
 * Branded hero header for the About page.
 *
 * Strictly separates identity metadata from actions in one responsive layout:
 * - Desktop (`sm:`+): left column = icon, name, badges, tagline, and quiet
 *   borderless copyable mono version/commit line; right column = aligned action
 *   pair (`Open Update Center` + `Report a problem`).
 * - Mobile (`<sm`): calm centered identity canvas + docked hairline-separated
 *   50/50 bottom action bar (single DOM pair, no duplicated testids).
 */
export function AboutHero() {
  const t = useTranslations("settings.about")
  const tUpdates = useTranslations("updates")
  const requestReportProblem = useUIStore((s) => s.requestReportProblem)
  const [name, setName] = useState(APP_NAME)
  const [nativeBuild, setNativeBuild] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const channel = getReleaseChannel()
  const build = getBuildInfo()
  const isWeb = !isTauri() && !isCapacitor()

  useEffect(() => {
    let cancelled = false
    void getAppName().then((n) => {
      if (!cancelled) setName(n)
    })
    void getNativeBuildNumber().then((b) => {
      if (!cancelled) setNativeBuild(b)
    })
    return () => {
      cancelled = true
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const versionSummary = [
    `v${APP_VERSION}${nativeBuild ? ` (${nativeBuild})` : ""}`,
    build.commit || null,
  ]
    .filter(Boolean)
    .join(" · ")

  const handleCopyVersion = async () => {
    const clipboardText = `${name} ${versionSummary} (${channel})`
    try {
      await writeClipboardText(clipboardText)
      setCopied(true)
      toast.success(t("hero.versionCopied"))
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        setCopied(false)
        copyTimerRef.current = null
      }, 1800)
    } catch (error) {
      toast.error(
        t("hero.versionCopyFailed", {
          error: error instanceof Error ? error.message : String(error),
        })
      )
    }
  }

  return (
    <div
      className="relative isolate overflow-hidden rounded-2xl border border-transparent bg-card shadow-(--card-shadow) text-card-foreground"
      data-testid="about-hero"
    >
      {/* Ambient wash — two blurred primary orbs behind the identity block. */}
      <div
        aria-hidden
        data-ambient-glow
        className="pointer-events-none absolute -top-24 -left-20 -z-10 size-64 rounded-full bg-primary/15 blur-3xl"
      />
      <div
        aria-hidden
        data-ambient-glow
        className="pointer-events-none absolute -right-24 -bottom-28 -z-10 size-72 rounded-full bg-primary/10 blur-3xl"
      />

      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between sm:gap-5 sm:p-7">
        <div className="flex min-w-0 flex-1 flex-col items-center gap-3.5 px-5 pt-6 pb-5 text-center sm:flex-row sm:items-center sm:gap-5 sm:p-0 sm:text-left">
          <Image
            src="/icons/icon-512.png"
            alt={t("iconAlt", { name })}
            width={72}
            height={72}
            className="size-15 shrink-0 rounded-2xl shadow-md ring-1 ring-border sm:size-[72px]"
            unoptimized
            priority
          />
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center justify-center gap-2 sm:justify-start">
              <h2 className="min-w-0 truncate text-xl font-semibold tracking-tight sm:text-2xl">
                {name}
              </h2>
              <Badge variant={CHANNEL_VARIANT[channel]}>{t(`channel.${channel}`)}</Badge>
              {isWeb && (
                <Badge variant="outline" data-testid="about-web-badge">
                  {t("webBadge")}
                </Badge>
              )}
            </div>
            <p className="text-xs text-pretty text-muted-foreground sm:text-sm">{t("tagline")}</p>
            <div className="flex items-center justify-center pt-0.5 sm:justify-start">
              <button
                type="button"
                onClick={() => void handleCopyVersion()}
                aria-label={t("hero.copyVersionAria")}
                data-testid="hero-copy-version"
                className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 font-mono text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:-ml-1.5"
              >
                <span className="text-foreground">{versionSummary}</span>
                {copied ? (
                  <CheckIcon className="size-3.5 text-emerald-500" aria-hidden />
                ) : (
                  <CopyIcon className="size-3.5 opacity-70" aria-hidden />
                )}
              </button>
            </div>
          </div>
        </div>

        {/* Single responsive action bar: docked 50/50 footer on <sm, right-aligned pair on sm+ */}
        <div className="grid shrink-0 grid-cols-2 gap-2 border-t border-border/60 bg-muted/30 px-4 py-3 sm:flex sm:items-center sm:border-t-0 sm:bg-transparent sm:p-0">
          <Button
            type="button"
            size="sm"
            className="min-w-0 px-2.5 sm:px-3"
            onClick={() => openUpdateCenter()}
            data-testid="hero-open-update-center"
          >
            <LayoutListIcon className="me-1.5 size-3.5 shrink-0 sm:size-4" aria-hidden />
            <span className="truncate">{tUpdates("aboutLink")}</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-w-0 px-2.5 sm:px-3"
            onClick={() => requestReportProblem({ surface: "about" })}
            data-testid="hero-report-problem"
          >
            <BugIcon className="me-1.5 size-3.5 shrink-0 sm:size-4" aria-hidden />
            <span className="truncate">{t("system.reportProblem")}</span>
          </Button>
        </div>
      </div>
    </div>
  )
}
