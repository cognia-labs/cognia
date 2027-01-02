"use client"

import { useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useFormatter, useTranslations } from "next-intl"
import { GlobeIcon, MoreHorizontalIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { useWebsiteError } from "@/hooks/external-services/use-website-error"
import type { Website } from "@/hooks/external-services/use-websites"
import { approvedSiteCaller, checkBrowserSite } from "@/lib/browser/site-session"
import {
  browserSiteName,
  listIndependentGrants,
  setBrowserSiteProject,
} from "@/lib/db/browser-sites"
import { setBrowserSitePaused } from "@/lib/external-services/providers/browser"
import { useProjectStore } from "@/stores/project/project-store"
import { WebsiteFormDialog } from "./website-form-dialog"
import { WebsiteRemoveDialog } from "./website-remove-dialog"
import { WebsiteWindow } from "./website-window"

type OpenDialog = "window" | "edit" | "remove"

/** One connected website: whether it can be used now, by whom, and the next step. */
export function WebsiteCard({ website: { site, state, uses } }: { website: Website }) {
  const t = useTranslations("settings.externalServices")
  const format = useFormatter()
  const describe = useWebsiteError()
  const projects = useProjectStore((store) => store.projects)
  const activeProjectId = useProjectStore((store) => store.activeProjectId)
  const [dialog, setDialog] = useState<OpenDialog | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { allowedDomains, allowUploads, projectId = "", readiness } = site.providerRef
  const paused = state === "suspended"
  const name = browserSiteName(site)
  const others = useLiveQuery(
    async () => (paused ? listIndependentGrants(allowedDomains) : []),
    [paused, allowedDomains.join(",")],
    []
  )
  const otherNames = [...new Set(others.map((grant) => grant.workspaceId))].map(
    (id) => projects.find((project) => project.id === id)?.name ?? id
  )
  const projectKnown = projects.some((project) => project.id === projectId)
  const needsPerson = state === "needs-auth" || state === "degraded"

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      await work()
    } catch (cause) {
      setError(describe(cause))
    } finally {
      setBusy(false)
    }
  }
  const check = () =>
    act(async () =>
      checkBrowserSite(site.id, {
        caller: await approvedSiteCaller(),
        workspaceId: activeProjectId ?? undefined,
      })
    )

  return (
    <Card data-testid={`website-${site.id}`}>
      <CardHeader className="pb-2">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-2 text-sm">
              <GlobeIcon className="size-4 shrink-0" />
              <span className="truncate">{name}</span>
            </CardTitle>
            <p className="mt-1 break-words text-xs text-muted-foreground">
              {allowedDomains.join(", ")}
            </p>
          </div>
          <Badge variant={state === "ready" ? "default" : "secondary"}>
            {t(`website.state.${state}`)}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="space-y-1 text-xs text-muted-foreground">
          {state !== "ready" && <p>{t(`website.hint.${state}`)}</p>}
          {readiness && !needsPerson && (
            <p>
              {t("website.checkedAt", {
                when: format.dateTime(new Date(readiness.checkedAt), {
                  dateStyle: "medium",
                  timeStyle: "short",
                }),
                browser: t(`website.error.browser.${readiness.backend}`),
              })}
            </p>
          )}
          {otherNames.length > 0 && (
            <p>{t("website.independent", { workspaces: otherNames.join(", ") })}</p>
          )}
          {uses.length > 0 && (
            <p role="status">{uses.map((use) => t(`website.use.${use}`)).join(" ")}</p>
          )}
          <p>{t(allowUploads ? "website.uploadsOn" : "website.uploadsOff")}</p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`website-workspace-${site.id}`}>{t("website.workspace")}</Label>
          <NativeSelect
            id={`website-workspace-${site.id}`}
            size="sm"
            wrapperClassName="w-full"
            value={projectId}
            disabled={busy}
            onChange={(event) => {
              const next = event.target.value
              void act(() => setBrowserSiteProject(site.id, next || undefined))
            }}
          >
            <NativeSelectOption value="">{t("website.workspaceNone")}</NativeSelectOption>
            {projectId && !projectKnown && (
              <NativeSelectOption value={projectId}>
                {t("website.workspaceGone")}
              </NativeSelectOption>
            )}
            {projects.map((project) => (
              <NativeSelectOption key={project.id} value={project.id}>
                {project.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          {!projectId && (
            <p className="text-xs text-muted-foreground">{t("website.workspaceMissing")}</p>
          )}
        </div>
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {!paused && (
            <>
              <Button
                size="sm"
                variant={needsPerson ? "default" : "outline"}
                disabled={busy}
                onClick={() => {
                  setError(null)
                  setDialog("window")
                }}
              >
                {t(needsPerson ? "website.action.signIn" : "website.action.open")}
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void check()}>
                {t("website.action.check")}
              </Button>
            </>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void act(() => setBrowserSitePaused(site.id, !paused))}
          >
            {t(paused ? "actions.resume" : "actions.pause")}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon-sm" variant="ghost" aria-label={t("website.more", { name })}>
                <MoreHorizontalIcon aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => setDialog("edit")}>
                {t("website.action.edit")}
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onSelect={() => setDialog("remove")}>
                {t("website.action.remove")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </CardContent>
      {dialog === "window" && <WebsiteWindow site={site} onClose={() => setDialog(null)} />}
      {dialog === "edit" && <WebsiteFormDialog site={site} onClose={() => setDialog(null)} />}
      {dialog === "remove" && <WebsiteRemoveDialog site={site} onClose={() => setDialog(null)} />}
    </Card>
  )
}
