"use client"

/**
 * Whom a Bot or a Squad may contact, who may contact it, and what they said
 * (ADR-0278). The same card on a Bot's page and on a Squad's.
 *
 * A connection is one direction and needs both sides. The person who opens it
 * on one page grants that side; the row then says whose consent is missing and
 * offers it, so nothing is connected by accident and nobody has to look for
 * the other page. Taking a connection away closes both sides.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { BotIcon, HandshakeIcon, PlusIcon, UsersIcon, XIcon } from "lucide-react"
import { toast } from "sonner"

import { ConsoleSection } from "@/components/surface/console-section"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { useBotRuntimeReach } from "@/hooks/bots/use-bot-runtime-reach"
import {
  usePeerConnections,
  type PeerConnection,
  type PeerConnections,
  type PeerDirection,
} from "@/hooks/bots/use-peer-connections"
import { PEER_AUTOMATIC_LIMIT } from "@/lib/bot/peer/contract"
import type { PeerPartyKey, PeerRouteChange, PeerRouteRow } from "@/lib/db/peer-messages"

import { PeerExchangeList } from "./peer-exchange-list"

const MODES = ["notices", "ask", "automatic"] as const
type Mode = (typeof MODES)[number]

const modeOf = (route: PeerRouteRow): Mode =>
  route.accepts === "notices" ? "notices" : route.start
const changeOf = (mode: Mode): PeerRouteChange =>
  mode === "notices" ? { accepts: "notices" } : { accepts: "requests", start: mode }

export function PeerConnectionsSection({
  party,
  idPrefix,
}: {
  party: PeerPartyKey
  /** The page's own prefix for its cards. */
  idPrefix?: string
}) {
  const t = useTranslations("bots")
  const reach = useBotRuntimeReach()
  return (
    <ConsoleSection
      id="peers"
      {...(idPrefix ? { idPrefix } : {})}
      title={t("peers.title")}
      icon={HandshakeIcon}
      description={t("peers.description")}
      wide
    >
      {reach === "local" ? (
        <LocalPeerConnections key={party} party={party} />
      ) : (
        <p className="text-xs text-muted-foreground" data-testid="peer-connections-elsewhere">
          {t(reach === "none" ? "peers.noHost" : "peers.onHost")}
        </p>
      )}
    </ConsoleSection>
  )
}

function LocalPeerConnections({ party }: { party: PeerPartyKey }) {
  const peers = usePeerConnections(party)
  if (peers.loading) return <Skeleton className="h-24 w-full" data-testid="peer-loading" />
  return (
    <div className="flex flex-col gap-4" data-testid="peer-connections">
      <div className="grid gap-4 @2xl/console-card:grid-cols-2">
        <Direction direction="out" peers={peers} />
        <Direction direction="in" peers={peers} />
      </div>
      <PeerExchangeList exchanges={peers.exchanges} />
    </div>
  )
}

function Direction({ direction, peers }: { direction: PeerDirection; peers: PeerConnections }) {
  const t = useTranslations("bots")
  const [busy, setBusy] = useState(false)
  const connections = peers.connections[direction]
  const candidates = peers.candidates[direction]
  const own = direction === "out" ? "sendAllowed" : "receiveAllowed"
  const others = direction === "out" ? "receiveAllowed" : "sendAllowed"

  const change = async (other: PeerPartyKey, next: PeerRouteChange) => {
    setBusy(true)
    try {
      await peers.change(direction, other, next)
    } catch {
      toast.error(t("peers.saveFailed"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section aria-label={t(`peers.${direction}.title`)} className="min-w-0 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-xs font-medium">{t(`peers.${direction}.title`)}</h4>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 gap-1 px-2 text-xs"
              disabled={busy || candidates.length === 0}
              aria-label={t(`peers.${direction}.add`)}
              data-testid={`peer-add-${direction}`}
            >
              <PlusIcon aria-hidden className="size-3.5" />
              {t("peers.add")}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-h-72 max-w-72">
            {candidates.map((party) => (
              <DropdownMenuItem
                key={party.key}
                onSelect={() => void change(party.key, { [own]: true })}
              >
                <PartyIcon partyKey={party.key} />
                <span className="truncate">{party.name}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {connections.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {candidates.length === 0 ? t("peers.nobody") : t(`peers.${direction}.empty`)}
        </p>
      ) : (
        <ul className="divide-y">
          {connections.map((connection) => (
            <ConnectionRow
              key={connection.route.id}
              connection={connection}
              busy={busy}
              selfName={peers.self?.name ?? ""}
              // The one that would receive decides what a request can start.
              takesRequests={
                (direction === "out" ? connection.other : peers.self)?.takesRequests ?? false
              }
              onMode={(mode) => void change(connection.otherKey, changeOf(mode))}
              onAllow={() =>
                void change(connection.otherKey, {
                  [connection.waitsForOther ? others : own]: true,
                })
              }
              onRemove={() =>
                void change(connection.otherKey, { sendAllowed: false, receiveAllowed: false })
              }
            />
          ))}
        </ul>
      )}
    </section>
  )
}

function PartyIcon({ partyKey }: { partyKey: PeerPartyKey }) {
  const Icon = partyKey.startsWith("squad:") ? UsersIcon : BotIcon
  return <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
}

function ConnectionRow({
  connection,
  busy,
  selfName,
  takesRequests,
  onMode,
  onAllow,
  onRemove,
}: {
  connection: PeerConnection
  busy: boolean
  selfName: string
  takesRequests: boolean
  onMode: (mode: Mode) => void
  onAllow: () => void
  onRemove: () => void
}) {
  const t = useTranslations("bots")
  const { route, other, otherKey, open, waitsForOther } = connection
  const name = other?.name ?? t("peers.deleted")
  const mode = modeOf(route)
  return (
    <li className="space-y-1 py-2 first:pt-1" data-testid={`peer-connection-${route.id}`}>
      <div className="flex min-w-0 items-center gap-2">
        <PartyIcon partyKey={otherKey} />
        <span className="min-w-0 flex-1 truncate text-sm" title={name}>
          {name}
        </span>
        <Select
          value={mode}
          disabled={busy || !other}
          onValueChange={(next) => onMode(next as Mode)}
        >
          <SelectTrigger
            size="sm"
            className="h-7 max-w-[60%] text-xs"
            aria-label={t("peers.modeAria", { name })}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {MODES.map((value) => (
              <SelectItem key={value} value={value}>
                {t(`peers.mode.${value}`, { limit: PEER_AUTOMATIC_LIMIT.starts })}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          size="icon-sm"
          variant="ghost"
          className="size-7 shrink-0"
          disabled={busy}
          aria-label={t("peers.remove", { name })}
          onClick={onRemove}
        >
          <XIcon aria-hidden className="size-3.5" />
        </Button>
      </div>
      {!open && other ? (
        <div className="flex items-center justify-between gap-2 pl-5.5 text-xs">
          <span className="min-w-0 text-amber-700 dark:text-amber-400">
            {t("peers.waiting", { name: waitsForOther ? name : selfName })}
          </span>
          <Button
            size="sm"
            variant="outline"
            className="h-6 shrink-0 px-2 text-xs"
            disabled={busy}
            onClick={onAllow}
          >
            {t("peers.allow")}
          </Button>
        </div>
      ) : null}
      {open && other && mode !== "notices" && !takesRequests ? (
        <p className="pl-5.5 text-xs text-muted-foreground">{t("peers.noticesOnlyNow")}</p>
      ) : null}
    </li>
  )
}
