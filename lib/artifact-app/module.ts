import { defineHostModule } from "@/lib/modules/define"

// Artifact Apps (ADR-0261): a saved HTML or React Artifact installed on this
// machine with its own OS entry and window, running an immutable publication
// and keeping its data across publications. The publications themselves are
// the `artifact` module's; this module owns the Install, the app's data and
// its pre-publication snapshots, the window shell and the launch host. Other
// modules reach it only through the `artifact-installs` port.
export default defineHostModule({
  id: "artifact-app",
  kind: "module",
  stage: "beta",
  acceptance: { realSmoke: "pending" },
  dependsOn: ["artifact", "data"],
  tables: ["artifactAppInstalls", "artifactAppData", "artifactAppDataSnapshots"],
  // Which Artifacts are installed, for the artifact store's deletion guards
  // and every deletion prompt; and the agent-deletion and publish requests.
  provides: [{ port: "artifact-installs", load: () => import("./port") }],
  // The agent learns which artifacts of the conversation are installed and
  // what their data looks like (key names and value types, never values).
  context: { load: () => import("./context") },
  messages: "artifactApp",
})
