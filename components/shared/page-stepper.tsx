import { Button } from "@/components/ui/button"

/** Previous / next over a client-side list, with where the reader is in between. */
export function PageStepper({
  page,
  pageCount,
  onPage,
  previous,
  next,
  summary,
}: {
  /** Zero-based. */
  page: number
  pageCount: number
  onPage: (page: number) => void
  previous: string
  next: string
  summary: string
}) {
  return (
    <div className="flex items-center justify-between">
      <Button size="sm" variant="outline" disabled={page === 0} onClick={() => onPage(page - 1)}>
        {previous}
      </Button>
      <span className="text-xs text-muted-foreground">{summary}</span>
      <Button
        size="sm"
        variant="outline"
        disabled={page + 1 >= pageCount}
        onClick={() => onPage(page + 1)}
      >
        {next}
      </Button>
    </div>
  )
}
