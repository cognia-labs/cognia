"use client"

import { useId, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useFormatter, useTranslations } from "next-intl"
import { MoreHorizontalIcon } from "lucide-react"

import { LocalChromiumInstall } from "@/components/browser/local-chromium-install"
import { FactList, FactRow } from "@/components/surface/fact-list"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Switch } from "@/components/ui/switch"
import { useLocalBrowser } from "@/hooks/browser/use-local-browser"
import type { ServiceEntry } from "@/hooks/external-services/use-service-entries"
import { useWebsiteError } from "@/hooks/external-services/use-website-error"
import { approvedSiteCaller, checkBrowserSite } from "@/lib/browser/site-session"
import { listIndependentGrants, setBrowserSiteProject } from "@/lib/db/browser-sites"
import { setBrowserSitePaused } from "@/lib/external-services/providers/browser"
import { useProjectStore } from "@/stores/project/project-store"
import {
  ServiceDetailFrame,
  ServiceError,
  ServiceNote,
  ServiceSection,
} from "./service-detail-frame"
import { WebsiteFormDialog } from "./website-form-dialog"
import { WebsiteRemoveDialog } from "./website-remove-dialog"
import { WebsiteWindow } from "./website-window"

type OpenDialog = "window" | "edit" | "remove"

/** One connected website: whether it can be used now, by whom, and the next step. */
export function WebsiteDetail({ entry }: { entry: Extract<ServiceEntry, { kind: "website" }> }) {
  const t = useTranslations("settings.externalServices")
  const format = useFormatter()
  const describe = useWebsiteError()
  const id = useId()
  const local = useLocalBrowser()
  const projects = useProjectStore((store) => store.projects)
  const activeProjectId = useProjectStore((store) => store.activeProjectId)
  const [dialog, setDialog] = useState<OpenDialog | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { site, state, uses } = entry.website
  const {
    allowedDomains,
    allowUploads,
    loginStartUrl,
    projectId = "",
    readiness,
  } = site.providerRef
  const paused = state === "suspended"
  const others = useLiveQuery(
    async () => (paused ? listIndependentGrants(allowedDomains) : []),
    [paused, allowedDomains.join(",")],
    []
  )
  const otherNames = [...new Set(others.map((grant) => grant.workspaceId))].map(
    (workspace) => projects.find((project) => project.id === workspace)?.name ?? workspace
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
    <ServiceDetailFrame
      entry={entry}
      testId={`website-${site.id}`}
      actions={
        <>
          {!paused && (
            <>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void check()}>
                {t("website.action.check")}
              </Button>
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
            </>
          )}
          <Switch
            checked={!paused}
            disabled={busy}
            aria-label={t("detail.use", { name: entry.name })}
            onCheckedChange={(on) => void act(() => setBrowserSitePaused(site.id, !on))}
          />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t("detail.more", { name: entry.name })}
              >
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
        </>
      }
    >
      {(error !== null || state !== "ready" || uses.length > 0) && (
        <div className="space-y-2">
          {error !== null && <ServiceError>{error}</ServiceError>}
          {state !== "ready" && (
            <ServiceNote tone={entry.tone}>
              <p>{t(`website.hint.${state}`)}</p>
              {otherNames.length > 0 && (
                <p>{t("website.independent", { workspaces: otherNames.join(", ") })}</p>
              )}
            </ServiceNote>
          )}
          {uses.length > 0 && (
            <ServiceNote>{uses.map((use) => t(`website.use.${use}`)).join(" ")}</ServiceNote>
          )}
        </div>
      )}

      {local.supported && local.status && !local.status.installed && (
        // Chats on this computer open a website only in Cognia's own Chromium.
        <ServiceNote>
          <p>{t("website.needsChromium")}</p>
          <LocalChromiumInstall local={local} />
        </ServiceNote>
      )}

      <ServiceSection id="website-access" title={t("website.access")}>
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
          <div className="min-w-0 flex-1 basis-60">
            <label htmlFor={`${id}-workspace`} className="text-xs font-medium">
              {t("website.workspace")}
            </label>
            <p id={`${id}-workspace-hint`} className="text-xs text-muted-foreground">
              {t(projectId ? "website.workspaceHint" : "website.workspaceMissing")}
            </p>
          </div>
          <NativeSelect
            id={`${id}-workspace`}
            size="sm"
            wrapperClassName="w-full @md/console-card:w-56"
            aria-describedby={`${id}-workspace-hint`}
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
        </div>
      </ServiceSection>

      <ServiceSection id="website-facts" title={t("detail.facts")}>
        <FactList>
          <FactRow label={t("website.domains")} mono>
            {allowedDomains.join(", ")}
          </FactRow>
          <FactRow label={t("website.loginUrl")} mono={Boolean(loginStartUrl)}>
            {loginStartUrl || t("website.noLogin")}
          </FactRow>
          <FactRow label={t("website.uploadsFact")}>
            {t(allowUploads ? "detail.allowed" : "detail.notAllowed")}
          </FactRow>
          <FactRow label={t("website.lastCheck")}>
            {readiness && !needsPerson
              ? t("website.checkedAt", {
                  when: format.dateTime(new Date(readiness.checkedAt), {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }),
                  browser: t(`website.error.browser.${readiness.backend}`),
                })
              : t("detail.never")}
          </FactRow>
        </FactList>
      </ServiceSection>

      {dialog === "window" && <WebsiteWindow site={site} onClose={() => setDialog(null)} />}
      {dialog === "edit" && <WebsiteFormDialog site={site} onClose={() => setDialog(null)} />}
      {dialog === "remove" && <WebsiteRemoveDialog site={site} onClose={() => setDialog(null)} />}
    </ServiceDetailFrame>
  )
}
