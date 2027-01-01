import { defineHostModule } from "@/lib/modules/define"

// Collaboration (ADR-0177, ADR-0222, ADR-0241): conversations, rooms and
// workspaces shared through an org's collaboration service, their local
// mirror, live shared runs, and the org's membership, invitations and file
// sharing policy. The kernel asks about a shared conversation through the
// `shared-session-access` port and never imports this module.
export default defineHostModule({
  id: "collab",
  kind: "module",
  stage: "stable",
  acceptance: { realSmoke: "pending" },
  // The local mirror of shared conversations only this module reads.
  owns: ["lib/db/collab-chat-mirror.ts"],
  // What collaboration builds on (G4 checks this equals what it imports): the
  // backup crypto and live-query hook, the device id a run lease names, the
  // service URL normalizer, the authoritative transcript an export reads, the
  // patch parser a shared run's file cards use, issue links in notifications,
  // and the twin's LLM client type for a room catch-up. The file space builds
  // on collaboration, never the other way round.
  dependsOn: ["data", "device", "diagnostic-service", "export", "git", "issues", "twin"],
  // Whether the current person may read or change a shared conversation, who
  // its live run serves, and ending that run, for the paired-device transcript
  // reader, the chat run ledger and the action-review origin reader.
  provides: [
    { port: "shared-session-access", load: () => import("./ports/shared-session-access") },
  ],
  // The mirror tables only this module touches. The room membership and sync
  // state tables stay unclaimed while the chat surface's participant chip and
  // shared-session panel still read them directly.
  tables: [
    "collabChatApprovals",
    "collabChatAttachments",
    "collabChatEvents",
    "collabChatInvites",
    "collabChatSessions",
  ],
  // Every file another module imports: the client and its runtime
  // context, the connection and org scope, shared-chat availability, sync,
  // conversion, publishing and live frames for the chat surface, the shared
  // run coordinator the chat hooks drive, room settings and catch-up, invite
  // links, membership administration, refresh scheduling, file sharing policy,
  // and the org hooks the workspace, issues and canvas surfaces render.
  api: [
    "hooks/collab/use-access-requests.ts",
    "hooks/collab/use-access-reviews.ts",
    "hooks/collab/use-collab-access-signal.ts",
    "hooks/collab/use-collab-context.ts",
    "hooks/collab/use-collab-feature.ts",
    "hooks/collab/use-collab-mention-candidates.ts",
    "hooks/collab/use-current-collab-org.ts",
    "hooks/collab/use-joined-shared-rooms.ts",
    "hooks/collab/use-member-resources.ts",
    "hooks/collab/use-org-capabilities.ts",
    "hooks/collab/use-server-answer.ts",
    "hooks/collab/use-server-pages.ts",
    "hooks/collab/use-shared-chat-enabled.ts",
    "hooks/collab/use-shared-room-controls.ts",
    "hooks/collab/use-shared-room-settings.ts",
    "hooks/collab/use-shared-session-members.ts",
    "hooks/collab/use-shared-workspace-state.ts",
    "hooks/collab/use-shared-workspaces.ts",
    "lib/collab/capabilities.ts",
    "lib/collab/client.ts",
    "lib/collab/connection.ts",
    "lib/collab/current-org.ts",
    "lib/collab/file-requests.ts",
    "lib/collab/file-sharing-policy.ts",
    "lib/collab/membership-admin.ts",
    "lib/collab/multi-user-isolation.ts",
    "lib/collab/open-shared-session.ts",
    "lib/collab/person-labels.ts",
    "lib/collab/publish.ts",
    "lib/collab/refresh-scheduler.ts",
    "lib/collab/refresh.ts",
    "lib/collab/runtime-client.ts",
    "lib/collab/scope-events.ts",
    "lib/collab/session-permissions.ts",
    "lib/collab/shared-assistant-projection.ts",
    "lib/collab/shared-attachment-part.ts",
    "lib/collab/shared-chat-availability.ts",
    "lib/collab/shared-chat-conversion.ts",
    "lib/collab/shared-chat-from-now.ts",
    "lib/collab/shared-chat-sync.ts",
    "lib/collab/shared-import-batch.ts",
    "lib/collab/shared-live-frames.ts",
    "lib/collab/shared-reference-scan.ts",
    "lib/collab/shared-room-catch-up.ts",
    "lib/collab/shared-room-exit.ts",
    "lib/collab/shared-room-settings.ts",
    "lib/collab/shared-run-coordinator.ts",
    "lib/collab/shared-run-steer.ts",
    "lib/collab/shared-session-access.ts",
    "lib/collab/shared-sharing-attempt.ts",
    "lib/collab/shared-withheld-part.ts",
    "lib/collab/shared-workspaces.ts",
    "lib/collab/targeted-invite-link.ts",
  ],
})
