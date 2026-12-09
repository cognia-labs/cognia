"use client"

import { createContext } from "react"
import type { ChatSession } from "@cognia/agent-config-types"

/**
 * What the dock hands the overview panel through context. The transcript is
 * omitted on purpose so the dock does not re-render on each streamed token.
 *
 * Kept in its own leaf module so `ArtifactDock` can provide this context
 * without statically pulling `session-overview-panel.tsx` (~2,980 files) into
 * the initial chat workspace chunk before the overview panel opens.
 */
export interface SessionOverviewContextValue {
  session: ChatSession
  messageCount: number
  onNavigate: (panelId: string) => void
}

export const SessionOverviewContext = createContext<SessionOverviewContextValue | null>(null)
