import { defineHostModule } from "@/lib/modules/define"

// Team files (ADR-0262): a workspace's files kept by the collaboration
// server, with immutable versions. This module is the shared client the
// CLI's `files` command, the Files location and the agent tools
// build on: the route client and its transports, `team:` locations, and
// resumable, verified uploads and downloads, plus the person's session
// (`./session`). A person's requests go through
// the collaboration module's grant exchange (`lib/collab/client.ts`).
//
// It provides the `team-files` port (`types/modules/ports/team-files.ts`):
// the Files sidebar group and location (`components/team-files/`,
// `hooks/team-files/`), "Save to team files", which Files, the
// conversation Files panel and live-shared session files open through it,
// and the composer's team file picker. It also provides the
// `team-file-run-inputs` port (`types/modules/ports/team-file-run-inputs.ts`,
// S6): the Host side of a chat turn's team file inputs, which the chat send
// path asks for before the agent starts (`./run-inputs`). Modules that only
// read team files ask the `team-files-queries` port
// (`types/modules/ports/team-files-queries.ts`, `./queries`).
export default defineHostModule({
  id: "team-files",
  kind: "module",
  stage: "beta",
  acceptance: { realSmoke: "pending" },
  dependsOn: ["collab", "data", "files-library"],
  provides: [
    { port: "team-files", load: () => import("./ports/team-files") },
    { port: "team-file-run-inputs", load: () => import("./ports/run-inputs") },
    { port: "team-files-queries", load: () => import("./ports/queries") },
  ],
  searchProviders: () => import("./search-provider"),
  // The agent's tools (S6, `./agent-tools`). Writes reach everyone in the
  // workspace, so they are outbound (ADR-0239) and ask before each call;
  // a download writes only into the run's own working directory. The reads
  // ask the collaboration server, so a personal-egress-fenced turn (ADR-0243)
  // has none of them: the workspace and path leave this desktop.
  tools: {
    when: { hosts: ["desktop", "web", "mobile", "brain"], requires: ["session"] },
    declare: {
      team_files_list: { consent: "allow", effect: "read", network: true },
      team_files_read: { consent: "allow", effect: "read", network: true },
      team_files_versions: { consent: "allow", effect: "read", network: true },
      team_files_download: { consent: "allow", effect: "write" },
      team_files_upload: { consent: "ask", effect: "outbound" },
      team_files_move: { consent: "ask", effect: "outbound", cancellable: false },
      team_files_trash: { consent: "ask", effect: "outbound", cancellable: false },
    },
    load: () => import("./agent-tools"),
  },
  api: [
    "lib/team-files/client.ts",
    "lib/team-files/download.ts",
    "lib/team-files/errors.ts",
    "lib/team-files/folders.ts",
    "lib/team-files/location.ts",
    "lib/team-files/upload.ts",
  ],
})
