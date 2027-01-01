import { defineHostModule } from "@/lib/modules/define"

// Source control for agent changes (ADR-0227, ADR-0264 §6): the changeset
// pipeline (capture, review at the head, checks, approval), the integration
// queue that lands changesets into a branch, and the pull request a verified
// head is published and merged as. The records and the queue live in the
// Host's task-workspace crate; this module is their one TypeScript door.
export default defineHostModule({
  id: "scm",
  kind: "module",
  stage: "stable",
  acceptance: { realSmoke: "pending" },
  // What the pipeline builds on (G4 checks this equals what it imports): git
  // for the working tree and its review model, GitHub for the repository,
  // its credentials and the pull request, the integrations outbound hold a
  // held pull request push is released through, and the utility model client
  // type the review agent takes.
  dependsOn: ["git", "github", "integrations", "twin"],
  // What other modules may import: the Host door and its records, the review
  // and integration runtime, the publish and merge, the checked-out branch's
  // pull request, the repositories plugins and SSH hosts bring along, the
  // hand-off of a paired device to the desktop window, the source-control
  // service the harness verifies through, the review policy and check helpers
  // it reads, the hooks the Source Control panel uses, and the remote host and
  // source-control backend a repository on an SSH host runs through.
  api: [
    "hooks/scm/use-agent-changesets.ts",
    "hooks/scm/use-branch-pull-request.ts",
    "hooks/scm/use-plugin-repositories.ts",
    "lib/scm/branch-pull-request.ts",
    "lib/scm/handoff.ts",
    "lib/scm/host.ts",
    "lib/scm/integration/orchestrator.ts",
    "lib/scm/provider-registry.ts",
    "lib/scm/provider-watch.ts",
    "lib/scm/pull-request.ts",
    "lib/scm/remote/remote-git-host.ts",
    "lib/scm/remote/remote-source-control.ts",
    "lib/scm/remote/ssh-repository-provider.ts",
    "lib/scm/review/review-changeset.ts",
    "lib/scm/review/review-policy.ts",
    "lib/scm/runtime.ts",
    "lib/scm/service.ts",
    "lib/scm/types.ts",
    "lib/scm/verify/changeset-checks.ts",
  ],
  provides: [
    // Verifies a changeset-bound acceptance decision still matches the live
    // changeset and published PR head, without making the kernel import scm.
    { port: "changeset-acceptance", load: () => import("./ports/changeset-acceptance") },
  ],
  // A paired device asks the desktop window to go on where it is.
  hostWriteCommands: {
    commands: ["source_control_handoff_offer"],
    load: () => import("./host-writes"),
  },
  // A plugin's `ctx.changesets`, the changesets of its own execution roots,
  // and `ctx.sourceControl`, repositories of a system of its own.
  pluginApi: {
    namespaces: ["changesets", "sourceControl"],
    load: () => import("./plugin-api/plugin-api"),
  },
})
