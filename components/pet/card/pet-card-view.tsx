"use client"

// The pet card window's page (ADR-0273 §4, §5): a view over the main window's
// runtime. It connects to the main window over the pet card bridge, shows
// "connecting" while it waits (retrying after 1s, 3s and 7s), offers to bring
// the main window forward when it never answers, lets the person pick a pet
// when there is none, and otherwise shows the pet conversation.
//
// It is also its window's chrome (§4, §6): the header (or a slim bar while
// there is no conversation to head) drags the window, pin and collapse sit at
// its end, Esc collapses, the page draws on the native glass or, where the
// platform has none or the person asked to reduce transparency, as an opaque
// card. The window is created hidden and shown after the first painted frame.

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { Loader2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { usePetCardSession, type PetCardSessionOptions } from "@/hooks/pet/use-pet-card-session"
import { usePetCardWindow } from "@/hooks/pet/use-pet-card-window"
import { scheduleOverlayWindowReveal } from "@/lib/tauri/overlay-reveal"
import { showMainWindow } from "@/lib/tauri/overlay-windows"
import { cn } from "@/lib/utils"
import { PetCardConversation } from "./pet-card-conversation"
import { PetCardPicker } from "./pet-card-picker"
import { PetCardShortcutOffer } from "./pet-card-shortcut-offer"
import { PetCardWindowControls } from "./pet-card-window-controls"

export interface PetCardViewProps {
  /** Test seams for the bridge channel and the frame source. */
  sessionOptions?: PetCardSessionOptions
}

export function PetCardView({ sessionOptions }: PetCardViewProps) {
  const t = useTranslations("pet.card")
  const session = usePetCardSession(sessionOptions)
  const cardWindow = usePetCardWindow()
  const { phase, snapshot } = session
  const [offerAnswered, setOfferAnswered] = useState(false)

  // A transparent page, so the window's native glass shows through.
  useEffect(() => {
    document.documentElement.setAttribute("data-pet-overlay", "1")
    return () => document.documentElement.removeAttribute("data-pet-overlay")
  }, [])

  // Created hidden; shown once its first frame painted (`overlay-reveal.ts`).
  useEffect(() => scheduleOverlayWindowReveal(), [])

  const { material } = cardWindow.appearance
  const controls = <PetCardWindowControls window={cardWindow} />
  const showsConversation =
    phase === "ready" && Boolean(snapshot?.pet) && Boolean(snapshot?.conversationId)

  const answerOffer = (take: boolean) => {
    setOfferAnswered(true)
    void session.request("answerShortcutOffer", { take }).catch((error: unknown) => {
      console.warn("the pet card's shortcut offer answer was not saved", error)
    })
  }

  return (
    <main
      className={cn(
        "flex h-dvh flex-col overflow-hidden rounded-2xl border text-foreground",
        material === "opaque" ? "border-border bg-background" : "border-border/40 bg-background/45"
      )}
      data-testid="pet-card"
      data-phase={phase}
      data-material={material}
    >
      {showsConversation ? null : (
        <header
          className="flex shrink-0 items-center justify-end px-2 py-1.5"
          data-tauri-drag-region
          data-testid="pet-card-window-bar"
        >
          {controls}
        </header>
      )}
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
          dictation={snapshot.dictation}
          callAvailability={snapshot.call}
          windowControls={controls}
          notice={
            snapshot.offerShortcut && !offerAnswered ? (
              <PetCardShortcutOffer onAnswer={answerOffer} />
            ) : null
          }
          focusRequest={cardWindow.shownCount}
        />
      ) : (
        <PetCardPicker request={session.request} onPicked={session.refresh} />
      )}
    </main>
  )
}
