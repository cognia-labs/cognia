/** The query key of the Needs me page naming the briefing a notice was about. */
export const BRIEFING_REPORT_PARAM = "report"

/** Where a briefing's suggestions are decided. */
export function briefingHref(reportId: string): string {
  return `/inbox/needs-me?${new URLSearchParams({ [BRIEFING_REPORT_PARAM]: reportId })}`
}
