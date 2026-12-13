// The persisted form of a conversation's surface binding: the value of the
// indexed `ChatSession.surfaceBindingKey` column (Dexie v131). It is part of
// the data layer's row format, so the data layer owns it: the resource
// workbench writes it (`lib/context-workbench/resource-session.ts`) and the
// storage cleanup reads it (`lib/storage/cleanup-ownership.ts`), which sits
// below the workbench.

import type { SessionSurfaceBinding } from "@cognia/agent-config-types"

/**
 * Flat, indexable rendering of a binding — the value persisted as
 * `ChatSession.surfaceBindingKey` (Dexie v131).
 *
 * Shared with the v131 backfill so a row written today and a row rewritten by
 * the upgrade produce byte-identical keys; a second derivation would drift.
 * Carries no workbench instance suffix, so every aside of one conversation
 * shares a key and can be enumerated with a single `.equals()`.
 */
export function surfaceBindingKey(binding: SessionSurfaceBinding): string {
  return bindingParts(binding).map(encodeURIComponent).join(":")
}

function bindingParts(binding: SessionSurfaceBinding): string[] {
  switch (binding.kind) {
    case "canvas-document":
      return ["canvas", binding.documentId]
    case "project-file":
      return ["project", binding.projectId, binding.rootId, binding.relPath]
    case "artifact":
      return ["artifact", binding.artifactId]
    case "workflow":
      return ["workflow", binding.workflowId]
    case "session":
      return ["session", binding.sessionId]
  }
}
