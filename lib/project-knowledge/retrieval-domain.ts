/**
 * The workspace knowledge files as a `retrieval-domain` member (ADR-0115 §12):
 *
 * - **Rebuild.** One corpus per file, rebuilt from the file's stored text when
 *   the retrieval profile changes. Keyword rows always; vectors when the
 *   current settings have a ready embedding.
 * - **Search.** The chunks of the files still in the workspace.
 * - **Turn injection.** A turn reads the run's workspace when it has knowledge
 *   files and the workspace has Project Knowledge on. Its hits are labelled by
 *   file name and character range, and reported as
 *   `contextSources["retrieval.search"].project`.
 * - **Tools.** The `retrieval_*` tools search the same scope; a hit names its
 *   file (`source` is the file id) and its character range, and the files are
 *   read progressively (`./reading.ts`) on the run's shared budget.
 */

import { hasNoLeakingPii } from "@cognia/redact"
import { getProjectChunksByVectorDocIds, listProjectChunksByProject } from "@/lib/db/project-chunks"
import { getDb } from "@/lib/db/schema"
import { buildRetrievalIngestDeps } from "@/lib/retrieval/ingest/deps"
import { rowsGenerationKey, vectorCollectionResolver } from "@/lib/retrieval/search-rows"
import type {
  RetrievalDomainTools,
  RetrievalInjectedDomainPort,
  RetrievalToolHitSource,
} from "@/types/modules/ports/retrieval-domain"
import {
  resolveProjectKnowledgeSettings,
  type ProjectKnowledgeExcerpt,
} from "@/types/project-knowledge"
import { ingestKnowledgeFile } from "./ingest/ingest-file"
import { PROJECT_CORPUS_PREFIX, parseProjectCorpusId, projectCorpusId } from "./ingest/persist"
import { createProjectFileReader } from "./reading"

type ProjectTurnContext = Parameters<RetrievalInjectedDomainPort<"project">["turnScope"]>[0]

/** The run's workspace files, while it has some and Project Knowledge is on. */
function runScope(ctx: ProjectTurnContext) {
  const project = ctx.activeProject
  const files = project?.knowledgeBase ?? []
  if (!project || files.length === 0) return null
  if (!resolveProjectKnowledgeSettings(project.knowledgeSettings).enableProjectRag) return null
  return {
    projectId: project.id,
    fileIds: files.map((file) => file.id),
    fileNames: Object.fromEntries(files.map((file) => [file.id, file.name])),
  }
}

const projectTools: RetrievalDomainTools<"project"> = {
  scope: (ctx) => runScope(ctx),
  async describe(hits, scope) {
    const chunks = await getProjectChunksByVectorDocIds(hits.map(({ row }) => row.id))
    const chunkByDocId = new Map(chunks.map((chunk) => [chunk.vectorDocId, chunk]))
    const described = new Map<string, RetrievalToolHitSource>()
    for (const { row } of hits) {
      const chunk = chunkByDocId.get(row.id)
      if (!chunk || chunk.projectId !== scope.projectId) continue
      const fileName = scope.fileNames[chunk.fileId]
      described.set(row.id, {
        source: chunk.fileId,
        // A file name that leaks PII is left out; the hit still cites its file id.
        ...(fileName && hasNoLeakingPii(fileName) ? { title: fileName } : {}),
        details: {
          charStart: chunk.charStart,
          charEnd: chunk.charEnd,
          contentHash: chunk.contentHash,
          ...(chunk.generationId ? { generationId: chunk.generationId } : {}),
        },
      })
    }
    return described
  },
  reader: (scope, ctx, budget) =>
    createProjectFileReader(scope, budget, ctx.agent?.id ? { agentId: ctx.agent.id } : {}),
  guidance:
    "Workspace-file hits name a file by its id: read the hit with retrieval_read({ domain, source, hit }), or its outline and sections.",
}

