/**
 * What a person does to an Artifact App (ADR-0261 §1–§3, §7, §9): install,
 * publish, roll back, disable and uninstall, each as one account-database
 * transaction plus, where the OS is involved, one host call.
 *
 * Every operation bumps the Install's `operationGeneration`. The host refuses
 * a call older than the newest it saw, and an operation that comes back to an
 * Install whose generation moved on drops its result — a late "installed"
 * can never overwrite a newer "removing".
 *
 * Publication retention runs inside the transaction that moves the pointer:
 * an Artifact keeps its current publication, the fallback, and whatever an
 * open window still runs; data snapshots follow their publications.
 */
import { getDb } from "@/lib/db/schema"
import {
  publicationTable,
  publishArtifact,
  readPublication,
  retainPublications,
} from "@/lib/artifacts/publications"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import type { StorageEntry } from "@/lib/artifacts/runtime/storage-protocol"
import type { ArtifactPublication } from "@/types/artifact/publication"
import type { ArtifactAppIcon, ArtifactAppInstall } from "@/types/artifact-app/install"
import { deleteAllAppData, replaceAppData, retainSnapshots } from "./data"
import { getInstall, getInstallForArtifact, inStandaloneTarget, refreshInstalls } from "./installs"
import { leasedPublications } from "./leases"
import type { ArtifactAppNative } from "./native"

export type ArtifactAppErrorCode =
  | "not_standalone"
  | "already_installed"
  | "not_installed"
  | "busy"
  | "no_fallback"
  | "fallback_missing"
  | "entry_failed"
  | "invalid_name"

export class ArtifactAppError extends Error {
  constructor(readonly code: ArtifactAppErrorCode) {
    super(`artifact app: ${code}`)
    this.name = "ArtifactAppError"
  }
}

export interface OperationDeps {
  native: ArtifactAppNative
  /** Draw the icon as PNG for the OS entry. */
  renderIcon(icon: ArtifactAppIcon): Promise<Uint8Array>
  now?: () => number
  newId?: () => string
}

const MAX_DISPLAY_NAME = 64

