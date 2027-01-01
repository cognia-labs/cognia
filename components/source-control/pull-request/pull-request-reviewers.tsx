"use client"

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { PlusIcon, RotateCcwIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Spinner } from "@/components/ui/spinner"
import type {
  BranchPullRequest,
  PullRequestReviewer,
  PullRequestReviewState,
} from "@/lib/github/branch-pull-request"
import { gitErrorDetail } from "@/lib/git/load"
import { cn } from "@/lib/utils"
import { PullRequestSection } from "./section"

const TONE: Record<PullRequestReviewState, string> = {
  requested: "text-warning-ink",
  approved: "text-success-ink",
  changes_requested: "text-destructive",
  commented: "text-muted-foreground",
  dismissed: "text-muted-foreground",
}

/** How long typing has to pause before GitHub is asked for names. */
const SEARCH_DELAY_MS = 250

interface PullRequestReviewersProps {
  pullRequest: BranchPullRequest
  writing: string | null
  onRequest: (reviewer: Pick<PullRequestReviewer, "name" | "kind">) => void
  search: (query: string) => Promise<string[]>
}

export const reviewerKey = (name: string) => `reviewer:${name}`

/** Who was asked, what they said, and whether that was about the current commit. */
export function PullRequestReviewers({
  pullRequest,
  writing,
  onRequest,
  search,
}: PullRequestReviewersProps) {
  const t = useTranslations("sourceControl.pullRequest.reviewers")
  const { reviewers, viewerCanUpdate, state } = pullRequest
  const canAsk = viewerCanUpdate && state === "open"
  return (
    <PullRequestSection
      title={t("title")}
      count={reviewers.length}
      testId="pull-request-reviewers"
      aside={
        canAsk ? (
          <ReviewerPicker
            pullRequest={pullRequest}
            disabled={writing !== null}
            onPick={(name) => onRequest({ name, kind: "person" })}
            search={search}
          />
        ) : null
      }
    >
      {reviewers.length === 0 ? (
        <p className="px-2 text-xs text-muted-foreground">{t("none")}</p>
      ) : (
        <ul>
          {reviewers.map((reviewer) => (
            <li
              key={`${reviewer.kind}:${reviewer.name}`}
              className="flex min-h-7 items-center gap-2 rounded-md px-2 text-[13px] hover:bg-accent/50 pointer-coarse:min-h-11"
              data-testid={`pull-request-reviewer-${reviewer.name}`}
              data-state={reviewer.state}
            >
              <span className="min-w-0 truncate">{reviewer.name}</span>
              {reviewer.kind === "team" ? (
                <span className="text-[11px] text-muted-foreground">{t("team")}</span>
              ) : null}
              <span className="ml-auto flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
                {reviewer.outdated ? <span>{t("outdated")} ·</span> : null}
                <span className={TONE[reviewer.state]}>{t(`state.${reviewer.state}`)}</span>
                {canAsk && reviewer.state !== "requested" ? (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-6 text-muted-foreground hover:text-foreground pointer-coarse:size-11"
                    disabled={writing !== null}
                    onClick={() => onRequest(reviewer)}
                    aria-label={t("askAgain", { name: reviewer.name })}
                    title={t("askAgain", { name: reviewer.name })}
                  >
                    {writing === reviewerKey(reviewer.name) ? (
                      <Spinner className="size-3" />
                    ) : (
                      <RotateCcwIcon className="size-3" />
                    )}
                  </Button>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      )}
    </PullRequestSection>
  )
}

function ReviewerPicker({
  pullRequest,
  disabled,
  onPick,
  search,
}: {
  pullRequest: BranchPullRequest
  disabled: boolean
  onPick: (name: string) => void
  search: (query: string) => Promise<string[]>
}) {
  const t = useTranslations("sourceControl.pullRequest.reviewers")
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [found, setFound] = useState<{ query: string; names: string[]; error?: string } | null>(
    null
  )

  useEffect(() => {
    if (!open) return
    let stale = false
    const id = window.setTimeout(
      () => {
        search(query).then(
          (names) => !stale && setFound({ query, names }),
          (error) => !stale && setFound({ query, names: [], error: gitErrorDetail(error) })
        )
      },
      query ? SEARCH_DELAY_MS : 0
    )
    return () => {
      stale = true
      window.clearTimeout(id)
    }
  }, [open, query, search])

  const searching = found?.query !== query
  // Whoever is asked already, and the author, cannot be asked.
  const taken = new Set([
    pullRequest.author,
    ...pullRequest.reviewers.filter(({ state }) => state === "requested").map(({ name }) => name),
  ])
  const offered = (query ? [] : pullRequest.suggestedReviewers).concat(found?.names ?? [])
  const names = [...new Set(offered)].filter((name) => !taken.has(name))

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setQuery("")
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="size-7 text-muted-foreground hover:text-foreground pointer-coarse:size-11"
          disabled={disabled}
          aria-label={t("ask")}
          title={t("ask")}
          data-testid="pull-request-ask-reviewer"
        >
          <PlusIcon className="size-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-64 p-0">
        {/* GitHub does the matching: it also searches full names. */}
        <Command shouldFilter={false}>
          <CommandInput value={query} onValueChange={setQuery} placeholder={t("search")} />
          <CommandList className={cn(searching && found && "opacity-60")}>
            {names.length === 0 ? (
              <CommandEmpty>
                {searching ? t("searching") : (found?.error ?? t("noMatch"))}
              </CommandEmpty>
            ) : (
              <CommandGroup>
                {names.map((name) => (
                  <CommandItem
                    key={name}
                    value={name}
                    onSelect={() => {
                      setOpen(false)
                      setQuery("")
                      onPick(name)
                    }}
                  >
                    {name}
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
