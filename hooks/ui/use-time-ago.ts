import { useFormatter, useNow } from "next-intl"

/**
 * "3 minutes ago" for a past instant, kept current while it is on screen.
 *
 * The instant often comes from another machine, whose clock may be a little
 * ahead, or is newer than the last tick. Both read as now, never as "in 4
 * seconds".
 */
export function useTimeAgo(): (at: Date | number) => string {
  const format = useFormatter()
  const now = useNow({ updateInterval: 60_000 })
  return (at) => format.relativeTime(Math.min(new Date(at).getTime(), now.getTime()), now)
}
