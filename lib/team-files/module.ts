import { defineHostModule } from "@/lib/modules/define"

// Team files (ADR-0262): a workspace's files kept by the collaboration
// server, with immutable versions. This module is the shared client the
// CLI's `files` command, the Files location (S5) and the agent tools (S6)
// build on: the route client and its transports, `team:` locations, and
// resumable, verified uploads and downloads. A person's requests go through
// the collaboration module's grant exchange (`lib/collab/client.ts`).
export default defineHostModule({
  id: "team-files",
  kind: "module",
  stage: "beta",
  acceptance: { realSmoke: "pending" },
  dependsOn: ["collab"],
  api: [
    "lib/team-files/client.ts",
    "lib/team-files/download.ts",
    "lib/team-files/errors.ts",
    "lib/team-files/location.ts",
    "lib/team-files/upload.ts",
  ],
})
