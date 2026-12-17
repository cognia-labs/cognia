/**
 * Single-use Web Worker entry point for local audio transcoding.
 *
 * Accepts one `AudioTranscodeRequest`, runs `transcodeAudioBytes`, and posts
 * back either the transferred result buffer or a structured error payload.
 */

import {
  transcodeAudioBytes,
  AudioTranscodeError,
  type AudioTranscodeRequest,
  type TranscodedAudio,
} from "./transcode-core"

/** Message payload posted back from the audio transcoding Worker. */
export type AudioWorkerResponse =
  { result: TranscodedAudio } | { error: { code: AudioTranscodeError["code"]; message: string } }
interface WorkerScope {
  onmessage: ((event: MessageEvent<AudioTranscodeRequest>) => void) | null
  postMessage(message: AudioWorkerResponse, transfer?: Transferable[]): void
}
/** Bind a single-request message handler onto a Worker global scope. */
export function installAudioWorker(scope: WorkerScope): void {
  let started = false
  scope.onmessage = async (event) => {
    if (started) return
    started = true
    try {
      const result = await transcodeAudioBytes(event.data)
      scope.postMessage({ result }, [result.bytes.buffer as ArrayBuffer])
    } catch (error) {
      scope.postMessage({
        error: {
          code: error instanceof AudioTranscodeError ? error.code : "malformed",
          message: error instanceof AudioTranscodeError ? error.message : "Audio conversion failed",
        },
      })
    }
  }
}
// Importing the module for tests or SSR must never install a window handler.
if (
  !("document" in globalThis) &&
  typeof (globalThis as unknown as WorkerScope).postMessage === "function"
)
  installAudioWorker(globalThis as unknown as WorkerScope)
