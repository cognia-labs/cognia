"use client"

// The pet card window's page (ADR-0273 §4, §5): a view over the main window's
// runtime. It connects to the main window over the pet card bridge, shows
// "connecting" while it waits (retrying after 1s, 3s and 7s), offers to bring
// the main window forward when it never answers, lets the person pick a pet
// when there is none, and otherwise shows the pet conversation.

import { useEffect } from "react"
import { useTranslations } from "next-intl"
import { Loader2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { usePetCardSession, type PetCardSessionOptions } from "@/hooks/pet/use-pet-card-session"
import { showMainWindow } from "@/lib/tauri/overlay-windows"
import { PetCardConversation } from "./pet-card-conversation"
import { PetCardPicker } from "./pet-card-picker"

export interface PetCardViewProps {
  /** Test seams for the bridge channel and the frame source. */
  sessionOptions?: PetCardSessionOptions
}

export function PetCardView({ sessionOptions }: PetCardViewProps) {
  const t = useTranslations("pet.card")
  const session = usePetCardSession(sessionOptions)
  const { phase, snapshot } = session

  // A transparent page, so the window's native glass shows through.
  useEffect(() => {
    document.documentElement.setAttribute("data-pet-overlay", "1")
    return () => document.documentElement.removeAttribute("data-pet-overlay")
  }, [])

  return (
    <main
      className="flex h-dvh flex-col overflow-hidden rounded-xl border border-border/50 bg-background/80 text-foreground backdrop-blur-xl"
      data-testid="pet-card"
      data-phase={phase}
    >
      {phase === "connecting" ? (
        <div
          className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-sm text-muted-foreground"
          data-testid="pet-card-connecting"
        >
          <Loader2Icon className="size-5 animate-spin" aria-hidden />
          <p>{t("connecting")}</p>
        </div>
      ) : phase === "unreachable" ? (
        <div
          className="flex flex-1 flex-col items-center justify-center gap-3 p-4 text-center"
          data-testid="pet-card-unreachable"
          role="alert"
        >
          <p className="text-sm text-pretty text-muted-foreground">{t("unreachable")}</p>
          <div className="flex gap-2">
            <Button
              size="sm"
              onClick={() => {
                void showMainWindow()
                session.retry()
              }}
              data-testid="pet-card-open-main"
            >
              {t("openMainWindow")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={session.retry}
              data-testid="pet-card-retry"
            >
              {t("retry")}
            </Button>
          </div>
        </div>
      ) : snapshot?.pet && snapshot.conversationId ? (
        <PetCardConversation
          key={snapshot.conversationId}
          session={session}
          pet={snapshot.pet}
          conversationId={snapshot.conversationId}
          dndUntil={snapshot.dndUntil}
        />
      ) : (
        <PetCardPicker request={session.request} onPicked={session.refresh} />
      )}
    </main>
  )
}
