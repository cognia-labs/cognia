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

import { useCallback, useEffect, useState } from "react"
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
  const port = usePort("artifact-installs")
  const key = query ? JSON.stringify(query) : null
  const [found, setFound] = useState<{
    key: string
    installs: readonly InstalledArtifactRef[]
  } | null>(null)

  useEffect(() => {
    if (!port || key === null) return
    const asked = JSON.parse(key) as ArtifactInstallsQuery
    let cancelled = false
    const read = () => {
      port
        .findInstalls(asked)
        .then((installs) => {
          if (!cancelled) setFound({ key, installs })
        })
        // A locked database answers nothing; the store still keeps the apps.
        .catch(() => undefined)
    }
    read()
    const unsubscribe = port.subscribe(read)
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [port, key])

  return found !== null && found.key === key ? found.installs : NONE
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
