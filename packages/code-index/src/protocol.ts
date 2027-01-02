// What crosses between the thread that asks (`threaded-index.ts`) and the index's
// own (`worker.ts`).

import type { IndexServiceOptions } from "./index-service.ts"
import { IndexUnavailableError } from "./store.ts"

export const ROLE = "code-index"

/** What can cross to the thread. */
export type ThreadOptions = Pick<
  IndexServiceOptions,
  "root" | "database" | "exclude" | "watch" | "resources"
>

/** What an index's thread is started with. */
export interface IndexWorkerData {
  role: typeof ROLE
  options: ThreadOptions
}

/** The questions, as `CodeIndex` answers them. */
export type Method =
  "refresh" | "search" | "inspect" | "traverse" | "files" | "status" | "statistics"

export type Request =
  /** `options` go last, without their signal. */
  | { type: "ask"; id: number; method: Method; args: unknown[]; options: object | null }
  | { type: "abort"; id: number }
  | { type: "changes"; paths: readonly string[] }
  | { type: "watch" }
  | { type: "close" }

/** A failure, as it crosses the thread boundary. */
export interface WireError {
  message: string
  /** It was an `IndexUnavailableError`. */
  unavailable: boolean
}

export type Reply =
  | { type: "ready" }
  | { type: "answer"; id: number; value: unknown }
  | { type: "failed"; id: number; error: WireError }
  | { type: "busy"; isBusy: boolean }

export const toWire = (error: unknown): WireError => ({
  message: error instanceof Error ? error.message : String(error),
  unavailable: error instanceof IndexUnavailableError,
})

export const fromWire = ({ message, unavailable }: WireError): Error =>
  unavailable ? new IndexUnavailableError(message) : new Error(message)
