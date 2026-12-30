/**
 * Bridge between inbound connector originals (cached in Rust's encrypted
 * attachment cache) and the execution run's verified file inputs:
 *
 *   1. `persistInboundFileOriginals` moves each cached inbound original into
 *      the conversation's durable `SessionAsset` store (content-addressed,
 *      SHA-256 verified, visible in Conversation Files / FileSpace `/uploads`)
 *      and returns typed `FileHandoffItem[]` records with provenance.
 *   2. `stageConnectorInboundFiles` materializes those `FileHandoffItem[]`
 *      records into the connector turn's real working directory
 *      (`.cognia/inbound-inputs/<runId>/...`) via `stageRunFileInputs` right
 *      after `openConnectorWorkspaceTurn` resolves `cwd`, and prepends the
 *      nonce-tagged context section to the prompt.
 */

import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"
import { decodeBase64 } from "@cognia/plugin-contract/lib/share/encoding"
import type { SendContent } from "@cognia/agent-config-types"

import { captureDatabaseScope } from "@/lib/db/schema"
import { putSessionAsset } from "@/lib/db/session-assets"
import {
  prependRunFileInputsToPrompt,
  RUN_FILE_INPUT_MAX_BYTES,
  stageRunFileInputs,
  type RunFileUploadIo,
  type StagedRunFileInput,
} from "@/lib/execution/run-file-inputs"
import { listInboundOriginalRefs } from "@/lib/connectors/inbound-original-refs"
import { connectorsAttachmentRead } from "@/lib/connectors/tauri/commands"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { FileHandoffItem } from "@/types/execution/file-handoff"

export interface InboundOriginalFailure {
  name: string
  remoteRef: string
  reason: string
}

export interface PersistInboundOriginalsResult {
  items: FileHandoffItem[]
  failures: InboundOriginalFailure[]
}

export interface PersistInboundOriginalsDeps {
  readAttachment?: typeof connectorsAttachmentRead
  putAsset?: typeof putSessionAsset
  maxBytes?: number
  /** Policy toggle; false withholds binary original staging while keeping text extraction. */
  allowOriginalFiles?: boolean
}

function inboundAssetId(event: NormalizedInboundEvent, index: number, sha256Hex: string): string {
  const cleanAdapter = event.adapterId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48)
  const cleanMessage = event.messageId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64)
  return `inbound:${cleanAdapter}:${cleanMessage}:${index}:${sha256Hex.slice(0, 12)}`
}

/**
 * Copy inbound cached originals into `SessionAsset` so the bytes survive cache
 * eviction / housekeeping and can be verified & staged into any execution run.
 * Best-effort per attachment: one unreadable file never fails the rest.
 */
export async function persistInboundFileOriginals(
  sessionId: string,
  event: NormalizedInboundEvent,
  deps: PersistInboundOriginalsDeps = {}
): Promise<PersistInboundOriginalsResult> {
  if (deps.allowOriginalFiles === false) {
    return { items: [], failures: [] }
  }
  const refs = listInboundOriginalRefs(event)
  if (refs.length === 0) return { items: [], failures: [] }

  const scope = captureDatabaseScope()
  const readAttachment = deps.readAttachment ?? connectorsAttachmentRead
  const putAsset = deps.putAsset ?? putSessionAsset
  const maxBytes = deps.maxBytes ?? RUN_FILE_INPUT_MAX_BYTES

  const items: FileHandoffItem[] = []
  const failures: InboundOriginalFailure[] = []

  for (let index = 0; index < refs.length; index++) {
    const ref = refs[index]
    if (ref.sizeBytes > maxBytes) {
      failures.push({
        name: ref.name,
        remoteRef: ref.remoteRef,
        reason: `original exceeds ${maxBytes}-byte staging limit`,
      })
      continue
    }
    try {
      const b64 = await readAttachment(ref.adapterId, ref.remoteRef, maxBytes)
      scope.assertActive()
      if (!b64) {
        failures.push({
          name: ref.name,
          remoteRef: ref.remoteRef,
          reason: "cached original bytes unavailable",
        })
        continue
      }
      const bytes = decodeBase64(b64)
      if (bytes.byteLength === 0) {
        failures.push({
          name: ref.name,
          remoteRef: ref.remoteRef,
          reason: "original file is empty",
        })
        continue
      }
      const digest = bytesToHex(sha256(bytes))
      const assetId = inboundAssetId(event, index, digest)
      const blob = new Blob(
        [bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer],
        {
          type: ref.mimeType || "application/octet-stream",
        }
      )
      const stored = await putAsset({
        sessionId,
        assetId,
        blob,
        filename: ref.name,
        mediaType: ref.mimeType || "application/octet-stream",
      })
      scope.assertActive()
      items.push({
        assetId: stored.assetId,
        sessionId,
        filename: stored.filename,
        mediaType: stored.mediaType,
        byteSize: stored.byteSize,
        sha256: stored.contentHash.toLowerCase(),
        permission: "read",
        provenance: {
          adapterId: event.adapterId,
          originConversationKey: event.conversationKey,
          messageId: event.messageId,
          senderId: event.sender.remoteUserId,
        },
      })
    } catch (error) {
      scope.assertActive()
      failures.push({
        name: ref.name,
        remoteRef: ref.remoteRef,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return { items, failures }
}

export interface StageConnectorInboundFilesParams {
  runId: string
  root: string | undefined
  inputs: readonly FileHandoffItem[]
  prompt: SendContent
  loadBytes?: (item: FileHandoffItem) => Promise<Uint8Array | null>
  io?: RunFileUploadIo
  maxBytes?: number
  signal?: AbortSignal
}

export interface StageConnectorInboundFilesResult {
  staged: StagedRunFileInput[]
  prompt: SendContent
  skippedReason?: string
}

/**
 * Stage persisted inbound `FileHandoffItem`s into the connector run's resolved
 * working directory and attach their verified relative paths to the prompt.
 */
export async function stageConnectorInboundFiles(
  params: StageConnectorInboundFilesParams
): Promise<StageConnectorInboundFilesResult> {
  if (params.inputs.length === 0) {
    return { staged: [], prompt: params.prompt }
  }
  if (!params.root || !params.root.trim()) {
    return {
      staged: [],
      prompt: params.prompt,
      skippedReason: "no_working_directory",
    }
  }
  const staged = await stageRunFileInputs({
    runId: params.runId,
    root: params.root,
    inputs: params.inputs,
    loadBytes: params.loadBytes,
    io: params.io,
    maxBytes: params.maxBytes,
    signal: params.signal,
  })
  return {
    staged,
    prompt: prependRunFileInputsToPrompt(params.prompt, staged),
  }
}
