/**
 * Unified run-level authorization for explicit session media and attachment reads (A06).
 *
 * Kept separate from `personal-visibility.ts` so existing suites that partially
 * mock `preparePersonalHistory` keep working while every explicit media lookup
 * (`video_generate`, `video_status`, `attachment_list/search/read`) shares one
 * visibility gate built on `preparePersonalHistory`.
 */

import type { UIMessage } from "ai"
import { parseMediaRef } from "@/lib/db/message-media"
import { collectMessageMediaHashes } from "@/lib/db/message-media-refs"
import { preparePersonalHistory } from "./personal-visibility"

export type SessionMediaReadTarget =
  | { kind: "media"; ref: string }
  | { kind: "session-asset"; assetId: string }
  | { kind: "video-job"; jobId: string }

/**
 * Collect every session-asset / video-job id authoritatively owned or produced
 * by a message's parts (A06).
 *
 * Intentionally inspects ONLY top-level attachment parts (`file` parts'
 * `extractedContent.attachmentId` / `videoAttachment.groupId`) and completed
 * tool outputs (`tool-*` / `dynamic-tool` `output.jobId`), NEVER tool `input`
 * arguments or arbitrary nested records — otherwise an unauthorized run could
 * self-launder access to a withheld asset simply by calling `attachment_read`
 * once and persisting its failed `input.assetId` on a public assistant message.
 */
export function collectMessageAssetIds(parts: unknown): Set<string> {
  const ids = new Set<string>()
  if (!Array.isArray(parts)) return ids
  for (const raw of parts) {
    if (!raw || typeof raw !== "object") continue
    const part = raw as Record<string, unknown>
    const type = typeof part.type === "string" ? part.type : ""
    if (type === "file") {
      const extracted = part.extractedContent as { attachmentId?: unknown } | undefined
      if (typeof extracted?.attachmentId === "string" && extracted.attachmentId) {
        ids.add(extracted.attachmentId)
      }
      const videoAtt = part.videoAttachment as { groupId?: unknown } | undefined
      if (typeof videoAtt?.groupId === "string" && videoAtt.groupId) {
        ids.add(videoAtt.groupId)
      }
      continue
    }
    const isVideoTool =
      type === "tool-video_generate" ||
      type === "tool-video_status" ||
      (type === "dynamic-tool" &&
        (part.toolName === "video_generate" || part.toolName === "video_status"))
    if (
      isVideoTool &&
      part.state !== "input-streaming" &&
      part.state !== "input-available" &&
      part.state !== "output-error" &&
      part.output &&
      typeof part.output === "object"
    ) {
      const output = part.output as { ok?: unknown; jobId?: unknown }
      if (output.ok !== false && typeof output.jobId === "string" && output.jobId) {
        ids.add(`video-${output.jobId}`)
      }
    }
  }
  return ids
}

function messageReferencesTarget(message: UIMessage, target: SessionMediaReadTarget): boolean {
  const parts = message.parts
  if (!Array.isArray(parts) || parts.length === 0) return false
  if (target.kind === "media") {
    const hash = parseMediaRef(target.ref) ?? target.ref
    return collectMessageMediaHashes(parts).includes(hash)
  }
  const assetIds = collectMessageAssetIds(parts)
  if (target.kind === "session-asset") {
    return assetIds.has(target.assetId)
  }
  return assetIds.has(`video-${target.jobId}`)
}

/**
 * Authorize an explicit read of a session media reference, attachment asset, or
 * video job against `executionRunId`'s personal visibility.
 *
 * - If no message in `messages` references the target (e.g. session-level asset
 *   not tied to a transcript message), returns `true` so existing session-scope
 *   ownership checks remain authoritative.
 * - If at least one message references the target, requires at least one
 *   referencing message to survive `preparePersonalHistory`. When `commitMarks`
 *   is true (the default), personal marks from that visible message are
 *   committed onto the consuming run.
 */
export async function authorizeSessionMediaRead(
  sessionId: string,
  messages: readonly UIMessage[],
  target: SessionMediaReadTarget,
  options: { executionRunId?: string; commitMarks?: boolean } = {}
): Promise<boolean> {
  const referencing = messages.filter((message) => messageReferencesTarget(message, target))
  if (referencing.length === 0) return true
  const check = await preparePersonalHistory(sessionId, referencing, {
    executionRunId: options.executionRunId,
    commitMarks: false,
  })
  const withheld = new Set(check.withheldMessageIds)
  const visible = referencing.find((message) => !withheld.has(message.id))
  if (!visible) return false
  if (options.commitMarks !== false) {
    await preparePersonalHistory(sessionId, [visible], {
      executionRunId: options.executionRunId,
      commitMarks: true,
    })
  }
  return true
}

/**
 * Return the set of session asset ids whose referencing messages in `messages`
 * are ALL withheld from `executionRunId`.
 */
export async function withheldSessionAssetIds(
  sessionId: string,
  messages: readonly UIMessage[],
  options: { executionRunId?: string } = {}
): Promise<Set<string>> {
  if (messages.length === 0) return new Set()
  const ownersByAsset = new Map<string, UIMessage[]>()
  for (const message of messages) {
    for (const assetId of collectMessageAssetIds(message.parts)) {
      const list = ownersByAsset.get(assetId)
      if (list) list.push(message)
      else ownersByAsset.set(assetId, [message])
    }
  }
  if (ownersByAsset.size === 0) return new Set()
  const referencedMessages = Array.from(new Set([...ownersByAsset.values()].flat()))
  const check = await preparePersonalHistory(sessionId, referencedMessages, {
    executionRunId: options.executionRunId,
    commitMarks: false,
  })
  const withheldIds = new Set(check.withheldMessageIds)
  const hiddenAssets = new Set<string>()
  for (const [assetId, owners] of ownersByAsset) {
    if (owners.every((owner) => withheldIds.has(owner.id))) {
      hiddenAssets.add(assetId)
    }
  }
  return hiddenAssets
}
