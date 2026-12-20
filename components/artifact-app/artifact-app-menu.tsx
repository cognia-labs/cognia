"use client"

/**
 * The Artifact App menu in the artifact panel's action row: the `artifact-app`
 * module's contribution to `artifact.actions` (ADR-0261 §6). The panel passes
 * the shown artifact as `context.artifactId`.
 *
 * It appears for HTML and React artifacts where apps are offered (the desktop
 * shell on a released platform, the local runtime target), and for any
 * artifact that is already installed, so an app made before the flag went
 * off can still be managed. Where apps are not offered (`flag.ts`: every build
 * today, since the native side is not built) it says why under the app's name
 * and leaves "Finish installing" inert, as the settings section does.
 */

import { useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { AppWindow } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { publicationKindOf } from "@/lib/artifacts/publications"
import { currentArtifactAppsUnavailableReason } from "@/lib/artifact-app/flag"
import { renderIconPng } from "@/lib/artifact-app/icon"
import { inStandaloneTarget } from "@/lib/artifact-app/installs"
import { hostArtifactAppNative } from "@/lib/artifact-app/native"
import { completeInstall, uninstallApp } from "@/lib/artifact-app/operations"
import { requestPublishDialog } from "@/lib/artifact-app/requests"
import type { ModuleSlotProps } from "@/lib/modules/manifest-types"
import { settingsHref } from "@/lib/settings/deep-link"
import { useArtifactStore } from "@/stores/artifact/artifact-store"

import { InstallDialog } from "./install-dialog"
import { artifactAppErrorKey, useArtifactAppInstall } from "./use-artifact-app"

export default function ArtifactAppMenu({ context }: ModuleSlotProps) {
  const artifactId = typeof context?.artifactId === "string" ? context.artifactId : undefined
  const artifact = useArtifactStore((state) =>
    artifactId ? state.artifacts[artifactId] : undefined
  )
  const install = useArtifactAppInstall(artifactId)
  const t = useTranslations("artifactApp")
  const router = useRouter()
  const [installing, setInstalling] = useState(false)

  if (!artifact || install === null) return null
  const unavailable = currentArtifactAppsUnavailableReason()
  const offered =
    unavailable === null && inStandaloneTarget() && publicationKindOf(artifact.type) !== null
  if (!install && !offered) return null

  const run = (action: () => Promise<unknown>) => {
    action().catch((error: unknown) => toast.error(t(artifactAppErrorKey(error))))
  }
  const native = hostArtifactAppNative()

  return (
    <>
      <DropdownMenu
        onOpenChange={(open) => {
          if (
            open &&
            install &&
            install.state !== "installing" &&
            install.state !== "removing" &&
            offered
          )
            void import("./publish-dialog").catch(() => undefined)
        }}
      >
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1 px-2"
            aria-label={t("menu.triggerLabel")}
            data-testid="artifact-app-menu-trigger"
          >
            <AppWindow className="size-4" aria-hidden />
            <span className="hidden sm:inline">{t("menu.trigger")}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60">
          {install ? (
            <>
              <DropdownMenuLabel className="break-words font-normal text-muted-foreground">
                {install.state === "disabled"
                  ? t("menu.disabled")
                  : t("menu.installedAs", { name: install.displayName })}
              </DropdownMenuLabel>
              {unavailable ? (
                <DropdownMenuLabel
                  className="break-words pt-0 text-xs font-normal text-muted-foreground"
                  data-testid="artifact-app-menu-unavailable"
                >
                  {t(`menu.unavailable.${unavailable}`)}
                </DropdownMenuLabel>
              ) : null}
              <DropdownMenuSeparator />
            </>
          ) : null}
          {!install ? (
            <DropdownMenuItem onSelect={() => setInstalling(true)}>
              {t("menu.install")}
            </DropdownMenuItem>
          ) : install.state === "installing" ? (
            <DropdownMenuItem
              disabled={!offered}
              onSelect={() =>
                run(() => completeInstall(install.installId, { native, renderIcon: renderIconPng }))
              }
            >
              {t("menu.finishInstall")}
            </DropdownMenuItem>
          ) : install.state === "removing" ? (
            <DropdownMenuItem
              onSelect={() => run(() => uninstallApp(install.installId, { native }))}
            >
              {t("menu.finishUninstall")}
            </DropdownMenuItem>
          ) : offered ? (
            <DropdownMenuItem onSelect={() => requestPublishDialog(artifact.id)}>
              {t("menu.publish")}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem onSelect={() => router.push(settingsHref("artifact-apps"))}>
            {t("menu.manage")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <InstallDialog artifact={artifact} open={installing} onOpenChange={setInstalling} />
    </>
  )
}
