"use client"

import type { ReactNode } from "react"
import { useUIStore } from "@/stores/ui"

// The UI store retains report requests even before the shell's chunk loads.
export function PendingDialogs({
  reportHost,
  children,
}: {
  reportHost: ReactNode
  children: ReactNode
}) {
  const report = useUIStore((s) => Boolean(s.pendingReportRequest))
  return (
    <>
      {report && reportHost}
      {children}
    </>
  )
}
