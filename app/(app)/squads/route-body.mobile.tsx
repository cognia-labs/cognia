"use client"

import { PeerConnectionsSection } from "@/components/bots/peer/peer-connections-section"
import { SquadsMobileBody } from "@/components/mobile/squads/squads-mobile-body"
import { squadPartyKey } from "@/lib/bot/peer/parties"
import type { RouteBodyProps } from "./route-body"

export default function RouteBody(props: RouteBodyProps) {
  return (
    <SquadsMobileBody
      {...props}
      renderExtras={(squadId) => (
        <PeerConnectionsSection party={squadPartyKey(squadId)} idPrefix="squad-overview" />
      )}
    />
  )
}
