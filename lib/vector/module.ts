import { defineHostModule } from "@/lib/modules/define"

// The host side of `@cognia/vector`: the runtime adapters each host installs
// at boot (the desktop shell, the headless Node backend and the CLI), so the package
// can reach the platform probe and the sidecar's Bedrock embedding model
// without importing the app. The agent's own `vector_*` tools are gone
// (ADR-0115 §12); `ctx.vector` and the retrieval settings, which point it at
// the configured backend on save, use the package through
// `stores/vector/vector-store.ts`.
export default defineHostModule({
  id: "vector",
  kind: "module",
  stage: "stable",
  acceptance: { realSmoke: "pending" },
  dependsOn: [],
  api: ["lib/vector/runtime-adapters.ts", "stores/vector/vector-store.ts"],
})
