/**
 * The workspace knowledge files as a `retrieval-domain` member (ADR-0115
 * §12.4): one corpus per file, rebuilt from the file's stored text when the
 * retrieval profile changes. Keyword rows always; vectors when the current
 * settings have a ready embedding.
 */

import { getDb } from "@/lib/db/schema"
import { buildRetrievalIngestDeps } from "@/lib/retrieval/ingest/deps"
import type { RetrievalDomainPort } from "@/types/modules/ports/retrieval-domain"
import { ingestKnowledgeFile } from "./ingest/ingest-file"
import { PROJECT_CORPUS_PREFIX, parseProjectCorpusId, projectCorpusId } from "./ingest/persist"

export const port: RetrievalDomainPort = {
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
}
