import { defineHostModule } from "@/lib/modules/define"

// Reusable knowledge bases an agent binds (independent of any project or
// Twin): ingest, revisions, retrieval, and progressive reading. The
// conversation's reading scope is its context contribution; the turn's
// retrieved excerpts come from the retrieval module's search over its
// `retrieval-domain` member; the `knowledge_*` reads are its tool
// contribution.
export default defineHostModule({
  id: "knowledge-base",
  kind: "module",
  stage: "stable",
  acceptance: { realSmoke: "pending" },
  dependsOn: ["retrieval", "workflow"],
  // Ingest and revisions for the settings manager and workflow apps; the
  // reader, its settings and the captured scope for nested dispatch and the
  // plugin project API; explicit retrieval for the structured-reading
  // evaluation.
  api: [
    "lib/knowledge-base/ingest/ingest-source.ts",
    "lib/knowledge-base/ingest/persist.ts",
    "lib/knowledge-base/revisions.ts",
    "lib/knowledge-base/runtime/progressive-reading.ts",
    "lib/knowledge-base/runtime/retrieve.ts",
    "lib/knowledge-base/runtime/reading-settings.ts",
    "lib/knowledge-base/runtime/session-reader.ts",
  ],
  // Reads only, offered only to a run whose `reader` contribution built a
  // reader. No rule of their own: they keep the default permission path the
  // plugin-manifest entries had.
  tools: {
    declare: {
      knowledge_list_documents: { consent: "default", effect: "read" },
      knowledge_read_outline: { consent: "default", effect: "read" },
      knowledge_read_original: { consent: "default", effect: "read" },
      knowledge_locate: { consent: "default", effect: "read" },
    },
    load: () => import("./agent-tools"),
  },
  // The reading scope (session state, no text).
  context: { load: () => import("./context") },
  // Pinning a workflow deployment to index generations, which the workflow
  // engine asks for through a port rather than importing the knowledge base.
  // Its sources are a retrieval domain, rebuilt when the retrieval profile
  // changes.
  provides: [
    { port: "knowledge-base-revisions", load: () => import("./ports/revisions") },
    { port: "retrieval-domain", load: () => import("./ports/retrieval-domain") },
  ],
  // Its workflow nodes (ADR-0250 §14 `workflowNodes`): the knowledge ingestion pipeline and
  // retrieval. The workflow engine loads them before it looks an executor up.
  workflowNodes: { load: () => import("./workflow-nodes") },
})
