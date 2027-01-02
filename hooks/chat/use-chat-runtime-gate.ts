"use client"

/**
 * Whether the chat composer can send right now, and what to tell the user when
 * it cannot.
 *
 * The desktop workspace (`components/desktop/desktop-chat-workspace.tsx`)
 * resolved this inline and gated its composer on it; the phone shell never
 * resolved it at all, so a paired phone whose host was offline, unpaired, or
 * missing the chat grant still showed a live composer whose sends went nowhere.
 * Both shells resolve the command the conversation uses. Only a direct chat
 * can run without a host (ADR-0177).
 */

import { useMemo } from "react"

import { usePlatform } from "@/hooks/use-platform"
import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import { detectPlatform, type Platform } from "@/lib/platform/detect"
import { getRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import {
  resolveOperationAvailability,
  type OperationAvailability,
  type RuntimeSnapshot,
} from "@/lib/runtime/operation-availability"
import {
  resolveRuntimeRecovery,
  type RuntimeRecoveryDestination,
} from "@/lib/runtime/recovery-resolver"

export interface ChatRuntimeGate {
  availability: OperationAvailability
  roomMessageKey?: "roomRequiresHost" | "roomUnavailable"
  /** Anything but `available` — the composer must not accept a send. */
  composerDisabled: boolean
  /** Where the notice's action button takes the user, if anywhere. */
  recovery: RuntimeRecoveryDestination
  /** The host link is (re)connecting rather than down. */
  connecting: boolean
}

type ChatCommand = "agent_send" | "room_send"

function chatAvailability(
  snapshot: RuntimeSnapshot,
  command: ChatCommand,
  platform: Platform
): OperationAvailability {
  const availability = resolveOperationAvailability({
    snapshot,
    command,
    localExecutorAvailable: command === "agent_send" && snapshot.target?.kind === "standalone",
    readOnlyFallback: true,
  })
  if (
    command === "room_send" &&
    (availability.reason === "requires-companion" ||
      (!snapshot.target && (platform === "web" || platform === "mobile")))
  ) {
    return { state: "requires-pairing", reason: "requires-companion" }
  }
  return availability
}

export function canSendRoomTurn(): boolean {
  return chatAvailability(getRuntimeSnapshot(), "room_send", detectPlatform()).state === "available"
}

export function useChatRuntimeGate(command: ChatCommand = "agent_send"): ChatRuntimeGate {
  const platform = usePlatform()
  const snapshot = useRuntimeSnapshot()
  return useMemo<ChatRuntimeGate>(() => {
    const availability = chatAvailability(snapshot, command, platform)
    const missingRoom = command === "room_send" && availability.reason === "operation-unavailable"
    const roomMessageKey = missingRoom
      ? "roomUnavailable"
      : command === "room_send" && availability.state === "requires-pairing"
        ? "roomRequiresHost"
        : undefined
    return {
      availability,
      roomMessageKey,
      composerDisabled: availability.state !== "available",
      recovery: resolveRuntimeRecovery(
        missingRoom ? { ...availability, state: "incompatible" } : availability,
        platform
      ),
      connecting: snapshot.connectionState === "connecting",
    }
  }, [snapshot, platform, command])
}

export { runtimeAvailabilityMessageKey } from "@/lib/runtime/operation-availability"
