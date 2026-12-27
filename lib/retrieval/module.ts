import { defineHostModule } from "@/lib/modules/define"

// Retrieval (ADR-0115 §12): the one embedding model, vector backend, reranker
// and query expansion every retrieval domain shares, the shared ingest
// pipeline (parse, chunk, redact for cloud backends, embed, swap generations)
// and the rebuild that follows a change of either. Keyword indexing needs no
// configuration; vectors are added once an embedding model is configured.
//
// The domains (workspace knowledge, knowledge bases, the Digital Twin) are
// members of its `retrieval-domain` collection port, so it imports none of
// them; every search runs on one kernel (`./search.ts`), and the turn's
// automatic retrieval is its context contribution. The kernel reaches its
// adapters through the `retrieval-runtime` port.
// Its settings live in their own row of the `settings` table, not in
// `AppSettings`, so it claims no settings keys; the Retrieval section is in its UI
// manifest (`components/retrieval/module.ui.ts`).
export default defineHostModule({
  id: "retrieval",
  kind: "module",
  stage: "stable",
  acceptance: { realSmoke: "pending" },
  dependsOn: ["ai", "agent-trace", "vector"],
  // Scanned PDFs fall back to OCR; without a provider the text layer stands.
  // A rebuild walks the retrieval domains; with none there is nothing to
  // rebuild.
  requires: ["ocr?"],
  api: [
    "lib/retrieval/code-search.ts",
    "lib/retrieval/domain-errors.ts",
    "lib/retrieval/embedding-readiness.ts",
    // The retrieval_* tools for the External Bridge's MCP clients.
    "lib/retrieval/external.ts",
    "lib/retrieval/fingerprint.ts",
    "lib/retrieval/ingest/chunk.ts",
    "lib/retrieval/ingest/deps.ts",
    "lib/retrieval/ingest/dispatch.ts",
    "lib/retrieval/ingest/embed.ts",
    "lib/retrieval/ingest/generation-ingest.ts",
    "lib/retrieval/ingest/importers/chat-export/chatgpt.ts",
    "lib/retrieval/ingest/importers/chat-export/claude.ts",
    "lib/retrieval/ingest/importers/chat-export/dingtalk.ts",
    "lib/retrieval/ingest/importers/chat-export/gemini.ts",
    "lib/retrieval/ingest/importers/chat-export/lark.ts",
    "lib/retrieval/ingest/importers/chat-export/slack.ts",
    "lib/retrieval/ingest/importers/chat-export/wechat.ts",
    "lib/retrieval/ingest/importers/code-repo/git-repo.ts",
    "lib/retrieval/ingest/importers/email/eml.ts",
    "lib/retrieval/ingest/importers/email/mbox.ts",
    "lib/retrieval/ingest/ocr-fallback.ts",
    "lib/retrieval/ingest/parse.ts",
    "lib/retrieval/reading/budget.ts",
    "lib/retrieval/reading/range.ts",
    "lib/retrieval/reading/settings.ts",
    "lib/retrieval/rerank.ts",
    "lib/retrieval/runtime.ts",
    "lib/retrieval/safe-embedding.ts",
    "lib/retrieval/search-rows.ts",
    "lib/retrieval/search.ts",
    "lib/retrieval/settings-store.ts",
    // The settings shape with its defaults and budget bounds, which the twin
    // worker and the Knowledge Base reader use as values.
    "types/retrieval/settings.ts",
  ],
  // The reranker's system prompt and its per-call request.
  prompts: () => import("./prompts"),
  // The turn's automatic retrieval: workspace knowledge and the agent's
  // knowledge bases, one ranking under one budget, in the `retrieval` slot.
  // Its `reader` captures what the run's `retrieval_*` tools may reach.
  context: { load: () => import("./context") },
  // One search and four progressive reads over every domain the run reaches
  //. Reads only; no rule of their own, so they keep the default
  // permission path.
  tools: {
    when: { requires: ["session"] },
    declare: {
      retrieval_search: { consent: "default", effect: "read" },
      retrieval_list_sources: { consent: "default", effect: "read" },
      retrieval_read_outline: { consent: "default", effect: "read" },
      retrieval_read: { consent: "default", effect: "read" },
      retrieval_locate: { consent: "default", effect: "read" },
    },
    load: () => import("./agent-tools"),
  },
  // The shared vector adapters and query embedding, for the kernel's send
  // paths. The code domain is its own member: a session's repository through
  // its Code Graph index, searched only by tool calls.
  provides: [
    { port: "retrieval-runtime", load: () => import("./runtime-port") },
    { port: "retrieval-domain", load: () => import("./code-domain") },
  ],
  // The rebuild drain: `reindex` jobs a profile change queues.
  runtimes: [
    {
      name: "retrieval-reindex",
      criticality: "optional",
      boot: "knowledge-agents",
      adapters: {
        desktop: "./runtime/reindex-worker",
        mobile: "./runtime/reindex-worker",
      },
      absent: {
        brain:
          "Every retrieval domain ingests in the renderer: the workspace knowledge controller, the knowledge-base manager and the twin job worker all run there, and so do the Dexie rows a rebuild rewrites. A brain drain would claim rebuilds it has no domain to run them in.",
      },
    },
  ],
})
