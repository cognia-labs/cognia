/**
 * Project-knowledge ingest controller.
 *
 * Reconciles the derived `projectChunks` index against the authoritative source
 * (`Project.knowledgeBase`). A pure diff (`diffKnowledgeBases`) compares a prior
 * snapshot of every project's files (by content hash) with the current one and
 * yields the ingest / removal actions; the controller applies them through a
 * serial queue so bulk edits don't thrash the embedder.
 *
 * The store stays side-effect-free: this controller is driven from a zustand
 * subscription in `components/shell/project-kb-worker-initializer.tsx`, not from
 * inside the store mutations. All work is best-effort and never throws.
 *
 * Keyword-first (ADR-0115 §12.4): files are always ingested; their chunks are
 * embedded only while the retrieval settings have a ready embedding.
 */

import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import { loggers } from "@cognia/logging"
import { formatErrorValue } from "@/lib/error/serialize-error"
import { hashKnowledgeFile, ingestKnowledgeFile } from "./ingest/ingest-file"
import { buildRetrievalIngestDeps, ingestStoreOf } from "@/lib/retrieval/ingest/deps"
import { deleteProjectChunksByFile, listProjectChunksByFile } from "@/lib/db/project-chunks"
import { projectVectorCollectionName } from "./ingest/persist"

/** Snapshot: projectId → (fileId → content hash). */
export type KnowledgeSnapshot = Map<string, Map<string, string>>

export interface IngestAction {
  projectId: string
  fileId: string
}

export interface KnowledgeDiff {
  /** Files that are new or whose content changed → (re)ingest. */
  toIngest: IngestAction[]
  /** Files removed from a still-present project → drop their chunks. */
  toRemove: IngestAction[]
  /** The snapshot to remember for the next diff. */
  next: KnowledgeSnapshot
}

/** Build a fresh snapshot from the current projects. */
export function snapshotOf(projects: Project[]): KnowledgeSnapshot {
  const snap: KnowledgeSnapshot = new Map()
  for (const p of projects) {
    const files = new Map<string, string>()
    for (const f of p.knowledgeBase ?? []) files.set(f.id, hashKnowledgeFile(f))
    snap.set(p.id, files)
  }
  return snap
}

/**
 * Pure diff of the previous snapshot vs. the current projects. Only diffs files
 * within projects still present in `projects` — a fully-removed project has its
 * chunks dropped by `deleteProjectCascade`, so we don't emit removals for it
 * (which would need a remote purge the cascade already performs).
 */
export function diffKnowledgeBases(prev: KnowledgeSnapshot, projects: Project[]): KnowledgeDiff {
  const toIngest: IngestAction[] = []
  const toRemove: IngestAction[] = []
  const next = snapshotOf(projects)

  for (const p of projects) {
    const prevFiles = prev.get(p.id) ?? new Map<string, string>()
    const nextFiles = next.get(p.id) ?? new Map<string, string>()
    for (const [fileId, hash] of nextFiles) {
      if (prevFiles.get(fileId) !== hash) toIngest.push({ projectId: p.id, fileId })
    }
    for (const fileId of prevFiles.keys()) {
      if (!nextFiles.has(fileId)) toRemove.push({ projectId: p.id, fileId })
    }
  }

  return { toIngest, toRemove, next }
}

export interface ProjectKnowledgeIngestController {
  /** Diff the current projects vs. the last snapshot and apply the changes. */
  reconcile: (projects: Project[]) => Promise<void>
  /** Force a full re-ingest of one project's files (manual "reindex all"). */
  reindexProject: (project: Project) => Promise<void>
  /** Force a re-ingest of a single file (manual per-file "reindex"). */
  reindexFile: (projectId: string, file: Project["knowledgeBase"][number]) => Promise<void>
}

