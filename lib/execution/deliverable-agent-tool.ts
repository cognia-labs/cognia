/**
 * Host built-in `deliver_file` tool (Gap 4).
 *
 * Lets any agent turn with an open deliverable scope declare a workspace file
 * (or authorized child deliverable assetId) for delivery. Execution validates,
 * checks container integrity and PII, and freezes an immutable `SessionAsset`
 * snapshot before the workspace turn lease settles.
 */

import { findDeliverableTurnScope } from "@/lib/execution/deliverables"

export const DELIVER_FILE_TOOL_NAME = "deliver_file"
export const DELIVER_FILE_PLUGIN_ID = "cognia-deliverable-builtin"

export function isDeliverableBuiltinTool(name: string): boolean {
  return name === DELIVER_FILE_TOOL_NAME
}

export function buildDeliverableManifestEntries() {
  return [
    {
      name: DELIVER_FILE_TOOL_NAME,
      pluginId: DELIVER_FILE_PLUGIN_ID,
      description:
        "Register a finished file for delivery back to the user or parent agent. " +
        "Pass `path` (a relative path inside the working directory, e.g. 'out/report.xlsx') " +
        "after writing the file, OR pass `assetId` to relay a deliverable produced by a subagent. " +
        "The Host verifies the file immediately and freezes an immutable copy for delivery.",
      jsonSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: {
            type: "string",
            minLength: 1,
            maxLength: 512,
            description:
              "Relative path inside the working directory of the file to deliver. Mutually exclusive with `assetId`.",
          },
          assetId: {
            type: "string",
            minLength: 1,
            maxLength: 256,
            description:
              "Immutable assetId returned by a subagent deliverable to relay. Mutually exclusive with `path`.",
          },
          filename: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description: "Optional display filename override for the recipient.",
          },
          mimeType: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            description: "Optional MIME type override (inferred from filename when omitted).",
          },
          caption: {
            type: "string",
            minLength: 1,
            maxLength: 1024,
            description: "Optional short caption accompanying the delivered file.",
          },
        },
      },
    },
  ]
}

export interface DeliverableToolContext {
  sessionId: string
  executionRunId?: string
  abortSignal?: AbortSignal
}

export async function runDeliverableBuiltinTool(
  args: Record<string, unknown>,
  context: DeliverableToolContext
): Promise<unknown> {
  if (!context.sessionId.trim()) {
    return { ok: false, code: "session_required", message: "deliver_file requires a session" }
  }
  if (context.abortSignal?.aborted) {
    return { ok: false, code: "cancelled", message: "deliver_file was cancelled" }
  }
  const scope = findDeliverableTurnScope(context.sessionId, context.executionRunId)
  if (!scope) {
    return {
      ok: false,
      code: "scope_unavailable",
      message: "file delivery is not active for this turn",
    }
  }
  const allowedKeys = new Set(["path", "assetId", "filename", "mimeType", "caption"])
  if (Object.keys(args).some((key) => !allowedKeys.has(key))) {
    return { ok: false, code: "invalid_arguments", message: "unexpected argument in deliver_file" }
  }
  return scope.register({
    ...(typeof args.path === "string" ? { path: args.path } : {}),
    ...(typeof args.assetId === "string" ? { assetId: args.assetId } : {}),
    ...(typeof args.filename === "string" ? { filename: args.filename } : {}),
    ...(typeof args.mimeType === "string" ? { mimeType: args.mimeType } : {}),
    ...(typeof args.caption === "string" ? { caption: args.caption } : {}),
  })
}
