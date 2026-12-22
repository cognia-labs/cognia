// The pet card's side of handing a file to the main window (ADR-0273 §5, plan
// §4.2): one chunk at a time, each answered before the next goes, so neither
// window queues more than one chunk of a large video. The answer names the
// chunk the main window wants next, which is what makes a lost answer, a
// repeated chunk or a restarted main window resume instead of corrupting the
// file.

import { readBlobAsArrayBuffer } from "@cognia/ocr/blob-utils"

import { petCardFailureOf, type CardBridge } from "./bridge"
import {
  decodePetCardAttachmentState,
  PET_CARD_ATTACHMENT_CHUNK_BYTES,
  petCardChunkCount,
  type PetCardAttachmentState,
} from "./protocol"

/** Consecutive chunk requests that may go unanswered before the upload fails. */
const TIMEOUT_RETRIES = 2
/** Times the file may start over because the main window lost it. */
const RESTARTS = 2

export interface PetCardUploadInput {
  request: CardBridge["request"]
  conversationId: string
  uploadId: string
  file: File
  signal: AbortSignal
  /** The fraction of the file the main window has, 0..1. */
  onProgress(fraction: number): void
}

/**
 * Hand `file` over. Resolves with where it stands once every byte is in
 * (`preparing`, or already `ready` / `rejected`); rejects with the bridge's
 * error, or the signal's reason once aborted.
 */
export async function uploadPetCardAttachment(
  input: PetCardUploadInput
): Promise<Exclude<PetCardAttachmentState, { status: "receiving" }>> {
  const { file, signal, uploadId, conversationId } = input
  const count = petCardChunkCount(file.size)
  let index = 0
  let timeouts = 0
  let restarts = 0
  let stalled = 0
  for (;;) {
    signal.throwIfAborted()
    const start = index * PET_CARD_ATTACHMENT_CHUNK_BYTES
    const bytes = new Uint8Array(
      await readBlobAsArrayBuffer(file.slice(start, start + PET_CARD_ATTACHMENT_CHUNK_BYTES))
    )
    signal.throwIfAborted()
    let state: PetCardAttachmentState | null
    try {
      const answer = await input.request("attachmentChunk", {
        conversationId,
        uploadId,
        name: file.name,
        mediaType: file.type,
        size: file.size,
        index,
        bytes,
      })
      state = decodePetCardAttachmentState(answer.state)
    } catch (error) {
      signal.throwIfAborted()
      const failure = petCardFailureOf(error)
      if (failure === "timeout" && timeouts < TIMEOUT_RETRIES) {
        timeouts += 1
        continue
      }
      if (failure === "attachment-missing" && restarts < RESTARTS) {
        restarts += 1
        index = 0
        input.onProgress(0)
        continue
      }
      throw error
    }
    signal.throwIfAborted()
    timeouts = 0
    if (!state) throw new Error("malformed attachment state")
    if (state.status !== "receiving") return state
    // An upload that never advances is one the main window will not take.
    if (state.received === index && ++stalled > TIMEOUT_RETRIES) {
      throw new Error("the main window did not take the file")
    }
    if (state.received !== index) stalled = 0
    index = Math.min(state.received, count - 1)
    input.onProgress(state.received / count)
  }
}