export function createProjectKnowledgeIngestController(): ProjectKnowledgeIngestController {
  let snapshot: KnowledgeSnapshot = new Map()
  // Serial task queue — one ingest/remove at a time so a burst of file adds
  // doesn't fire N concurrent embed batches.
  let tail: Promise<void> = Promise.resolve()
  const enqueue = (task: () => Promise<void>): Promise<void> => {
    tail = tail.then(task, task)
    return tail
  }

  const fileById = (projects: Project[], projectId: string, fileId: string) =>
    projects.find((p) => p.id === projectId)?.knowledgeBase.find((f) => f.id === fileId)

  const ingest = async (
    projectId: string,
    file: Project["knowledgeBase"][number],
    skipUnchanged: boolean
  ): Promise<void> => {
    const deps = await buildRetrievalIngestDeps()
    await ingestKnowledgeFile({ projectId, file, deps, skipUnchanged })
  }

  const removeFile = async (projectId: string, fileId: string): Promise<void> => {
    // Best-effort remote purge (collect ids before dropping the local rows).
    try {
      // By each row's own collection: a file that came with a removed workspace
      // still has its vectors in that workspace's collection.
      const vectors = new Map<string, string[]>()
      for (const { vectorCollection, vectorDocId } of await listProjectChunksByFile(
        projectId,
        fileId
      )) {
        if (!vectorDocId) continue
        const collection = vectorCollection || projectVectorCollectionName(projectId)
        vectors.set(collection, [...(vectors.get(collection) ?? []), vectorDocId])
      }
      if (vectors.size > 0) {
        const store = ingestStoreOf(await buildRetrievalIngestDeps())
        if (store?.deleteDocuments) {
          for (const [collection, ids] of vectors) await store.deleteDocuments(collection, ids)
        }
      }
    } catch {
      // Remote purge failure is non-fatal — the local rows are still dropped.
    }
    await deleteProjectChunksByFile(projectId, fileId)
  }

  return {
    reconcile: async (projects) => {
      const diff = diffKnowledgeBases(snapshot, projects)
      snapshot = diff.next
      for (const { projectId, fileId } of diff.toIngest) {
        const file = fileById(projects, projectId, fileId)
        if (file) {
          await enqueue(async () => {
            try {
              await ingest(projectId, file, true)
            } catch (err) {
              // Keep failed files out of the snapshot so the next reconcile retries them.
              snapshot.get(projectId)?.delete(fileId)
              loggers.store.warn("project-knowledge: reconcile ingest failed", {
                projectId,
                fileId,
                error: formatErrorValue(err),
              })
            }
          })
        }
      }
      for (const { projectId, fileId } of diff.toRemove) {
        await enqueue(async () => {
          try {
            await removeFile(projectId, fileId)
          } catch (err) {
            loggers.store.warn("project-knowledge: reconcile remove failed", {
              projectId,
              fileId,
              error: formatErrorValue(err),
            })
          }
        })
      }
    },
    reindexProject: async (project) => {
      const nextHashes = new Map<string, string>()
      for (const file of project.knowledgeBase ?? []) {
        await enqueue(async () => {
          try {
            await ingest(project.id, file, false)
            nextHashes.set(file.id, hashKnowledgeFile(file))
          } catch (err) {
            loggers.store.warn("project-knowledge: project reindex failed", {
              projectId: project.id,
              fileId: file.id,
              error: formatErrorValue(err),
            })
          }
        })
      }
      snapshot.set(project.id, nextHashes)
    },
    reindexFile: async (projectId, file) => {
      await enqueue(async () => {
        try {
          await ingest(projectId, file, false)
          const files = snapshot.get(projectId) ?? new Map<string, string>()
          files.set(file.id, hashKnowledgeFile(file))
          snapshot.set(projectId, files)
        } catch (err) {
          loggers.store.warn("project-knowledge: file reindex failed", {
            projectId,
            fileId: file.id,
            error: formatErrorValue(err),
          })
        }
      })
    },
  }
}
