import type { ReactNode } from "react"

/** One part of the pull request: a quiet heading with its count, and a way to add to it. */
export function PullRequestSection({
  title,
  count,
  aside,
  children,
  testId,
}: {
  title: string
  count?: number
  aside?: ReactNode
  children: ReactNode
  testId: string
}) {
  return (
    <section data-testid={testId}>
      <div className="flex min-h-8 items-center gap-1.5 px-2">
        <h3 className="min-w-0 truncate text-xs text-muted-foreground">{title}</h3>
        {count ? (
          <span className="text-[11px] tabular-nums text-muted-foreground">{count}</span>
        ) : null}
        {aside ? <div className="ml-auto flex shrink-0 items-center gap-1">{aside}</div> : null}
      </div>
      {children}
    </section>
  )
}
