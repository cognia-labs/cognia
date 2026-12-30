import type { Table } from "dexie"
import type { CogniaDB } from "./schema"
import {
  libraryItemKey,
  STANDALONE_CANVAS_SESSION_ID,
  type LibraryItemKind,
} from "./files-library-types"

type Source = { sessionId?: string; projectId?: string }
type LoadedArtifacts = Readonly<Record<string, Source & { sessionId: string }>>
type LoadedCanvases = Readonly<Record<string, Source>>

export const DOCUMENT_SOURCE_BATCH_SIZE = 64

let readArtifacts: (() => LoadedArtifacts) | undefined
let readCanvases: (() => LoadedCanvases) | undefined

export function registerArtifactSources(
  artifacts: () => LoadedArtifacts,
  canvases?: () => LoadedCanvases
): void {
  readArtifacts = artifacts
  readCanvases = canvases
}

export function loadedArtifactSources(): LoadedArtifacts {
  return readArtifacts?.() ?? {}
}

export function loadedCanvasSources(): LoadedCanvases {
  return readCanvases?.() ?? {}
}

export interface DocumentSource extends Source {
  installed: boolean
  loaded?: Source
}

export function documentOrigin(
  kind: "artifact" | "canvas",
  sessionId: string | undefined,
  sessions: Pick<ReadonlySet<string>, "has">,
  installed = false
) {
  const standalone = sessionId === STANDALONE_CANVAS_SESSION_ID || (kind === "canvas" && !sessionId)
  const live = !standalone && sessionId && sessions.has(sessionId) ? sessionId : undefined
  return {
    originAlive: standalone || installed || live !== undefined,
    originSessionId: standalone ? undefined : sessionId,
    sessionIds: live ? [live] : [],
  }
}

export function artifactSourceTables(db: CogniaDB, action: "read" | "purge"): Table[] {
  const tables: Table[] = [db.artifacts, db.artifactAppInstalls]
  if (action === "purge") tables.push(db.artifactVersions, db.artifactPublications)
  return tables
}

export async function installedArtifactSources(db: CogniaDB, ids: string[]) {
  return new Set(await db.artifactAppInstalls.where("artifactId").anyOf(ids).keys())
}

export function documentSourceTables(
  db: CogniaDB,
  rows: readonly { kind: LibraryItemKind }[],
  action: "read" | "purge"
): Table[] {
  const tables: Table[] = []
  if (rows.some((row) => row.kind === "artifact")) {
    tables.push(...artifactSourceTables(db, action))
  }
  if (rows.some((row) => row.kind === "canvas")) {
    tables.push(db.canvasDocuments)
    if (action === "purge") {
      tables.push(db.canvasVersions, db.canvasComments, db.contextComments, db.canvasSessions)
    }
  }
  return tables
}

export async function resolveDocumentSources(
  db: CogniaDB,
  rows: readonly { kind: LibraryItemKind; sourceId: string }[]
): Promise<Map<string, DocumentSource>> {
  const result = new Map<string, DocumentSource>()
  for (const kind of ["artifact", "canvas"] as const) {
    const ids = rows.filter((row) => row.kind === kind).map((row) => row.sourceId)
    for (let start = 0; start < ids.length; start += DOCUMENT_SOURCE_BATCH_SIZE) {
      const batch = ids.slice(start, start + DOCUMENT_SOURCE_BATCH_SIZE)
      const table = kind === "artifact" ? db.artifacts : db.canvasDocuments
      const documents = await table.bulkGet(batch)
      const installed =
        kind === "artifact" ? await installedArtifactSources(db, batch) : new Set<string>()
      const loaded = kind === "artifact" ? loadedArtifactSources() : loadedCanvasSources()
      batch.forEach((id, index) => {
        const source = documents[index] ?? loaded[id]
        if (!source && !installed.has(id)) return
        result.set(libraryItemKey(kind, id), {
          sessionId: source?.sessionId,
          projectId: source?.projectId,
          installed: installed.has(id),
          loaded: source?.sessionId === loaded[id]?.sessionId ? loaded[id] : undefined,
        })
      })
    }
  }
  return result
}

export async function deleteArtifactSourcesInTransaction(db: CogniaDB, ids: string[]) {
  if (!ids.length) return
  await db.artifactVersions.where("artifactId").anyOf(ids).delete()
  await db.artifactPublications.where("artifactId").anyOf(ids).delete()
  await db.artifacts.bulkDelete(ids)
}

export async function deleteCanvasSourceInTransaction(db: CogniaDB, id: string) {
  await db.canvasVersions.where("documentId").equals(id).delete()
  await db.canvasComments.where("documentId").equals(id).delete()
  await db.contextComments
    .where("[resourceKind+resourceId]")
    .equals(["canvas-document", id])
    .delete()
  await db.canvasSessions.where("documentId").equals(id).delete()
  await db.canvasDocuments.delete(id)
}
