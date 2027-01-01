"use client"

/**
 * The conversations this person joined that are not on this device yet, each
 * with the one step that is left. Shown where an invitation is accepted, so
 * somebody whose first load failed finds the way on in the same place.
 */

import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import {
  useJoinedSharedRooms,
  type LoadJoinedRoomResult,
} from "@/hooks/collab/use-joined-shared-rooms"

/** What to say when loading a joined room did not open it. */
export const JOINED_ROOM_NOT_OPENED_KEYS = {
  failed: "joinedNotLoaded",
  lost: "joinedLost",
  elsewhere: "targetedInvite.wrongOrg",
} as const satisfies Record<Exclude<LoadJoinedRoomResult, "opened">, string>

export function SharedJoinedRooms({
  switchToDm,
  onOpened,
}: {
  /** `useShellNav().switchToDm`, so an opened conversation is on screen. */
  switchToDm: () => void
  onOpened: () => void
}) {
  const t = useTranslations("chatCollaboration")
  const { rooms, loading, load } = useJoinedSharedRooms(switchToDm)
  return rooms.map((room) => (
    <Surface
      key={room.key}
      className="flex items-center gap-2 rounded-lg border border-transparent bg-muted/50 p-3 text-sm"
      data-testid="shared-joined-room"
    >
      <p className="min-w-0 flex-1">{t("joinedNotLoaded")}</p>
      <Button
        size="sm"
        variant="outline"
        disabled={loading !== null}
        onClick={async () => {
          const result = await load(room)
          if (result !== "opened") {
            toast.error(t(JOINED_ROOM_NOT_OPENED_KEYS[result]))
            return
          }
          toast.success(t("inviteAccepted"))
          onOpened()
        }}
      >
        {loading === room.key ? t("loading") : t("loadJoined")}
      </Button>
    </Surface>
  ))
}
