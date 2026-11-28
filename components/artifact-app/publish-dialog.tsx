"use client"

/**
 * "Publish to <app>" (ADR-0261 §2, §4): switch an installed app to the
 * artifact as it is now. Before confirming, the person can try the new
 * version against a copy of the app's real data — the frame writes to an
 * in-memory store seeded from it, which is thrown away with the trial.
 */

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { ArtifactPreview } from "@/components/artifacts/artifact-preview"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { readPublication } from "@/lib/artifacts/publications"
import type { StorageEntry } from "@/lib/artifacts/runtime/storage-protocol"
import { readAppDataEntries } from "@/lib/artifact-app/data"
import { publishToApp } from "@/lib/artifact-app/operations"
import { useArtifactStore } from "@/stores/artifact/artifact-store"

import { artifactAppErrorKey, useArtifactAppInstall } from "./use-artifact-app"

export function PublishDialog({
  artifactId,
  onClose,
}: {
  /** The app to publish to; `null` keeps the dialog closed. */
  artifactId: string | null
  onClose: () => void
}) {
  return (
    <Dialog open={artifactId !== null} onOpenChange={(open) => !open && onClose()}>
      {artifactId ? (
        <PublishForm key={artifactId} artifactId={artifactId} onDone={onClose} />
      ) : null}
    </Dialog>
  )
}

function PublishForm({ artifactId, onDone }: { artifactId: string; onDone: () => void }) {
  const t = useTranslations("artifactApp.publish")
  const tApp = useTranslations("artifactApp")
  const artifact = useArtifactStore((state) => state.artifacts[artifactId])
  const install = useArtifactAppInstall(artifactId)
  // The version on screen when the dialog opened is the one confirmed.
  const [sourceVersion] = useState(artifact?.version)
  const [publishedVersion, setPublishedVersion] = useState<number | null>(null)
  const [trialSeed, setTrialSeed] = useState<readonly StorageEntry[] | null>(null)
  const [busy, setBusy] = useState(false)

  const publicationId = install?.publicationId
  useEffect(() => {
    if (!publicationId) return
    let cancelled = false
    void readPublication(publicationId).then((publication) => {
      if (!cancelled) setPublishedVersion(publication?.sourceVersion ?? null)
    })
    return () => {
      cancelled = true
    }
  }, [publicationId])

  if (!artifact || !install || sourceVersion === undefined) {
    return (
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{tApp("errors.not_installed")}</DialogTitle>
        </DialogHeader>
      </DialogContent>
    )
  }

  const upToDate = publishedVersion === sourceVersion

  const publish = async () => {
    setBusy(true)
    try {
      await publishToApp({ artifactId, expectedSourceVersion: sourceVersion }, {})
      toast.success(t("success", { name: install.displayName }))
      onDone()
    } catch (error) {
      toast.error(tApp(artifactAppErrorKey(error)))
    } finally {
      setBusy(false)
    }
  }

  return (
    <DialogContent
      className={trialSeed ? "sm:max-w-4xl" : "sm:max-w-md"}
      data-testid="artifact-app-publish-dialog"
    >
      <DialogHeader>
        <DialogTitle className="break-words">
          {t("title", { name: install.displayName })}
        </DialogTitle>
        <DialogDescription>{t("description")}</DialogDescription>
      </DialogHeader>
      <ul className="text-sm text-muted-foreground">
        {publishedVersion !== null ? (
          <li>{t("published", { version: publishedVersion })}</li>
        ) : null}
        <li>{t("source", { version: sourceVersion })}</li>
      </ul>
      {upToDate ? <p className="text-sm">{t("upToDate")}</p> : null}
      {trialSeed ? (
        <div className="flex flex-col gap-1.5">
          <div className="h-[50vh] min-h-64 overflow-hidden rounded-md border">
            <ArtifactPreview artifact={artifact} storageSeed={trialSeed} className="h-full" />
          </div>
          <p className="text-xs text-muted-foreground">{t("trialHint")}</p>
        </div>
      ) : null}
      <DialogFooter className="gap-2 sm:justify-between">
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            if (trialSeed) setTrialSeed(null)
            else void readAppDataEntries(artifactId).then(setTrialSeed)
          }}
        >
          {trialSeed ? t("hideTrial") : t("trial")}
        </Button>
        <div className="flex gap-2">
          <Button type="button" variant="ghost" onClick={onDone} disabled={busy}>
            {t("cancel")}
          </Button>
          <Button type="button" onClick={() => void publish()} disabled={busy || upToDate}>
            {busy ? t("publishing") : t("confirm")}
          </Button>
        </div>
      </DialogFooter>
    </DialogContent>
  )
}
