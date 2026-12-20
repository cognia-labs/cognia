"use client"

/**
 * Settings → Artifact Apps (ADR-0261 §2, §3, §7): every app installed on this
 * computer, with what each runs, and the actions that keep it healthy —
 * publish, roll back (code, or code and data), repair the OS entry, export
 * and import its data, finish an interrupted install or uninstall, and
 * uninstall.
 *
 * When this build or platform does not offer apps, the section says why and
 * still lists the apps made earlier, so their data can be exported and they
 * can be removed.
 */

import { useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { AppWindow, MoreHorizontal } from "lucide-react"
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
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { SettingsAlert, SettingsEmptyState } from "@/components/settings/common/settings-section"
import type { StorageEntry } from "@/lib/artifacts/runtime/storage-protocol"
import { exportAppData, parseAppDataImport } from "@/lib/artifact-app/data"
import { currentArtifactAppsUnavailableReason } from "@/lib/artifact-app/flag"
import { renderIconPng } from "@/lib/artifact-app/icon"
import { hostArtifactAppNative } from "@/lib/artifact-app/native"
import {
  completeInstall,
  importAppData,
  repairEntry,
  rollbackApp,
  uninstallApp,
} from "@/lib/artifact-app/operations"
import { requestPublishDialog } from "@/lib/artifact-app/requests"
import { saveFileAs } from "@/lib/files/file-bridge"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import type { ArtifactAppInstall } from "@/types/artifact-app/install"

import { AppIcon } from "./app-icon"
import { artifactAppErrorKey, useArtifactAppInstalls, usePublication } from "./use-artifact-app"

export default function ArtifactAppsSection() {
  const t = useTranslations("artifactApp.section")
  const installs = useArtifactAppInstalls()
  const unavailable = currentArtifactAppsUnavailableReason()

  return (
    <div className="flex min-w-0 flex-col gap-5" data-testid="artifact-apps-section">
      <div className="min-w-0 space-y-1">
        <h2 className="flex items-center gap-2 text-base font-semibold tracking-tight">
          <AppWindow className="size-4 text-muted-foreground" aria-hidden />
          {t("title")}
        </h2>
        <p className="text-xs text-pretty text-muted-foreground">{t("description")}</p>
      </div>
      {unavailable ? <SettingsAlert>{t(`unavailable.${unavailable}`)}</SettingsAlert> : null}
      {installs === null ? null : installs.length === 0 ? (
        <SettingsEmptyState
          icon={<AppWindow aria-hidden />}
          title={t("emptyTitle")}
          description={t("emptyDescription")}
        />
      ) : (
        <ul className="flex flex-col divide-y rounded-lg border" data-testid="artifact-apps-list">
          {installs.map((install) => (
            <InstallRow key={install.installId} install={install} offered={unavailable === null} />
          ))}
        </ul>
      )}
    </div>
  )
}

type Pending = { kind: "uninstall" } | { kind: "import"; entries: StorageEntry[] } | null

function InstallRow({ install, offered }: { install: ArtifactAppInstall; offered: boolean }) {
  const t = useTranslations("artifactApp")
  const source = useArtifactStore((state) => state.artifacts[install.artifactId])
  const publication = usePublication(install.publicationId)
  const [pending, setPending] = useState<Pending>(null)
  const [busy, setBusy] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const native = hostArtifactAppNative()
  const settled = install.state === "installed" || install.state === "disabled"

  const run = async (action: () => Promise<unknown>, doneKey?: string) => {
    setBusy(true)
    try {
      await action()
      if (doneKey) toast.success(t(doneKey, { name: install.displayName }))
    } catch (error) {
      toast.error(t(artifactAppErrorKey(error)))
    } finally {
      setBusy(false)
    }
  }

  const exportData = () =>
    run(async () => {
      const file = await exportAppData(install.artifactId, install.displayName)
      const saved = await saveFileAs({
        defaultName: `${install.displayName}.cognia-app-data.json`,
        content: JSON.stringify(file, null, 2),
        filters: [{ name: "JSON", extensions: ["json"] }],
      })
      if (saved) toast.success(t("section.exportDone"))
    })

  return (
    <li className="flex items-center gap-3 p-3" data-testid="artifact-app-row">
      <AppIcon icon={install.icon} size={36} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-sm font-medium">{install.displayName}</span>
          <Badge variant={install.state === "installed" ? "secondary" : "outline"}>
            {t(`section.state.${install.state}`)}
          </Badge>
        </div>
        <p className="truncate text-xs text-muted-foreground">
          {publication
            ? t("section.publishedVersion", { version: publication.sourceVersion })
            : null}
          {!source ? (
            <> · {t("section.sourceMissing")}</>
          ) : publication && source.version !== publication.sourceVersion ? (
            <> · {t("section.sourceAhead")}</>
          ) : null}
        </p>
      </div>
      <DropdownMenu
        onOpenChange={(open) => {
          if (open && settled && offered && source)
            void import("./publish-dialog").catch(() => undefined)
        }}
      >
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8"
            disabled={busy}
            aria-label={t("section.actions", { name: install.displayName })}
          >
            <MoreHorizontal className="size-4" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          {install.state === "installing" ? (
            <DropdownMenuItem
              disabled={!offered}
              onSelect={() =>
                void run(() =>
                  completeInstall(install.installId, { native, renderIcon: renderIconPng })
                )
              }
            >
              {t("section.finishInstall")}
            </DropdownMenuItem>
          ) : null}
          {install.state === "removing" ? (
            <DropdownMenuItem
              onSelect={() =>
                void run(() => uninstallApp(install.installId, { native }), "section.uninstallDone")
              }
            >
              {t("section.finishUninstall")}
            </DropdownMenuItem>
          ) : null}
          {settled && offered && source ? (
            <DropdownMenuItem onSelect={() => requestPublishDialog(install.artifactId)}>
              {t("section.publish")}
            </DropdownMenuItem>
          ) : null}
          {settled && install.fallbackPublicationId ? (
            <>
              <DropdownMenuItem
                onSelect={() =>
                  void run(
                    () => rollbackApp(install.installId, { withData: false }),
                    "section.rollbackDone"
                  )
                }
              >
                {t("section.rollbackCode")}
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() =>
                  void run(
                    () => rollbackApp(install.installId, { withData: true }),
                    "section.rollbackDone"
                  )
                }
              >
                {t("section.rollbackCodeAndData")}
              </DropdownMenuItem>
            </>
          ) : null}
          {settled && offered ? (
            <DropdownMenuItem
              onSelect={() =>
                void run(
                  () => repairEntry(install.installId, { native, renderIcon: renderIconPng }),
                  "section.repairDone"
                )
              }
            >
              {t("section.repair")}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => void exportData()}>
            {t("section.exportData")}
          </DropdownMenuItem>
          {settled ? (
            <DropdownMenuItem onSelect={() => fileRef.current?.click()}>
              {t("section.importData")}
            </DropdownMenuItem>
          ) : null}
          {install.state !== "removing" ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => setPending({ kind: "uninstall" })}
              >
                {t("section.uninstall")}
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      <input
        ref={fileRef}
        type="file"
        accept="application/json,.json"
        className="hidden"
        data-testid="artifact-app-import-file"
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ""
          if (!file) return
          void file
            .text()
            .then((text) => parseAppDataImport(JSON.parse(text), install.artifactId))
            .catch(() => ({ error: "invalid_file" as const }))
            .then((parsed) => {
              if ("error" in parsed) toast.error(t(artifactAppErrorKey(parsed.error)))
              else setPending({ kind: "import", entries: parsed.entries })
            })
        }}
      />
      <AlertDialog open={pending !== null} onOpenChange={(open) => !open && setPending(null)}>
        {pending ? (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle className="break-words">
                {pending.kind === "uninstall"
                  ? t("section.uninstallTitle", { name: install.displayName })
                  : t("section.importTitle", { name: install.displayName })}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {pending.kind === "uninstall"
                  ? t("section.uninstallDescription")
                  : t("section.importDescription", { count: pending.entries.length })}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t("section.cancel")}</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                onClick={() => {
                  const chosen = pending
                  setPending(null)
                  if (chosen.kind === "uninstall") {
                    void run(
                      () => uninstallApp(install.installId, { native }),
                      "section.uninstallDone"
                    )
                  } else {
                    void run(
                      () => importAppData(install.installId, chosen.entries, { native }),
                      "section.importDone"
                    )
                  }
                }}
              >
                {pending.kind === "uninstall"
                  ? t("section.uninstallConfirm")
                  : t("section.importConfirm")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        ) : null}
      </AlertDialog>
    </li>
  )
}
