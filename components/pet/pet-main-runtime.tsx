// The pet's main-window runtime (ADR-0273). Only the main window opens the
// account database, so this is where the figure's look is resolved and handed
// over: it publishes the figure snapshot (look and do not disturb) on the
// figure bridge, answers the figure's skin-asset requests, and runs what the
// figure asks for (open the pet conversation, do not disturb, open Settings).
// On the desktop it also mounts the pet card's bridge host (`PetCardHost`).
// It draws nothing; `PetMount` mounts it while the pet is on.

"use client"

import { useEffect, useMemo, useRef } from "react"
import { useRouter } from "next/navigation"
import { liveQuery } from "dexie"
import type { AppSettings } from "@cognia/agent-config-types"
import { usePetLook } from "@/hooks/pet/use-pet-look"
import { getPetModel } from "@/lib/db/pet-models"
import { getPetSpritePack } from "@/lib/db/pet-sprite-packs"
import {
  startMainFigureBridge,
  type MainFigureBridge,
  type PetFigureDndRequest,
  type PetFigureSnapshot,
} from "@/lib/pet/figure/bridge"
import { startMainLive2dAssets } from "@/lib/pet/live2d/asset-bridge"
import { startMainMediaAssets } from "@/lib/pet/media-packs/asset-bridge"
import { startMainSpriteAssets } from "@/lib/pet/sprite-v2/asset-bridge"
import { requestPetConversation } from "@/lib/pet/open-conversation"
import { endPetDnd, startPetDnd } from "@/lib/pet/set-dnd"
import { petSettingsHref } from "@/lib/pet/settings-panes"
import { loadLive2dSkinAsset } from "@/lib/pet/skin-assets"
import { isTauri } from "@/lib/platform/detect"
import { showMainWindow } from "@/lib/tauri/overlay-windows"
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

export function PetMainRuntime({ settings }: { settings: Readonly<AppSettings> }) {
  const router = useRouter()
  const { look, state } = usePetLook(settings)
  const dndUntil = state?.dndUntil ?? null
  const snapshot = useMemo<PetFigureSnapshot | null>(
    () => (look ? { look, dndUntil } : null),
    [look, dndUntil]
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
      // `PetMount` opens it, the same way the ⌘K command does.
      onOpenConversation: () => void requestPetConversation(),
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
  return isTauri() ? <PetCardHost /> : null
}

export default PetMainRuntime
