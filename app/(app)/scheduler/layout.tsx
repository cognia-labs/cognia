import type { Metadata } from "next"
import { PluginHostApprovalDialog } from "@/components/plugins/dialogs/plugin-host-approval-dialog"

export const metadata: Metadata = {
  title: "Task Scheduler - Cognia",
  description: "Manage automated tasks and workflows",
}

export default function SchedulerLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      {children}
      <PluginHostApprovalDialog />
    </>
  )
}
