"use client"

import { useState } from "react"
import dynamic from "next/dynamic"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { useAskUserStore } from "@/stores/agent/ask-user-store"
import { usePendingGatesStore } from "@/stores/agent/pending-gates-store"
import { useLiveVoiceCallRequests } from "@/lib/voice/live/call-request"
import { PendingDialogs } from "@/components/runtime/pending-dialogs"
import { RuntimeInitializerBoundary } from "@/components/runtime/runtime-initializer-boundary"

const ReportProblemHost = dynamic(
  () => import("@/components/support/report-problem-host").then((m) => m.ReportProblemHost),
  { ssr: false }
)
const GateModalsHost = dynamic(
  () => import("@/components/agent/team/gate-modals-host").then((m) => m.GateModalsHost),
  { ssr: false }
)
const AskUserDialog = dynamic(
  () => import("@/components/chat/ask-user-dialog").then((m) => m.AskUserDialog),
  { ssr: false }
)
const loadLiveVoiceDialog = () =>
  dynamic(
    () => import("@/components/chat/composer/live-voice-dialog").then((m) => m.LiveVoiceDialog),
    { ssr: false }
  )

/**
 * The call stays mounted for good, so it must not take the approvals and
 * questions beside it down when it breaks.
 */
function LiveVoiceCall() {
  const t = useTranslations("chat.composer.voice.live")
  const drop = useLiveVoiceCallRequests((s) => s.drop)
  // Made for this mount: a component remembers that its chunk did not load.
  const [Call] = useState(loadLiveVoiceDialog)
  return (
    <RuntimeInitializerBoundary
      name="live-voice-call"
      onFailed={() => {
        drop()
        toast.error(t("errors.crashed"))
      }}
    >
      <Call />
    </RuntimeInitializerBoundary>
  )
}

// The shell binds module-owned queues while the runtime decides when the
// application is ready to mount their single consumer.
export function PendingDialogsHost() {
  const gates = usePendingGatesStore((s) => s.gates.length > 0)
  const ask = useAskUserStore((s) => Boolean(s.active))
  const call = useLiveVoiceCallRequests((s) => s.used)
  return (
    <PendingDialogs reportHost={<ReportProblemHost />}>
      {gates && <GateModalsHost />}
      {ask && <AskUserDialog />}
      {call && <LiveVoiceCall />}
    </PendingDialogs>
  )
}
