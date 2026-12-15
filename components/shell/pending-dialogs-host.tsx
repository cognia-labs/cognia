"use client"

import dynamic from "next/dynamic"
import { useAskUserStore } from "@/stores/agent/ask-user-store"
import { usePendingGatesStore } from "@/stores/agent/pending-gates-store"
import { PendingDialogs } from "@/components/runtime/pending-dialogs"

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

// The shell binds module-owned queues while the runtime decides when the
// application is ready to mount their single consumer.
export function PendingDialogsHost() {
  const gates = usePendingGatesStore((s) => s.gates.length > 0)
  const ask = useAskUserStore((s) => Boolean(s.active))
  return (
    <PendingDialogs reportHost={<ReportProblemHost />}>
      {gates && <GateModalsHost />}
      {ask && <AskUserDialog />}
    </PendingDialogs>
  )
}
