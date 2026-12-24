import type { useTranslations } from "next-intl"

import { dockStatusLabel } from "./dock-status"

const t = ((key: string) => key) as unknown as ReturnType<typeof useTranslations<"runAtlas">>

it.each([
  ["stored", "delivered"],
  ["awaiting_approval", "approval"],
  ["starting", "waiting"],
  ["recovery_required", "attention"],
  ["declined", "declined"],
  ["something_new", "unknown"],
])("%s reads as %s", (status, word) => {
  expect(dockStatusLabel(t, { status })).toBe(`dockStatus.${word}`)
})
