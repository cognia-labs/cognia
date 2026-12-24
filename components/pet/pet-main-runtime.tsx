// The pet's main-window runtime (ADR-0273). Only the main window opens the
// account database, so this is where the figure's look is resolved and handed
// over: it publishes the figure snapshot (look, do not disturb, what the pet
// conversation is doing, and what is unread in it) on the figure bridge,
// answers the figure's skin-asset requests, and runs what the figure asks for
// (open or toggle the pet card, do not disturb, open Settings).
// On the desktop it also mounts the pet card's bridge host (`PetCardHost`) and
// remembers where the card rests and whether it is pinned.
// It draws nothing; `PetMount` mounts it while the pet is on.

"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { liveQuery } from "dexie"
import type { AppSettings } from "@cognia/agent-config-types"
import { usePetLook } from "@/hooks/pet/use-pet-look"
import { usePetActivity } from "@/hooks/pet/use-pet-activity"
import { usePetPushes } from "@/hooks/pet/use-pet-pushes"
import { useTopic } from "@/hooks/use-topic"
import { getPetModel } from "@/lib/db/pet-models"
import { getPetSpritePack } from "@/lib/db/pet-sprite-packs"
import { getSessionState } from "@/lib/db/session-state"
import { getSession } from "@/lib/db/sessions"
import {
  NO_PET_FIGURE_UNREAD,
  petFigureUnreadOf,
  samePetFigureUnread,
  startMainFigureBridge,
  type MainFigureBridge,
  type PetFigureDndRequest,
  type PetFigureSnapshot,
  type PetFigureUnread,
} from "@/lib/pet/figure/bridge"
import { petFigureActivityOf } from "@/lib/pet/figure/activity"
import { highestPetActivity } from "@/lib/pet/activity/tray"
import { startMainLive2dAssets } from "@/lib/pet/live2d/asset-bridge"
import { startMainMediaAssets } from "@/lib/pet/media-packs/asset-bridge"
import { startMainSpriteAssets } from "@/lib/pet/sprite-v2/asset-bridge"
import {
  openPetCardWindow,
  startPetCardWindowSync,
  togglePetCardWindow,
} from "@/lib/pet/card/window"
import { endPetDnd, startPetDnd } from "@/lib/pet/set-dnd"
import { usePetSettingsView } from "@/lib/pet/settings"
import { petSettingsHref } from "@/lib/pet/settings-panes"
import { loadLive2dSkinAsset } from "@/lib/pet/skin-assets"
import { isTauri } from "@/lib/platform/detect"
import { useTrayStore } from "@/lib/tray/store"
import { showMainWindow } from "@/lib/tauri/overlay-windows"
import type { LiveVoiceCallPhase } from "@/lib/runtime/live-voice-call"
import { useChatStore } from "@/stores/chat/chat-store"
import { PetCardHost } from "./pet-card-host"

/** Run a do-not-disturb request from the figure's menu. */
export function runFigureDndRequest(request: PetFigureDndRequest): void {
  const write = request.action === "start" ? startPetDnd(request.durationMs) : endPetDnd()
  void write.catch((error) => console.warn("pet do-not-disturb request failed", error))
}

function watchRow<T>(read: (id: string) => Promise<T | undefined>) {
  return (id: string, next: (row: T | undefined) => void) => {
    const subscription = liveQuery(() => read(id)).subscribe({
      next,
      error: () => next(undefined),
    })
    return () => subscription.unsubscribe()
  }
}

/**
 * What is unread in the pet conversation: its `sessionState` unread count and
 * the session row's last-message preview, followed live.
 */
function usePetConversationUnread(conversationId: string | null): PetFigureUnread {
  const [watched, setWatched] = useState<{ id: string; unread: PetFigureUnread } | null>(null)
  useEffect(() => {
    if (conversationId === null) return
    const subscription = liveQuery(async () => {
      const [session, pointer] = await Promise.all([
        getSession(conversationId),
        getSessionState(conversationId),
      ])
      return petFigureUnreadOf({
        unreadCount: pointer?.unreadCount,
        lastMessagePreview: session?.lastMessagePreview,
        lastMessageAt: session?.lastMessageAt,
      })
    }).subscribe({
      next: (unread) =>
        setWatched((current) =>
          current?.id === conversationId && samePetFigureUnread(current.unread, unread)
            ? current
            : { id: conversationId, unread }
        ),
      error: (error: unknown) =>
        console.warn("pet figure could not follow the pet conversation's unread", error),
    })
    return () => subscription.unsubscribe()
  }, [conversationId])
  return watched !== null && watched.id === conversationId ? watched.unread : NO_PET_FIGURE_UNREAD
}

