"use client"

/**
 * What every delete confirm that can reach an Artifact shows and does when
 * one of those Artifacts is installed as an Artifact App (ADR-0261 §7).
 *
 * The artifact store keeps an installed Artifact on every deletion path, so
 * nothing removes an app's source by accident. A person deleting on purpose —
 * an artifact, a conversation, a project's data — sees which apps go with it
 * in the confirm itself, and confirming uninstalls them first, which lifts
 * the protection so the delete that follows goes through.
 *
 * Everything here goes through the `artifact-installs` port: with no
 * provider nothing is installed, and the notice stays empty.
 */

import { useCallback, useEffect, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { usePort } from "@/hooks/modules/use-port"
import { loadPort } from "@/lib/modules/ports"
import type {
  ArtifactInstallsQuery,
  InstalledArtifactRef,
} from "@/types/modules/ports/artifact-installs"

const NONE: readonly InstalledArtifactRef[] = []

/**
 * The installed apps a deletion matching `query` would remove, live while the
 * confirm is open. `null` (a closed confirm) asks nothing.
 */
export function useInstalledAppsAffected(
  query: ArtifactInstallsQuery | null
): readonly InstalledArtifactRef[] {
  return useInstalledAppsPreview(query) ?? NONE
}

/** Undefined while reading, null on failure, or the complete set of installs. */
export function useInstalledAppsPreview(
  query: ArtifactInstallsQuery | null
): readonly InstalledArtifactRef[] | null | undefined {
  const port = usePort("artifact-installs")
  const key = query ? JSON.stringify(query) : null
  // Reopening the same confirm or replacing its provider starts a new read.
  const request = useMemo(
    () => (port && key !== null ? { port, query: JSON.parse(key) as ArtifactInstallsQuery } : null),
    [port, key]
  )
  const [found, setFound] = useState<{
    request: NonNullable<typeof request>
    installs: readonly InstalledArtifactRef[] | null
  } | null>(null)

  useEffect(() => {
    if (!request) return
    let revision = 0
    const read = () => {
      const current = ++revision
      request.port
        .findInstalls(request.query)
        .then((installs) => {
          if (current === revision) setFound({ request, installs })
        })
        .catch(() => {
          if (current === revision) setFound({ request, installs: null })
        })
    }
    read()
    const unsubscribe = request.port.subscribe(() => {
      setFound(null)
      read()
    })
    return () => {
      revision++
      unsubscribe()
    }
  }, [request])

  if (port === null) return NONE
  return found?.request === request ? found.installs : undefined
}

/**
 * The note a delete confirm shows when the delete would uninstall apps.
 * `inline` is one line for a compact confirm strip.
 */
export function InstalledAppsDeletionNotice({
  installs,
  variant = "alert",
}: {
  installs: readonly InstalledArtifactRef[]
  variant?: "alert" | "inline"
}) {
  const t = useTranslations("artifacts.installedApps")
  if (installs.length === 0) return null
  if (variant === "inline") {
    return (
      <p
        className="w-full break-words text-xs text-destructive"
        data-testid="installed-apps-deletion-notice"
      >
        {t("inline", {
          count: installs.length,
          names: installs.map((install) => install.displayName).join(", "),
        })}
      </p>
    )
  }
  return (
    <Alert data-testid="installed-apps-deletion-notice">
      <AlertTitle>{t("title", { count: installs.length })}</AlertTitle>
      <AlertDescription>
        <ul className="list-disc pl-5">
          {installs.map((install) => (
            <li key={install.installId} className="break-words">
              {install.displayName}
            </li>
          ))}
        </ul>
        <p>{t("body", { count: installs.length })}</p>
      </AlertDescription>
    </Alert>
  )
}

/**
 * Uninstall the apps a confirmed delete names, before the delete runs. An app
 * that cannot be uninstalled stays, and the store then keeps its Artifact;
 * a toast names it and where to finish.
 */
export function useUninstallAppsBeforeDeletion(): (
  installs: readonly InstalledArtifactRef[]
) => Promise<void> {
  const t = useTranslations("artifacts.installedApps")
  return useCallback(
    async (installs) => {
      if (installs.length === 0) return
      const port = await loadPort("artifact-installs").catch(() => null)
      if (!port) return
      const failed: string[] = []
      for (const install of installs) {
        try {
          await port.uninstallForDeletion([install.installId])
        } catch {
          failed.push(install.displayName)
        }
      }
      if (failed.length > 0) {
        toast.error(t("uninstallFailed", { count: failed.length, names: failed.join(", ") }))
      }
    },
    [t]
  )
}
