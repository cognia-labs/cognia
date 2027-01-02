"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { RemoteBrowserPreview } from "@/components/browser/remote-browser-preview"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"
import { useWebsiteError } from "@/hooks/external-services/use-website-error"
import {
  approvedSiteCaller,
  checkBrowserSite,
  openSiteWindow,
  siteSessionsStore,
  type SiteWindow,
} from "@/lib/browser/site-session"
import { browserSiteName, type BrowserSite } from "@/lib/db/browser-sites"
import { useProjectStore } from "@/stores/project/project-store"
import { WebsiteLocalBrowser } from "./website-local-browser"

/** Where the person starts: the page that was last confirmed, or the sign-in page. */
function startUrl({ status, providerRef }: BrowserSite): string {
  const { readiness, loginStartUrl, allowedDomains } = providerRef
  return status === "connected" && readiness
    ? readiness.url
    : (loginStartUrl ?? `https://${allowedDomains[0]}/`)
}

/**
 * A website in its own browser, for the person to sign in or to do a step that
 * is theirs. They say when they are signed in. Whether that holds is decided by
 * a check that opens the website again after this window let go of it.
 */
export function WebsiteWindow({ site, onClose }: { site: BrowserSite; onClose: () => void }) {
  const t = useTranslations("settings.externalServices.website")
  const describe = useWebsiteError()
  const workspaceId = useProjectStore((state) => state.activeProjectId) ?? undefined
  // Joining a browser that is at work must not take it to another page.
  const [joined] = useState(() => (siteSessionsStore.getState().uses[site.id]?.length ?? 0) > 0)
  const [start] = useState(() => startUrl(site))
  const [view, setView] = useState<SiteWindow | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [checking, setChecking] = useState(false)
  const [problem, setProblem] = useState<"signedOut" | "moved" | { cause: unknown } | null>(null)
  const pageUrl = useRef<string | undefined>(undefined)
  const name = browserSiteName(site)
  const signsIn = site.providerRef.loginStartUrl !== undefined

  useEffect(() => {
    let current = true
    const opening = openSiteWindow(site.id, { workspaceId })
    opening.then(
      (opened) => current && setView(opened),
      (cause: unknown) => current && setProblem({ cause })
    )
    return () => {
      current = false
      setView(null)
      void opening.then((opened) => opened.release()).catch(() => undefined)
    }
    // `attempt` opens the website again after a check or a failure.
  }, [site.id, workspaceId, attempt])

  const onNavigated = useCallback((url: string) => {
    pageUrl.current = url
  }, [])

  const confirm = async () => {
    const signedInUrl = pageUrl.current
    setProblem(null)
    setChecking(true)
    try {
      const caller = await approvedSiteCaller()
      await view?.release()
      const checked = await checkBrowserSite(site.id, { caller, workspaceId, signedInUrl })
      if (checked.status === "connected") {
        toast.success(t("window.confirmed", { name }))
        onClose()
        return
      }
      setProblem(checked.status === "degraded" ? "moved" : "signedOut")
    } catch (cause) {
      setProblem({ cause })
    }
    setView(null)
    setChecking(false)
    setAttempt((value) => value + 1)
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !checking && onClose()}>
      <DialogContent
        className="flex h-[85dvh] flex-col gap-3 sm:max-w-5xl"
        // Escape belongs to the page: it closes menus and dialogs of the website.
        onEscapeKeyDown={(event) => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>{name}</DialogTitle>
          <DialogDescription>
            {t(joined ? "window.joinedHint" : signsIn ? "window.signInHint" : "window.openHint")}
          </DialogDescription>
        </DialogHeader>
        {problem && (
          <p role="alert" className="text-sm text-destructive">
            {typeof problem === "string" ? t(`window.${problem}`) : describe(problem.cause)}
          </p>
        )}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border">
          {checking || !view ? (
            <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
              {checking || !problem ? (
                <p role="status" className="flex items-center gap-2">
                  <Spinner />
                  {t(checking ? "window.checking" : "window.opening")}
                </p>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setProblem(null)
                    setAttempt((value) => value + 1)
                  }}
                >
                  {t("window.retry")}
                </Button>
              )}
            </div>
          ) : view.backend === "local-chromium" ? (
            <WebsiteLocalBrowser
              sessionId={view.sessionId}
              initialUrl={joined ? undefined : start}
              onNavigated={onNavigated}
              onInput={view.takeOver}
            />
          ) : (
            <RemoteBrowserPreview
              chatSessionId={view.chatSessionId}
              workspaceId={view.workspaceId}
              grantWorkspaceId={site.providerRef.workspaceId}
              profileId={site.providerRef.profileId}
              initialUrl={joined ? undefined : start}
              onNavigated={onNavigated}
            />
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={checking} onClick={onClose}>
            {t("window.close")}
          </Button>
          {!joined && (
            <Button disabled={checking || !view} onClick={() => void confirm()}>
              {t(signsIn ? "window.confirm" : "window.confirmOpen")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
