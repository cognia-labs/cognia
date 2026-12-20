"use client"

/**
 * "Install as an Artifact App" (ADR-0261 §1, §6): name and icon, then one
 * publish plus the OS entry. The source version the person saw is what gets
 * published; if the artifact changes before they confirm, the install is
 * refused rather than shipping something they did not look at.
 */

import { useId, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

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
import { defaultIcon, renderIconPng } from "@/lib/artifact-app/icon"
import { hostArtifactAppNative } from "@/lib/artifact-app/native"
import { installArtifactApp } from "@/lib/artifact-app/operations"
import type { Artifact } from "@cognia/plugin-contract/types/artifact/artifact"
import type { ArtifactAppIcon } from "@/types/artifact-app/install"

import { AppIconPicker } from "./app-icon"
import { artifactAppErrorKey } from "./use-artifact-app"

export function InstallDialog({
  artifact,
  open,
  onOpenChange,
}: {
  artifact: Artifact
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* Keyed so each opening starts from the artifact as it is now. */}
      {open ? (
        <InstallForm key={artifact.id} artifact={artifact} onDone={() => onOpenChange(false)} />
      ) : null}
    </Dialog>
  )
}

function InstallForm({ artifact, onDone }: { artifact: Artifact; onDone: () => void }) {
  const t = useTranslations("artifactApp")
  const nameId = useId()
  const [name, setName] = useState(artifact.title)
  const [icon, setIcon] = useState<ArtifactAppIcon>(() => defaultIcon(artifact.title, artifact.id))
  // The version on screen when the dialog opened is the one confirmed.
  const [sourceVersion] = useState(artifact.version)
  const [busy, setBusy] = useState(false)

  const install = async () => {
    setBusy(true)
    try {
      const installed = await installArtifactApp(
        { artifactId: artifact.id, expectedSourceVersion: sourceVersion, displayName: name, icon },
        { native: hostArtifactAppNative(), renderIcon: renderIconPng }
      )
      toast.success(t("install.success", { name: installed.displayName }))
      onDone()
    } catch (error) {
      toast.error(t(artifactAppErrorKey(error)))
    } finally {
      setBusy(false)
    }
  }

  return (
    <DialogContent className="sm:max-w-md" data-testid="artifact-app-install-dialog">
      <DialogHeader>
        <DialogTitle>{t("install.title")}</DialogTitle>
        <DialogDescription>{t("install.description")}</DialogDescription>
      </DialogHeader>
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault()
          void install()
        }}
      >
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={nameId}>{t("install.nameLabel")}</Label>
          <Input
            id={nameId}
            value={name}
            maxLength={64}
            onChange={(event) => setName(event.target.value)}
            autoFocus
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium">{t("install.iconLabel")}</span>
          <AppIconPicker
            value={icon}
            onChange={setIcon}
            onUploadError={(key) => toast.error(t(`install.${key}`))}
          />
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onDone} disabled={busy}>
            {t("install.cancel")}
          </Button>
          <Button type="submit" disabled={busy || !name.trim()}>
            {busy ? t("install.installing") : t("install.confirm")}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  )
}
