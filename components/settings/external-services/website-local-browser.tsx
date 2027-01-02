"use client"

import { useCallback, useEffect, useRef } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { LocalBrowserDialog } from "@/components/browser/local-browser-dialog"
import { LocalBrowserCanvas, useFrameCanvas } from "@/components/browser/local-browser-surface"
import { BrowserNavigationControls } from "@/components/browser/browser-navigation-controls"
import { Button } from "@/components/ui/button"
import { useLocalBrowserSession } from "@/hooks/browser/use-local-browser-session"
import { useLocalFileChooser } from "@/hooks/browser/use-local-file-chooser"
import { useLocalViewport } from "@/hooks/browser/use-local-viewport"
import { useIsomorphicLayoutEffect } from "@/hooks/use-isomorphic-layout-effect"
import type { LocalChromiumEngine } from "@/lib/browser/local-chromium-engine"

/**
 * A website's own Chromium, for the person only: no address bar, no history, no
 * password vault and no agent tools. What they type goes straight to the page.
 */
export function WebsiteLocalBrowser({
  sessionId,
  initialUrl,
  onNavigated,
  onInput,
}: {
  sessionId: string
  /** Absent when the person joins a browser that is at work on a page already. */
  initialUrl?: string
  onNavigated: (url: string) => void
  /** The person clicked or typed here. */
  onInput: () => void
}) {
  const t = useTranslations("settings.externalServices.website.window")
  const canvas = useFrameCanvas()
  const { resetPage, drawFrame } = canvas
  const viewportRef = useRef<HTMLDivElement>(null)
  const session = useLocalBrowserSession({
    backend: "local-chromium",
    attach: sessionId,
    initialUrl,
    onFrame: drawFrame,
  })
  const { engine, pages, activePageId, state, refreshPages } = session
  const page = pages.find((entry) => entry.id === activePageId) ?? pages.find((p) => p.active)
  const pageId = page?.id ?? null
  const url = page?.url
  const ready = state === "ready" && !!engine
  const fail = useCallback(
    (error: unknown) => {
      toast.error(t("failed", { reason: error instanceof Error ? error.message : String(error) }))
    },
    [t]
  )
  const run = (work: (engine: LocalChromiumEngine) => Promise<unknown>) => {
    if (engine) void work(engine).then(refreshPages).catch(fail)
  }

  useLocalFileChooser(sessionId)
  useIsomorphicLayoutEffect(resetPage, [pageId, resetPage])
  useLocalViewport({
    viewportRef,
    canvas,
    sessionId,
    pageId,
    enabled: ready && !session.dialog,
    fitToWidth: false,
    onError: fail,
  })
  useEffect(() => {
    if (url) onNavigated(url)
  }, [url, onNavigated])

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-testid="website-local-browser"
      onPointerDownCapture={onInput}
      onKeyDownCapture={onInput}
    >
      <div
        role="toolbar"
        aria-label={t("toolbar")}
        className="flex h-9 shrink-0 items-center gap-1 border-b px-1"
      >
        <BrowserNavigationControls
          disabled={!ready}
          onBack={() => run((current) => current.back())}
          onForward={() => run((current) => current.forward())}
          onReload={() => run((current) => current.reload())}
        />
        <span className="min-w-0 truncate px-1 text-xs text-muted-foreground">
          {url && URL.canParse(url) ? new URL(url).host : ""}
        </span>
        {pages.length > 1 && (
          // Signing in through another account opens a page of its own.
          <div role="tablist" aria-label={t("pages")} className="ml-auto flex min-w-0 gap-1">
            {pages.map((entry) => (
              <Button
                key={entry.id}
                role="tab"
                size="sm"
                variant={entry.id === pageId ? "secondary" : "ghost"}
                aria-selected={entry.id === pageId}
                className="h-7 max-w-40 text-xs"
                onClick={() => run((current) => current.activatePage(entry.id))}
              >
                <span className="truncate">{entry.title || entry.url}</span>
              </Button>
            ))}
          </div>
        )}
      </div>
      {state === "failed" || state === "closed" ? (
        <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 p-6">
          <p className="max-w-md text-center text-sm text-muted-foreground">
            {state === "closed" ? t("closed") : t("failed", { reason: session.error ?? "" })}
          </p>
          {state === "failed" && (
            <Button size="sm" variant="outline" onClick={session.restart}>
              {t("retry")}
            </Button>
          )}
        </div>
      ) : (
        <div ref={viewportRef} className="relative min-h-0 flex-1 overflow-hidden bg-black">
          <LocalBrowserCanvas
            canvas={canvas}
            sessionId={sessionId}
            pageId={pageId ?? undefined}
            ready={ready && !session.dialog}
            label={t("canvas")}
            onError={fail}
          />
        </div>
      )}
      <LocalBrowserDialog
        dialog={session.dialog}
        onAnswer={(answer) => {
          session.dismissDialog()
          run((current) => current.handleDialog(answer))
        }}
      />
    </div>
  )
}
