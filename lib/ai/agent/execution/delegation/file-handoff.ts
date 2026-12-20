/**
 * Cross-agent permissioned file handoff (Gap 6).
 *
 * Enforces least-privilege file sharing between a parent agent and a dispatched
 * child subagent:
 *   1. Parent → Child (`authorizeAndStageChildFileInputs`): verifies each
 *      requested `assetId` belongs to the parent session, passes
 *      `authorizeSessionMediaRead` (ADR-0243 personal visibility), clamps
 *      permission against the parent's resolved permission ceiling, and stages
 *      SHA-256-verified copies into `.cognia/inbound-inputs/<childRunId>/`.
 *   2. Child → Parent (`promoteChildDeliverablesToParent`): child subagents
 *      freeze outputs via `deliver_file` into the parent's `SessionAsset` store
 *      (never sending directly to an external IM channel), and this helper
 *      grants the parent's open deliverable scope explicit relay permission on
 *      those returned `assetId`s.
 */

import type { UIMessage } from "ai"
import type { AgentPermissionCeiling } from "@cognia/plugin-contract/types/agent/permission-ceiling"
import type { FileHandoffItem, FileHandoffPermission } from "@/types/execution/file-handoff"
import { getSessionAssetMetadata } from "@/lib/db/session-assets"
import { findDeliverableTurnScope } from "@/lib/execution/deliverables"
import {
  prependRunFileInputsToPrompt,
  stageRunFileInputs,
  type RunFileUploadIo,
} from "@/lib/execution/run-file-inputs"
import { authorizeSessionMediaRead } from "@/lib/execution/session-media-visibility"

export interface DispatchInputFileGrant {
  assetId: string
  permission?: FileHandoffPermission
}

export interface AuthorizeChildFileInputsParams {
  parentSessionId: string
  parentExecutionRunId?: string
  childRunId: string
  cwd?: string
  prompt: string
  inputFiles: readonly DispatchInputFileGrant[]
  parentCeiling?: AgentPermissionCeiling
  signal?: AbortSignal
  deps?: {
    getMetadata?: typeof getSessionAssetMetadata
    listMessages?: (sessionId: string) => Promise<UIMessage[]>
    authorizeRead?: typeof authorizeSessionMediaRead
    loadBytes?: (item: FileHandoffItem) => Promise<Uint8Array | null>
    io?: RunFileUploadIo
  }
}

export type AuthorizeChildFileInputsResult =
  | {
      ok: true
      items: FileHandoffItem[]
      prompt: string
      allowChildRelayIds: string[]
    }
  | { ok: false; message: string }

function clampChildFilePermission(
  requested: FileHandoffPermission | undefined,
  parentCeiling: AgentPermissionCeiling | undefined
): FileHandoffPermission {
  const mode = parentCeiling?.permissionMode
  if (mode === "plan" || mode === "dontAsk") return "read"
  return requested === "deliver" ? "deliver" : "read"
}

export async function authorizeAndStageChildFileInputs(
  params: AuthorizeChildFileInputsParams
): Promise<AuthorizeChildFileInputsResult> {
  if (params.inputFiles.length === 0) {
    return { ok: true, items: [], prompt: params.prompt, allowChildRelayIds: [] }
  }

  const getMetadata = params.deps?.getMetadata ?? getSessionAssetMetadata
  const authorizeRead = params.deps?.authorizeRead ?? authorizeSessionMediaRead
  let sessionMessages: UIMessage[] | undefined
  const loadMessages = async (): Promise<UIMessage[]> => {
    if (sessionMessages !== undefined) return sessionMessages
    if (params.deps?.listMessages) {
      sessionMessages = await params.deps.listMessages(params.parentSessionId)
    } else {
      const { listMessages } = await import("@/lib/db/messages")
      sessionMessages = await listMessages(params.parentSessionId).catch(() => [])
    }
    return sessionMessages
  }

  const items: FileHandoffItem[] = []
  const allowChildRelayIds: string[] = []

  for (const grant of params.inputFiles) {
    const meta = await getMetadata(params.parentSessionId, grant.assetId)
    if (!meta || !meta.sourceAvailable) {
      return {
        ok: false,
        message: `Input file "${grant.assetId}" is not available in the parent session.`,
      }
    }
    const messages = await loadMessages()
    const visible = await authorizeRead(
      params.parentSessionId,
      messages,
      { kind: "session-asset", assetId: grant.assetId },
      { executionRunId: params.parentExecutionRunId, commitMarks: true }
    )
    if (!visible) {
      return {
        ok: false,
        message: `Input file "${grant.assetId}" is withheld from this execution run.`,
      }
    }
    const permission = clampChildFilePermission(grant.permission, params.parentCeiling)
    if (permission === "deliver") allowChildRelayIds.push(meta.assetId)
    items.push({
      assetId: meta.assetId,
      sessionId: params.parentSessionId,
      filename: meta.filename,
      mediaType: meta.mediaType,
      byteSize: meta.byteSize,
      sha256: meta.contentHash.toLowerCase(),
      permission,
      provenance: {
        ...(params.parentExecutionRunId ? { sourceRunId: params.parentExecutionRunId } : {}),
      },
    })
  }

  if (!params.cwd || !params.cwd.trim()) {
    return {
      ok: false,
      message:
        "Cannot stage inputFiles for subagent because the parent run has no working directory.",
    }
  }

  try {
    const staged = await stageRunFileInputs({
      runId: params.childRunId,
      root: params.cwd,
      inputs: items,
      loadBytes: params.deps?.loadBytes,
      io: params.deps?.io,
      signal: params.signal,
    })
    const promptWithFiles = prependRunFileInputsToPrompt(params.prompt, staged)
    return {
      ok: true,
      items,
      prompt: typeof promptWithFiles === "string" ? promptWithFiles : params.prompt,
      allowChildRelayIds,
    }
  } catch (error) {
    return {
      ok: false,
      message: `Failed to stage subagent inputFiles: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/**
 * Grant the parent turn's open deliverable scope relay permission for every
 * immutable deliverable produced by its child subagent.
 */
export function promoteChildDeliverablesToParent(
  parentSessionId: string,
  parentExecutionRunId: string | undefined,
  deliverables: readonly FileHandoffItem[]
): void {
  if (deliverables.length === 0) return
  const parentScope = findDeliverableTurnScope(parentSessionId, parentExecutionRunId)
  if (!parentScope) return
  for (const item of deliverables) {
    parentScope.allowRelayAsset(item.assetId)
  }
}
