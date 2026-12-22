// The files the pet card handed over, as the main window holds them (ADR-0273
// §5, plan §4.2). The card has no attachment pipeline: it needs the document
// parsers, the video sampler and the account's plugins, which only the main
// window runs. So the card sends a file's bytes in order, this store puts them
// together and gives the whole file to that pipeline, and a send takes what
// came out of it.
//
// A chunk that arrives twice (the card retrying after a lost answer) is not
// added twice. Received bytes are kept as blob parts, which the webview may
// page to disk, so a 500 MB video does not sit in this window's script heap.
// The card keeps its own copy of every file, so letting an upload go here only
// means the card hands it over again.

import { COMPOSER_MAX_ATTACHMENTS } from "@/lib/chat/attachments/prepare"
import type { OutboundAttachmentRefusal } from "@/lib/chat/attachments/prepare-outbound"
import {
  petCardChunkCount,
  type PetCardAttachmentChunk,
  type PetCardAttachmentState,
  type PetCardError,
} from "./protocol"

/** One message's files on their way out, and the next message's being staged. */
const UPLOAD_LIMIT = COMPOSER_MAX_ATTACHMENTS * 2
/** The card redraws a video's progress in steps of this much. */
const PROGRESS_STEP = 0.02

export interface PetCardUploadedFile {
  uploadId: string
  file: File
}

/** What the attachment pipeline made of a file. */
export type PetCardPreparation<P> =
  { ok: true; value: P } | { ok: false; reason: OutboundAttachmentRefusal }

export interface PetCardUploadsDeps<P> {
  prepare(
    file: PetCardUploadedFile,
    signal: AbortSignal,
    onProgress: (fraction: number) => void
  ): Promise<PetCardPreparation<P>>
  /** An upload moved on by itself (preparation progressed or ended). */
  onChange(uploadId: string, state: PetCardAttachmentState): void
}

export interface PetCardUploads<P> {
  /** Take one chunk. Null when it belongs to an upload this window does not hold. */
  receive(chunk: PetCardAttachmentChunk): PetCardAttachmentState | null
  /** The prepared files a send names, in its order, or why it cannot go out. */
  collect(uploadIds: readonly string[]):
    | { ok: true; items: P[] }
    | {
        ok: false
        error: Extract<
          PetCardError,
          "attachment-missing" | "attachment-pending" | "attachment-rejected"
        >
      }
  discard(uploadId: string): void
  clear(): void
}

interface Upload<P> {
  name: string
  mediaType: string
  size: number
  parts: Blob[]
  state: PetCardAttachmentState
  prepared?: P
  abort: AbortController
}

export function createPetCardUploads<P>(deps: PetCardUploadsDeps<P>): PetCardUploads<P> {
  const uploads = new Map<string, Upload<P>>()

  const discard = (uploadId: string) => {
    uploads.get(uploadId)?.abort.abort()
    uploads.delete(uploadId)
  }

  const prepare = async (uploadId: string, upload: Upload<P>) => {
    const file = new File(upload.parts, upload.name, { type: upload.mediaType })
    upload.parts = []
    const isCurrent = () => uploads.get(uploadId) === upload
    const settle = (state: PetCardAttachmentState) => {
      upload.state = state
      deps.onChange(uploadId, state)
    }
    let shown = 0
    try {
      const result = await deps.prepare({ uploadId, file }, upload.abort.signal, (fraction) => {
        if (!isCurrent() || (fraction < 1 && fraction - shown < PROGRESS_STEP)) return
        shown = fraction
        settle({ status: "preparing", progress: fraction })
      })
      if (!isCurrent()) return
      if (result.ok) {
        upload.prepared = result.value
        settle({ status: "ready" })
      } else {
        settle({ status: "rejected", reason: result.reason })
      }
    } catch {
      if (isCurrent()) settle({ status: "rejected", reason: "parse-failed" })
    }
  }

  return {
    receive(chunk) {
      let upload = uploads.get(chunk.uploadId)
      if (!upload) {
        if (chunk.index !== 0) return null
        while (uploads.size >= UPLOAD_LIMIT) discard(uploads.keys().next().value!)
        upload = {
          name: chunk.name,
          mediaType: chunk.mediaType,
          size: chunk.size,
          parts: [],
          state: { status: "receiving", received: 0 },
          abort: new AbortController(),
        }
        uploads.set(chunk.uploadId, upload)
      }
      if (upload.state.status !== "receiving") return upload.state
      // Out of turn: a repeat, or one past a gap. Either way the answer tells
      // the card which chunk comes next.
      if (chunk.index !== upload.state.received || chunk.size !== upload.size) return upload.state
      upload.parts.push(new Blob([chunk.bytes as BlobPart]))
      const received = upload.state.received + 1
      if (received < petCardChunkCount(upload.size)) {
        upload.state = { status: "receiving", received }
        return upload.state
      }
      const state: PetCardAttachmentState = { status: "preparing" }
      upload.state = state
      void prepare(chunk.uploadId, upload)
      return state
    },
    collect(uploadIds) {
      const items: P[] = []
      for (const uploadId of uploadIds) {
        const upload = uploads.get(uploadId)
        if (!upload) return { ok: false, error: "attachment-missing" }
        if (upload.state.status === "rejected") return { ok: false, error: "attachment-rejected" }
        if (upload.state.status !== "ready") return { ok: false, error: "attachment-pending" }
        items.push(upload.prepared as P)
      }
      return { ok: true, items }
    },
    discard,
    clear() {
      for (const uploadId of [...uploads.keys()]) discard(uploadId)
    },
  }
}