/** Trim a name to something an OS entry can carry: one line, no path characters. */
export function normalizeDisplayName(name: string): string {
  const cleaned = name
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[/\\:*?"<>|]/g, "")
    .trim()
    .replace(/\s+/g, " ")
  return [...cleaned].slice(0, MAX_DISPLAY_NAME).join("").trim()
}

/** The publications and snapshots an Artifact keeps, given its Install. */
function keptPublications(
  install: Pick<ArtifactAppInstall, "artifactId" | "publicationId" | "fallbackPublicationId">
): Set<string> {
  const keep = leasedPublications(install.artifactId)
  keep.add(install.publicationId)
  if (install.fallbackPublicationId) keep.add(install.fallbackPublicationId)
  return keep
}

export interface InstallInput {
  artifactId: string
  /** The source version the person saw when they confirmed. */
  expectedSourceVersion: number
  displayName: string
  icon: ArtifactAppIcon
}

/**
 * Publish the source and record an `installing` Install in one transaction,
 * then create the OS entry. A failed entry leaves the Install `installing`;
 * `completeInstall` retries it.
 */
export async function installArtifactApp(
  input: InstallInput,
  deps: OperationDeps
): Promise<ArtifactAppInstall> {
  if (!inStandaloneTarget()) throw new ArtifactAppError("not_standalone")
  if (await getInstallForArtifact(input.artifactId)) {
    throw new ArtifactAppError("already_installed")
  }
  const displayName = normalizeDisplayName(input.displayName)
  if (!displayName) throw new ArtifactAppError("invalid_name")
  const source = useArtifactStore.getState().artifacts[input.artifactId]
  const now = deps.now ?? Date.now
  const db = getDb()
  let install: ArtifactAppInstall | null = null
  await publishArtifact({
    artifactId: input.artifactId,
    expectedSourceVersion: input.expectedSourceVersion,
    tables: [db.artifactAppInstalls],
    now,
    newId: deps.newId,
    within: async (publication) => {
      if (await db.artifactAppInstalls.where("artifactId").equals(input.artifactId).first()) {
        throw new ArtifactAppError("already_installed")
      }
      install = {
        installId: (deps.newId ?? (() => crypto.randomUUID()))(),
        artifactId: input.artifactId,
        projectId: source?.projectId,
        sessionId: source?.sessionId ?? "",
        publicationId: publication.publicationId,
        state: "installing",
        operationGeneration: 1,
        displayName,
        icon: input.icon,
        createdAt: now(),
        updatedAt: now(),
      }
      await db.artifactAppInstalls.add(install)
    },
  })
  await refreshInstalls()
  return completeInstall(install!.installId, deps)
}

/** Create (or re-create) the OS entry of an `installing` Install. */
export async function completeInstall(
  installId: string,
  deps: OperationDeps
): Promise<ArtifactAppInstall> {
  const install = await getInstall(installId)
  if (!install) throw new ArtifactAppError("not_installed")
  if (install.state !== "installing") return install
  try {
    await deps.native.createEntry({
      installId,
      displayName: install.displayName,
      iconPng: await deps.renderIcon(install.icon),
      operationGeneration: install.operationGeneration,
    })
  } catch {
    throw new ArtifactAppError("entry_failed")
  }
  const now = deps.now ?? Date.now
  const db = getDb()
  const updated = await db.transaction("rw", db.artifactAppInstalls, async () => {
    const current = await db.artifactAppInstalls.get(installId)
    // A newer operation (an uninstall) owns the Install now.
    if (
      !current ||
      current.state !== "installing" ||
      current.operationGeneration !== install.operationGeneration
    ) {
      return current ?? null
    }
    const next: ArtifactAppInstall = { ...current, state: "installed", updatedAt: now() }
    await db.artifactAppInstalls.put(next)
    return next
  })
  await refreshInstalls()
  if (!updated) throw new ArtifactAppError("not_installed")
  return updated
}

/**
 * Re-create a missing or damaged OS entry for an installed app (the "repair
 * entry" action). The data and the publication are untouched.
 */
export async function repairEntry(installId: string, deps: OperationDeps): Promise<void> {
  const install = await getInstall(installId)
  if (!install || install.state === "removing") throw new ArtifactAppError("not_installed")
  try {
    await deps.native.createEntry({
      installId,
      displayName: install.displayName,
      iconPng: await deps.renderIcon(install.icon),
      operationGeneration: install.operationGeneration,
    })
  } catch {
    throw new ArtifactAppError("entry_failed")
  }
}

/**
 * Publish the source's current committed content and switch the Install to
 * it; the next launch runs it, open windows keep theirs. Republishing a
 * `disabled` app re-enables it.
 */
export async function publishToApp(
  input: { artifactId: string; expectedSourceVersion: number },
  deps: Pick<OperationDeps, "now" | "newId">
): Promise<{ install: ArtifactAppInstall; publication: ArtifactPublication }> {
  const install = await getInstallForArtifact(input.artifactId)
  if (!install || install.state === "installing" || install.state === "removing") {
    throw new ArtifactAppError(install ? "busy" : "not_installed")
  }
  const now = deps.now ?? Date.now
  const db = getDb()
  let next: ArtifactAppInstall | null = null
  const publication = await publishArtifact({
    artifactId: input.artifactId,
    expectedSourceVersion: input.expectedSourceVersion,
    tables: [db.artifactAppInstalls, db.artifactAppDataSnapshots],
    now,
    newId: deps.newId,
    within: async (published) => {
      const current = await db.artifactAppInstalls.get(install.installId)
      if (!current || current.operationGeneration !== install.operationGeneration) {
        throw new ArtifactAppError("busy")
      }
      const previous = current.publicationId
      next = {
        ...current,
        publicationId: published.publicationId,
        // Only a publication that ran on this device is a safe way back.
        fallbackPublicationId:
          previous === current.readyPublicationId ? previous : current.fallbackPublicationId,
        state: "installed",
        operationGeneration: current.operationGeneration + 1,
        updatedAt: now(),
      }
      await db.artifactAppInstalls.put(next)
      const keep = keptPublications(next)
      await retainPublications(input.artifactId, keep)
      await retainSnapshots(input.artifactId, keep)
    },
  })
  await refreshInstalls()
  return { install: next!, publication }
}

/**
 * The launch reached runtime ready on `publicationId`. Recorded only while it
 * is still the Install's publication, so a stale window cannot vouch for a
 * publication the pointer has left.
 */
export async function recordRuntimeReady(installId: string, publicationId: string): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.artifactAppInstalls, async () => {
    const current = await db.artifactAppInstalls.get(installId)
    if (!current || current.publicationId !== publicationId) return
    if (current.readyPublicationId === publicationId) return
    await db.artifactAppInstalls.put({ ...current, readyPublicationId: publicationId })
  })
}

/**
 * Go back to the fallback publication. With `withData`, the data returns to
 * how it was when the current publication took over (its snapshot). Either
 * way, the data as it is now becomes the fallback's snapshot, so rolling
 * forward again with data restores it: a rollback can itself be undone.
 */