export function PetMainRuntime({ settings }: { settings: Readonly<AppSettings> }) {
  const router = useRouter()
  const { look, state } = usePetLook(settings)
  const dndUntil = state?.dndUntil ?? null
  const conversationId = useTopic("pet.conversation")?.conversationId ?? null
  const unread = usePetConversationUnread(conversationId)
  // The figure's expression follows the pet conversation's run, read from its
  // chat slice; the selector returns a string, so only a change re-renders.
  // The activity tray's highest state shows through while it rests.
  const tray = usePetActivity(conversationId)
  const trayTop = highestPetActivity(tray)
  usePetPushes(
    useMemo(
      () =>
        tray.rows
          .flatMap((row) => (row.section === "needs-you" ? [row.title] : []))
          .filter(Boolean),
      [tray]
    )
  )
  const [callPhase, setCallPhase] = useState<LiveVoiceCallPhase | null>(null)
  const activity = useChatStore((s) =>
    petFigureActivityOf(
      conversationId === null ? undefined : s.sessions[conversationId],
      trayTop,
      callPhase
    )
  )
  // With no figure on the desktop to carry the unread badge, the tray icon does.
  const figureHidden = usePetSettingsView((s) => s?.petSettings?.desktopPet?.enabled !== true)
  const unreadOnIcon = figureHidden && unread.count > 0
  useEffect(() => {
    useTrayStore.getState().setUnreadDot(unreadOnIcon)
    return () => useTrayStore.getState().setUnreadDot(false)
  }, [unreadOnIcon])
  const snapshot = useMemo<PetFigureSnapshot | null>(
    () => (look ? { look, dndUntil, activity, unread } : null),
    [look, dndUntil, activity, unread]
  )
  const snapshotRef = useRef(snapshot)
  const bridgeRef = useRef<MainFigureBridge | null>(null)
  const assetsRef = useRef<Array<{ sync(): void; dispose(): void }>>([])

  // The figure is a separate Tauri window; the browser has none to feed.
  useEffect(() => {
    if (!isTauri()) return
    const bridge = startMainFigureBridge({
      current: () => snapshotRef.current,
      onDnd: runFigureDndRequest,
      // A tap toggles the card; the bubble and the menu open it. The card
      // takes typing at once: the person reached for the pet to talk to it.
      onCard: (action) => {
        const run = action === "toggle" ? togglePetCardWindow : openPetCardWindow
        void run({ focus: true }).catch((error) =>
          console.warn("pet card could not be opened", error)
        )
      },
      onOpenSettings: () => {
        void showMainWindow()
        router.push(petSettingsHref())
      },
    })
    bridgeRef.current = bridge
    return () => {
      bridgeRef.current = null
      bridge.dispose()
    }
  }, [router])

  // The card window reports where it comes to rest and its pin; both are
  // remembered for its next open.
  useEffect(() => {
    if (!isTauri()) return
    return startPetCardWindowSync()
  }, [])

  // Skin assets the figure cannot read itself: only the selected one is
  // projected, and a selection change re-syncs it.
  useEffect(() => {
    if (!isTauri()) return
    const selection = () => snapshotRef.current?.look.selection
    const assets = [
      startMainLive2dAssets({
        selectedModel: () => {
          const s = selection()
          return s?.skinId === "live2d" ? s.modelId : undefined
        },
        readAsset: loadLive2dSkinAsset,
        watchRow: watchRow(getPetModel),
      }),
      startMainSpriteAssets({
        selectedPack: () => {
          const s = selection()
          return s?.skinId === "sprite-v2" ? s.packId : undefined
        },
        readPack: getPetSpritePack,
        watchRow: watchRow(getPetSpritePack),
      }),
      startMainMediaAssets({
        selectedPack: () => {
          const s = selection()
          return s?.skinId === "media" ? s.packId : undefined
        },
      }),
    ]
    assetsRef.current = assets
    return () => {
      assetsRef.current = []
      for (const asset of assets) asset.dispose()
    }
  }, [])

  useEffect(() => {
    snapshotRef.current = snapshot
    bridgeRef.current?.publish(snapshot)
    for (const asset of assetsRef.current) asset.sync()
  }, [snapshot])

  // The card is a separate Tauri window; the browser has none to answer.
  return isTauri() ? (
    <PetCardHost activity={tray} navigate={router.push} onCallPhase={setCallPhase} />
  ) : null
}

export default PetMainRuntime
