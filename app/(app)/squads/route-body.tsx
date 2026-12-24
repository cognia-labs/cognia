"use client"

import { PeerConnectionsSection } from "@/components/bots/peer/peer-connections-section"
import { SquadFleetConsole } from "@/components/squads/squad-fleet-console"
import { SquadsMobileBody } from "@/components/mobile/squads/squads-mobile-body"
import type { SquadRouteState } from "@/hooks/squads/use-squad-route-state"
import { useCompactLayout } from "@/hooks/ui/use-compact-layout"
import { squadPartyKey } from "@/lib/bot/peer/parties"

export interface RouteBodyProps {
  route: SquadRouteState
}

/**
 * A Squad's connections to other Bots and Squads (ADR-0278). The bot module
 * owns them and builds on squads, so the page brings the two together.
 */
const renderSquadConnections = (squadId: string) => (
  <PeerConnectionsSection party={squadPartyKey(squadId)} idPrefix="squad-overview" />
)

export default function RouteBody(props: RouteBodyProps) {
  const compact = useCompactLayout()
  const extras = { renderExtras: renderSquadConnections }
  return compact ? (
    <SquadsMobileBody {...props} {...extras} />
  ) : (
    <SquadFleetConsole {...props} {...extras} />
  )
}