export async function rollbackApp(
  installId: string,
  options: { withData: boolean },
  deps: Pick<OperationDeps, "now"> = {}
): Promise<ArtifactAppInstall> {
  const install = await getInstall(installId)
  if (!install || install.state === "installing" || install.state === "removing") {
    throw new ArtifactAppError(install ? "busy" : "not_installed")
  }
  const target = install.fallbackPublicationId
  if (!target) throw new ArtifactAppError("no_fallback")
  if (!(await readPublication(target))) throw new ArtifactAppError("fallback_missing")
  const now = deps.now ?? Date.now
  const db = getDb()
  const next = await db.transaction(
    "rw",
    [db.artifactAppInstalls, db.artifactAppData, db.artifactAppDataSnapshots, publicationTable()],
    async () => {
      const current = await db.artifactAppInstalls.get(installId)
      if (!current || current.operationGeneration !== install.operationGeneration) {
        throw new ArtifactAppError("busy")
      }
      const leaving = current.publicationId
      const rows = await db.artifactAppData.where("artifactId").equals(current.artifactId).toArray()
      const dataNow = rows.map((row) => [row.key, row.value] as [string, (typeof row)["value"]])
      if (options.withData) {
        const before = await db.artifactAppDataSnapshots.get([current.artifactId, leaving])
        if (before) await replaceAppData(current.artifactId, before.entries, now)
      }
      await db.artifactAppDataSnapshots.put({
        artifactId: current.artifactId,
        publicationId: target,
        entries: dataNow,
        takenAt: now(),
      })
      const updated: ArtifactAppInstall = {
        ...current,
        publicationId: target,
        // Only a publication that reached ready ever becomes a fallback, so
        // the target is proven: going forward again stays possible.
        readyPublicationId: target,
        fallbackPublicationId: leaving === current.readyPublicationId ? leaving : undefined,
        state: "installed",
        operationGeneration: current.operationGeneration + 1,
        updatedAt: now(),
      }
      await db.artifactAppInstalls.put(updated)
      const keep = keptPublications(updated)
      await retainPublications(current.artifactId, keep)
      await retainSnapshots(current.artifactId, keep)
      return updated
    }
  )
  await refreshInstalls()
  return next
}

/**
 * The source became unreachable some way deletion protection did not cover:
 * stop the app until it is republished or removed.
 */
export async function disableApp(
  installId: string,
  deps: Pick<OperationDeps, "native" | "now">
): Promise<void> {
  const now = deps.now ?? Date.now
  const db = getDb()
  await db.transaction("rw", db.artifactAppInstalls, async () => {
    const current = await db.artifactAppInstalls.get(installId)
    if (!current || current.state !== "installed") return
    await db.artifactAppInstalls.put({
      ...current,
      state: "disabled",
      operationGeneration: current.operationGeneration + 1,
      updatedAt: now(),
    })
  })
  await refreshInstalls()
  await deps.native.closeWindow(installId).catch(() => undefined)
}

/**
 * Uninstall: mark the Install `removing` (it no longer launches), close its
 * window, remove the OS entry, then delete its data, snapshots and record.
 * The source and its current publication stay. A failure leaves `removing`,
 * which keeps refusing launches; calling this again resumes it.
 */
export async function uninstallApp(
  installId: string,
  deps: Pick<OperationDeps, "native" | "now">
): Promise<void> {
  const now = deps.now ?? Date.now
  const db = getDb()
  const removing = await db.transaction("rw", db.artifactAppInstalls, async () => {
    const current = await db.artifactAppInstalls.get(installId)
    if (!current) return null
    const next: ArtifactAppInstall = {
      ...current,
      state: "removing",
      operationGeneration: current.operationGeneration + 1,
      updatedAt: now(),
    }
    await db.artifactAppInstalls.put(next)
    return next
  })
  if (!removing) return
  await refreshInstalls()
  await deps.native.closeWindow(installId).catch(() => undefined)
  await deps.native.removeEntry(installId, removing.operationGeneration)
  await db.transaction(
    "rw",
    [db.artifactAppInstalls, db.artifactAppData, db.artifactAppDataSnapshots, publicationTable()],
    async () => {
      const current = await db.artifactAppInstalls.get(installId)
      if (!current || current.operationGeneration !== removing.operationGeneration) return
      await deleteAllAppData(current.artifactId)
      await retainPublications(current.artifactId, new Set([current.publicationId]))
      await db.artifactAppInstalls.delete(installId)
    }
  )
  await refreshInstalls()
}

/**
 * Replace an app's data with an imported set (`parseAppDataImport` checked
 * it). An open window is closed first: its storage cache would otherwise keep
 * writing the data it started with over the imported rows.
 */
export async function importAppData(
  installId: string,
  entries: readonly StorageEntry[],
  deps: Pick<OperationDeps, "native" | "now">
): Promise<void> {
  const install = await getInstall(installId)
  if (!install || install.state === "installing" || install.state === "removing") {
    throw new ArtifactAppError(install ? "busy" : "not_installed")
  }
  await deps.native.closeWindow(installId)
  const db = getDb()
  await db.transaction("rw", [db.artifactAppInstalls, db.artifactAppData], async () => {
    const current = await db.artifactAppInstalls.get(installId)
    if (!current || current.operationGeneration !== install.operationGeneration) {
      throw new ArtifactAppError("busy")
    }
    await replaceAppData(current.artifactId, entries, deps.now)
  })
}
