/**
 * The forms running workflows wait on, wherever they run: in this app's own
 * database, or on the Host it is paired with. One form component answers both.
 */

import Dexie from "dexie"

import {
  getHumanInputRequest,
  HOST_HUMAN_INPUT_RESPONDER,
  hostHumanInputActor,
  listHostHumanInputRequests,
  submitHumanInput,
} from "@/lib/db/workflow-human-input"
import { transport } from "@/lib/tauri/transport-instance"
import type {
  AssignedHumanInputRequest,
  HumanInputSubmissionResult,
  HumanInputValue,
} from "@/types/workflow/human-input"

export interface HumanInputAnswer {
  requestId: string
  actionId: string
  values: Record<string, HumanInputValue>
}

export type HumanInputAnswerResult =
  | { ok: true; completed: boolean }
  | {
      ok: false
      reason?: Extract<HumanInputSubmissionResult, { ok: false }>["reason"]
      message?: string
    }

export interface HumanInputFile {
  name: string
  mediaType: string
  bytes: Uint8Array
}

export interface HumanInputSource {
  /** The pending forms this person may answer. Throws when they cannot be read. */
  list: () => Promise<AssignedHumanInputRequest[]>
  /** Called whenever the list may have changed. */
  subscribe: (onChange: () => void) => () => void
  /** Keeps a file for one field; the reference it returns is that field's value. */
  upload: (requestId: string, fieldId: string, file: HumanInputFile) => Promise<string>
  submit: (answer: HumanInputAnswer) => Promise<HumanInputAnswerResult>
}

export const HUMAN_INPUT_EVENT_CHANNELS = [
  "workflow://human-input-request",
  "workflow://human-input-resolved",
] as const

/** The paired Host's forms, answered as this device. */
export const pairedHumanInputSource: HumanInputSource = {
  async list() {
    const result = await transport.call<{ requests?: AssignedHumanInputRequest[] } | null>(
      "workflow_human_input_list",
      {}
    )
    if (!Array.isArray(result?.requests)) throw new Error("The Host gave no list of forms")
    return result.requests
  },
  subscribe(onChange) {
    const offs = HUMAN_INPUT_EVENT_CHANNELS.map((channel) => transport.subscribe(channel, onChange))
    return () => offs.forEach((off) => off())
  },
  async upload(requestId, _fieldId, file) {
    const { uploadSessionAttachment } = await import("@/lib/companion/attachment-upload-client")
    return (await uploadSessionAttachment(`human-input:${requestId}`, file)).ref
  },
  async submit(answer) {
    const result = await transport.call<HumanInputAnswerResult | null>(
      "workflow_human_input_submit",
      { ...answer }
    )
    return result ?? { ok: false }
  },
}

/** This app's own forms, answered as the person in front of it. */
export const localHumanInputSource: HumanInputSource = {
  list: listHostHumanInputRequests,
  subscribe(onChange) {
    const subscription = Dexie.liveQuery(listHostHumanInputRequests).subscribe({
      next: onChange,
      // Reading the list again is what reports the failure.
      error: onChange,
    })
    return () => subscription.unsubscribe()
  },
  async upload(requestId, fieldId, file) {
    const request = await getHumanInputRequest(requestId)
    if (!request || request.status !== "pending") throw new Error("The form is no longer waiting")
    const { storeHumanInputUpload } = await import("@/lib/workflow/apps/human-input-service")
    const stored = await storeHumanInputUpload({
      request,
      responderId: HOST_HUMAN_INPUT_RESPONDER,
      fieldId,
      name: file.name,
      declaredMediaType: file.mediaType,
      bytes: file.bytes,
    })
    return stored.ref
  },
  async submit(answer) {
    const request = await getHumanInputRequest(answer.requestId)
    if (!request) return { ok: false, reason: "not-found" }
    const result = await submitHumanInput({ ...answer, actor: hostHumanInputActor(request) })
    return result.ok
      ? { ok: true, completed: result.completed }
      : {
          ok: false,
          reason: result.reason,
          ...(result.message ? { message: result.message } : {}),
        }
  },
}
