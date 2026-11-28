"use client"

/**
 * React readers for Artifact Apps (ADR-0261): the installed view, one
 * Artifact's Install, and the i18n key for an operation's error.
 */

import { useEffect, useSyncExternalStore } from "react"

import { useClientLiveQuery } from "@/hooks/data/use-client-live-query"
import { ArtifactPublishError, readPublication } from "@/lib/artifacts/publications"
import { ArtifactAppError } from "@/lib/artifact-app/operations"
import {
  currentInstalls,
  startInstallTracking,
  subscribeInstalls,
} from "@/lib/artifact-app/installs"
import type { ArtifactPublication } from "@/types/artifact/publication"
import type { ArtifactAppInstall } from "@/types/artifact-app/install"

/** Every Install, or `null` while the account database has not answered. */
export function useArtifactAppInstalls(): readonly ArtifactAppInstall[] | null {
  useEffect(() => startInstallTracking(), [])
  return useSyncExternalStore(subscribeInstalls, currentInstalls, () => null)
}

/**
 * The Install of `artifactId`: `undefined` when it is not installed, `null`
 * while that is not known yet.
 */
export function useArtifactAppInstall(
  artifactId: string | undefined
): ArtifactAppInstall | undefined | null {
  const installs = useArtifactAppInstalls()
  if (installs === null) return null
  if (!artifactId) return undefined
  return installs.find((install) => install.artifactId === artifactId)
}

/** A publication, live; `undefined` while it loads or when it is gone. */
export function usePublication(publicationId: string | undefined): ArtifactPublication | undefined {
  return useClientLiveQuery(
    async () => (publicationId ? await readPublication(publicationId) : undefined),
    [publicationId],
    undefined
  )
}

const KNOWN_CODES = new Set([
  "not_standalone",
  "already_installed",
  "not_installed",
  "busy",
  "no_fallback",
  "fallback_missing",
  "entry_failed",
  "invalid_name",
  "source_missing",
  "source_changed",
  "unsupported_kind",
  "too_large",
  "empty",
  "invalid_file",
  "other_app",
  "quota_exceeded",
])

/** The `artifactApp.errors.*` key for what an operation threw. */
export function artifactAppErrorKey(error: unknown): string {
  const code =
    error instanceof ArtifactAppError || error instanceof ArtifactPublishError
      ? error.code
      : typeof error === "string"
        ? error
        : "unknown"
  return `errors.${KNOWN_CODES.has(code) ? code : "unknown"}`
}
