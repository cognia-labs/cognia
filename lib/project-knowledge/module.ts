import { defineHostModule } from "@/lib/modules/define"

// A workspace's own knowledge files (`Project.knowledgeBase`): ingest into the
// project's keyword rows and vector collection. Retrieval runs on the shared
// kernel; this module is its workspace domain.
export default defineHostModule({
  id: "project-knowledge",
  kind: "module",
  stage: "stable",
  acceptance: { realSmoke: "pending" },
  dependsOn: ["retrieval"],
  // Content hashing and source formats for memory, the knowledge managers and
  // the plugin project API; the ingest controller the shell mounts; the
  // collection naming the project scope reads.
  api: [
    "lib/project-knowledge/ingest/ingest-file.ts",
    "lib/project-knowledge/ingest/persist.ts",
    "lib/project-knowledge/wire-ingest.ts",
  ],
  // Its knowledge files as a retrieval domain: searched by the retrieval
  // kernel, injected into the turn's `retrieval` slot, and rebuilt when the
  // retrieval profile changes.
  provides: [{ port: "retrieval-domain", load: () => import("./retrieval-domain") }],
})
