"use client"

import { useId, useState, type FormEvent } from "react"
import { useTranslations } from "next-intl"
import { PlusIcon } from "lucide-react"
import { toast } from "sonner"

import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Switch } from "@/components/ui/switch"
import { useWebsiteError } from "@/hooks/external-services/use-website-error"
import { useWebsites } from "@/hooks/external-services/use-websites"
import type { BrowserSite } from "@/lib/db/browser-sites"
import { connectBrowserSite, editBrowserSite } from "@/lib/external-services/providers/browser"
import { useProjectStore } from "@/stores/project/project-store"

/** The button that connects a website, with its form. */
export function ConnectWebsiteButton() {
  const t = useTranslations("settings.externalServices")
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button onClick={() => setOpen(true)}>
        <PlusIcon className="mr-2 size-4" />
        {t("website.connect")}
      </Button>
      {open && <WebsiteFormDialog onClose={() => setOpen(false)} />}
    </>
  )
}

/** What a person enters about a website: for a new one, or to change `site`. */
export function WebsiteFormDialog({ site, onClose }: { site?: BrowserSite; onClose: () => void }) {
  const t = useTranslations("settings.externalServices")
  const describe = useWebsiteError()
  const id = useId()
  const { kept } = useWebsites()
  const projects = useProjectStore((state) => state.projects)
  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  const [name, setName] = useState(site?.accountLabel ?? "")
  const [domains, setDomains] = useState(site?.providerRef.allowedDomains.join(", ") ?? "")
  const [loginStartUrl, setLoginStartUrl] = useState(site?.providerRef.loginStartUrl ?? "")
  const [allowUploads, setAllowUploads] = useState(site?.providerRef.allowUploads ?? false)
  const [projectId, setProjectId] = useState(activeProjectId ?? "")
  const [keptProfileId, setKeptProfileId] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setSubmitting(true)
    setError(null)
    const details = { name, domains: domains.split(","), loginStartUrl, allowUploads }
    try {
      if (site) {
        await editBrowserSite(site.id, details)
      } else {
        await connectBrowserSite({
          ...details,
          runtimeTargetId: "local",
          projectId: projectId || undefined,
          keptProfileId: keptProfileId || undefined,
        })
        toast.success(t(loginStartUrl.trim() ? "website.connected" : "website.connectedOpen"))
      }
      onClose()
    } catch (cause) {
      setError(describe(cause))
      setSubmitting(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !submitting && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {site ? t("website.editTitle", { name: site.accountLabel ?? "" }) : t("website.title")}
          </DialogTitle>
          <DialogDescription>{t("website.description")}</DialogDescription>
        </DialogHeader>
        <form id={id} className="space-y-4" onSubmit={(event) => void submit(event)}>
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-name`}>{t("website.name")}</Label>
            <Input
              id={`${id}-name`}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t("website.namePlaceholder")}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-domains`}>{t("website.domains")}</Label>
            <Input
              id={`${id}-domains`}
              value={domains}
              onChange={(event) => setDomains(event.target.value)}
              placeholder={t("website.domainsPlaceholder")}
              aria-describedby={`${id}-domains-hint`}
            />
            <p id={`${id}-domains-hint`} className="text-xs text-muted-foreground">
              {t("website.domainsHint")}
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-login`}>{t("website.loginUrl")}</Label>
            <Input
              id={`${id}-login`}
              value={loginStartUrl}
              onChange={(event) => setLoginStartUrl(event.target.value)}
              placeholder={t("website.loginUrlPlaceholder")}
              aria-describedby={`${id}-login-hint`}
            />
            <p id={`${id}-login-hint`} className="text-xs text-muted-foreground">
              {t("website.loginUrlHint")}
            </p>
          </div>
          {!site && (
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-workspace`}>{t("website.workspace")}</Label>
              <NativeSelect
                id={`${id}-workspace`}
                value={projectId}
                onChange={(event) => setProjectId(event.target.value)}
                wrapperClassName="w-full"
                aria-describedby={`${id}-workspace-hint`}
              >
                <NativeSelectOption value="">{t("website.workspaceNone")}</NativeSelectOption>
                {projects.map((project) => (
                  <NativeSelectOption key={project.id} value={project.id}>
                    {project.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <p id={`${id}-workspace-hint`} className="text-xs text-muted-foreground">
                {t("website.workspaceHint")}
              </p>
            </div>
          )}
          {!site && kept.length > 0 && (
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-kept`}>{t("website.kept.field")}</Label>
              <NativeSelect
                id={`${id}-kept`}
                value={keptProfileId}
                onChange={(event) => setKeptProfileId(event.target.value)}
                wrapperClassName="w-full"
              >
                <NativeSelectOption value="">{t("website.kept.none")}</NativeSelectOption>
                {kept.map((profile) => (
                  <NativeSelectOption key={profile.id} value={profile.id}>
                    {t("website.kept.option", { name: profile.name })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}
          <Surface className="flex items-center justify-between gap-3 rounded-lg border border-transparent bg-muted/50 p-3">
            <div>
              <Label htmlFor={`${id}-uploads`}>{t("website.uploads")}</Label>
              <p className="text-xs text-muted-foreground">{t("website.uploadsHint")}</p>
            </div>
            <Switch id={`${id}-uploads`} checked={allowUploads} onCheckedChange={setAllowUploads} />
          </Surface>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </form>
        <DialogFooter>
          <Button variant="outline" disabled={submitting} onClick={onClose}>
            {t("actions.cancel")}
          </Button>
          <Button type="submit" form={id} disabled={submitting || !name.trim() || !domains.trim()}>
            {submitting
              ? t("actions.connecting")
              : t(site ? "website.action.save" : "actions.create")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
