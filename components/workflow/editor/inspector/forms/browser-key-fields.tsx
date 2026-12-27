"use client"

/**
 * The keys a browser step types into a page, below the step's schema form: one
 * per key a `fillForm` field names, and one per secret field of the recording a
 * `replayFlow` step replays.
 */

import { useTranslations } from "next-intl"
import { useLiveQuery } from "dexie-react-hooks"

import { requiredSecrets } from "@/lib/browser/recording/protocol"
import { getRecording } from "@/lib/db/browser-recordings"
import { formKeySlots } from "@/lib/workflow/credentials/form-key-slots"

import { readString } from "./shared"
import { StepKeyField } from "./step-key-field"

function BrowserKeyFields({ slots, url }: { slots: string[]; url?: string }) {
  const t = useTranslations("workflows.forms.stepKey.browser")
  return slots.map((slot) => (
    <StepKeyField
      key={slot}
      slot={slot}
      url={url}
      title={t("title", { slot })}
      hint={t("hint")}
      typed
    />
  ))
}

export function BrowserFormKeys({ params }: { params: Record<string, unknown> }) {
  return <BrowserKeyFields slots={formKeySlots(params)} />
}

export function BrowserReplayKeys({ params }: { params: Record<string, unknown> }) {
  const id = readString(params, "recordingId")
  const recording = useLiveQuery(async () => (id ? await getRecording(id) : undefined), [id])
  if (!recording) return null
  return <BrowserKeyFields slots={requiredSecrets(recording)} url={recording.baseUrl} />
}