export const port: RetrievalInjectedDomainPort<"project"> = {
  domain: "project",
  corpusPrefix: PROJECT_CORPUS_PREFIX,

  async listCorpora() {
    const projects = await getDb().projects.toArray()
    return projects.flatMap((project) =>
      (project.knowledgeBase ?? []).map((file) => ({
        corpusId: projectCorpusId(project.id, file.id),
      }))
    )
  },

  async rebuildCorpus(corpusId, signal) {
    const ids = parseProjectCorpusId(corpusId)
    if (!ids) return { status: "gone" }
    const project = await getDb().projects.get(ids.projectId)
    const file = project?.knowledgeBase?.find((candidate) => candidate.id === ids.fileId)
    if (!file) return { status: "gone" }
    signal.throwIfAborted()
    const deps = await buildRetrievalIngestDeps()
    signal.throwIfAborted()
    await ingestKnowledgeFile({ projectId: ids.projectId, file, deps, skipUnchanged: false })
    return { status: "rebuilt", sources: 1, failed: 0 }
  },

  async searchRows(scope) {
    const fileIds = new Set(scope.fileIds)
    const chunks = (await listProjectChunksByProject(scope.projectId)).filter(
      (chunk) => chunk.projectId === scope.projectId && fileIds.has(chunk.fileId)
    )
    const collectionOf = await vectorCollectionResolver(chunks)
    return {
      rows: chunks.map((chunk) => ({
        id: chunk.vectorDocId,
        sourceId: chunk.fileId,
        keywordText: chunk.contentRedacted || chunk.content,
        content: chunk.content,
        tokenCount: Number.isFinite(chunk.tokenCount)
          ? chunk.tokenCount
          : Math.ceil(chunk.content.length / 4),
        vectorCollection: collectionOf(chunk),
        citation: {
          sourceRevision: chunk.generationId ?? chunk.contentHash,
          startOffset: chunk.charStart,
          endOffset: chunk.charEnd,
        },
      })),
      generationKey: rowsGenerationKey(
        `${scope.projectId}:${[...fileIds].sort().join(",")}`,
        chunks
      ),
    }
  },

  turnScope: (ctx) => runScope(ctx),

  async present(hits, scope, { degraded }) {
    const chunks = await getProjectChunksByVectorDocIds(hits.map(({ row }) => row.id))
    const chunkByDocId = new Map(chunks.map((chunk) => [chunk.vectorDocId, chunk]))
    const excerpts: Array<{ rowId: string; excerpt: ProjectKnowledgeExcerpt }> = []
    for (const { row, score } of hits) {
      const chunk = chunkByDocId.get(row.id)
      if (!chunk || chunk.projectId !== scope.projectId) continue
      const fileName = scope.fileNames[chunk.fileId]
      // A file name that leaks PII would leak through the label.
      if (fileName && !hasNoLeakingPii(fileName)) continue
      excerpts.push({
        rowId: row.id,
        excerpt: {
          projectId: chunk.projectId,
          fileId: chunk.fileId,
          ...(fileName ? { fileName } : {}),
          chunkId: chunk.id,
          ...(chunk.generationId ? { generationId: chunk.generationId } : {}),
          contentHash: chunk.contentHash,
          charStart: chunk.charStart,
          charEnd: chunk.charEnd,
          content: chunk.content,
          score,
        },
      })
    }
    // Two files may share a name; their excerpts must still read as distinct.
    const fileIdsByName = new Map<string, Set<string>>()
    for (const { excerpt } of excerpts)
      if (excerpt.fileName)
        fileIdsByName.set(
          excerpt.fileName,
          (fileIdsByName.get(excerpt.fileName) ?? new Set()).add(excerpt.fileId)
        )
    const labels = new Map(
      excerpts.map(({ rowId, excerpt }) => {
        const name = excerpt.fileName
          ? (fileIdsByName.get(excerpt.fileName)?.size ?? 0) > 1
            ? `${excerpt.fileName} (file ${excerpt.fileId})`
            : excerpt.fileName
          : `file ${excerpt.fileId}`
        return [rowId, `${name}, characters ${excerpt.charStart}–${excerpt.charEnd}`] as const
      })
    )
    return {
      labels,
      sources: { retrievedChunks: excerpts.map(({ excerpt }) => excerpt), degraded },
    }
  },

  tools: projectTools,
}
