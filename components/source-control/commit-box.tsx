"use client"

/**
 * Commit message box + split commit button. The dropdown offers amend, commit
 * & push, commit & sync, and a sign-off toggle (VSCode parity). Where the box
 * is offered `openPullRequest` (the desktop review surfaces, not the phone),
 * it also commits, pushes and opens the branch's pull request into the trunk,
 * titled by the commit message (ADR-0268); a conversation's review records
 * the pull request on the conversation, so CI and review feedback comes back
 * there.
 *
 * The message box carries its own footer: the AI "Generate" action, which runs
 * the agent the composer has selected (`useAiCommitMessage`) and names it, and
 * the commit button, labelled with what it takes and the platform's chord. While a message streams in it is shown in the
 * box, read-only, with a Stop control in place of Generate.
 *
 * A commit is one flow bound to what was on screen when it was started: the
 * repository, the branch and commit it goes on top of, the files it stages and,
 * for an amend, the commit it replaces. The flow marks the repository as
 * committing from the first step to the last, so a second commit cannot start
 * in between, and only what it committed itself is pushed afterwards.
 *
 * With named change lists the box also says what it commits: what is staged, or
 * one list, whose files are taken as they are on disk while everything staged
 * for the others stays staged. Each list keeps its own message.
 *
 * `compact` is the dock review's footer: the message box is one line until
 * it is focused or holds a message, so the list above keeps its height, and
 * `density="touch"` sizes every control for a finger (and the text at 16px,
 * which keeps iOS from zooming into the field).
 */

import { useCallback, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  ArrowUpFromLineIcon,
  CheckIcon,
  ChevronDownIcon,
  GitPullRequestIcon,
  ListIcon,
  RefreshCwIcon,
  SparklesIcon,
  SquareIcon,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { ButtonGroup } from "@/components/ui/button-group"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Spinner } from "@/components/ui/spinner"
import type { UseGitActionsResult } from "@/hooks/git/use-git-actions"
import { useAiCommitMessage } from "@/hooks/git/use-ai-commit-message"
import { useChangeLists } from "@/hooks/git/use-change-lists"
import { useGitRead } from "@/hooks/git/use-git-read"
import { useSourceControlPrefs } from "@/hooks/git/use-source-control-prefs"
import { useCommandHistory, handleHistoryArrowKey } from "@/hooks/use-command-history"
import { GIT_DEFAULTS, useGitStore } from "@/stores/git/git-store"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { commitDraftKey, groupChangesByList } from "@/lib/git/change-lists"
import { collectPaths } from "@/lib/git/change-paths"
import { gitLog } from "@/lib/git/commands"
import { expectedHead } from "@/lib/git/expectation"
import type { PostCommitAction } from "@/lib/git/panel-prefs"
import { openBranchPullRequest, pullRequestTextOf } from "@/lib/scm/pull-request"
import { openExternal } from "@/lib/tauri/opener"
import { formatKeybinding, toAriaKeyShortcuts } from "@/lib/shortcuts/utils"
import { cn } from "@/lib/utils"
import {
  DEFAULT_GIT_SETTINGS,
  type GitFileChange,
  type GitHeadExpectation,
  type GitErrorPayload,
  type GitPushTarget,
  type GitStatus,
} from "@cognia/plugin-contract/types/git/index"
import { GitIdentityDialog } from "./git-identity-dialog"
import { IdentityPanel } from "./identity-panel"

/** The chord that commits from the message box, in the stored-chord form. */
const COMMIT_SHORTCUT = "Ctrl+Enter"

/** The choice that is no list: what is staged. A list's id is never empty. */
const INDEX_TARGET = ""

/** What follows a commit: the configured post-commit action, or a pull request. */
type CommitFollowUp = PostCommitAction | "pull-request"

/** One press of Commit: everything it goes by, fixed when it was pressed. */
interface CommitAttempt {
  message: string
  amend: boolean
  signoff: boolean
  expected: GitHeadExpectation | undefined
  branch: string | null
  hasUpstream: boolean
  /** Staged first; empty when the index is committed as it is. */
  stagePaths: string[]
  /** Committed on their own, whatever is staged; `null` commits the index. */
  onlyPaths: string[] | null
  /** Where the message is kept until it is committed. */
  draftKey: string
  followUp: CommitFollowUp
}

interface CommitBoxProps {
  rootDir: string
  /** The whole repository's status: a commit takes the whole index. */
  status: GitStatus
  /**
   * The unstaged changes the surface lists, when it lists only some of them.
   * Smart commit stages these, except the ones in a named list, and leaves the
   * rest alone.
   */
  listedChanges?: readonly GitFileChange[]
  committing: boolean
  /** One line until focused or filled (the dock review's footer). */
  compact?: boolean
  density?: "compact" | "touch"
  actions: Pick<UseGitActionsResult, "commit" | "push" | "sync" | "stage"> &
    Partial<Pick<UseGitActionsResult, "can">>
  /** Offer "commit, push and open pull request"; `sessionId` is the conversation it belongs to. */
  openPullRequest?: { sessionId?: string }
}

export function CommitBox({
  rootDir,
  status,
  listedChanges = status.changes,
  committing,
  actions,
  compact = false,
  density = "compact",
  openPullRequest,
}: CommitBoxProps) {
  const t = useTranslations("sourceControl")
  const [focused, setFocused] = useState(false)
  const touch = density === "touch"
  const changeLists = useChangeLists(rootDir)
  const { listed, rest } = useMemo(
    () => groupChangesByList(listedChanges, changeLists.lists),
    [changeLists.lists, listedChanges]
  )
  // Git takes no part of a merge: that commit is the whole index.
  const picked = status.isMerging
    ? null
    : (listed.find(({ list }) => list.id === changeLists.target) ?? null)
  const draftKey = commitDraftKey(rootDir, picked?.list.id ?? null)
  const draft = useGitStore((s) => s.commitDraft[draftKey] ?? "")
  const collapsed = compact && !focused && draft === ""
  const setCommitDraft = useGitStore((s) => s.setCommitDraft)
  const amendTarget = useGitStore((s) =>
    s.amendTarget?.rootDir === rootDir && !picked ? s.amendTarget : null
  )
  const amend = amendTarget !== null
  const setAmend = useGitStore((s) => s.setAmend)
  const amendOid = amendTarget?.head ?? null
  const amended = useGitRead(
    `${rootDir}\u0000${amendOid ?? ""}`,
    () => gitLog(rootDir, 1, 0, amendOid ?? undefined),
    { enabled: amendOid !== null }
  )
  const [signoff, setSignoff] = useState(false)
  /** A commit waiting for a name and email, in the repository it was made in. */
  const [identityRetry, setIdentityRetry] = useState<{
    rootDir: string
    run: () => void
  } | null>(null)
  /** One that could not be signed, and what Git said about it. */
  const [signingRetry, setSigningRetry] = useState<{
    rootDir: string
    run: () => void
    detail: string
  } | null>(null)
  const aiEnabled = useSettingsStore(
    (s) =>
      s.settings?.gitSettings?.commitMessageAI?.enabled ??
      DEFAULT_GIT_SETTINGS.commitMessageAI.enabled
  )
  const ai = useAiCommitMessage(rootDir, picked ? { draftKey, changes: picked.changes } : undefined)
  const { prefs } = useSourceControlPrefs()
  const stagedCount = status.staged.length
  const unstagedCount = rest.length
  const listsPart = listedChanges.length < status.changes.length
  // A list takes whole files, so what was staged of one of them goes along.
  const partlyStaged = picked
    ? picked.changes.filter((change) => status.staged.some((other) => other.path === change.path))
        .length
    : 0
  // Smart commit (VSCode parity): when nothing is staged but there are
  // working-tree changes, the primary Commit stages them all first. An amend
  // never does: "nothing staged" there means rewording the commit.
  const smartWillStage =
    prefs.smartCommit && !picked && !amend && stagedCount === 0 && unstagedCount > 0
  // ↑/↓ recall of prior commit messages for THIS repo (multi-line aware: the
  // arrows only step history on the first/last line, leaving normal caret
  // movement inside a multi-line message intact). Persisted per repo root.
  const history = useCommandHistory({ persistKey: `cmdhist:commit:${rootDir}` })
  const can = actions.can ?? (() => true)

  const canCommit =
    (draft.trim().length > 0 || amend) &&
    (picked ? picked.changes.length > 0 : stagedCount > 0 || amend || smartWillStage) &&
    !committing &&
    !ai.generating &&
    can("git_commit") &&
    (!smartWillStage || can("git_stage"))

  // Open (or find) the pull request for what was just pushed. Its failures are
  // the person's to read: the commit and the push already happened.
  const pullRequestSessionId = openPullRequest?.sessionId
  const proposeBranch = useCallback(
    async (message: string, branch: string, pushed: GitPushTarget) => {
      try {
        const result = await openBranchPullRequest({
          repoPath: rootDir,
          pushed,
          ...pullRequestTextOf(message),
          surface: "commit-box",
          ...(pullRequestSessionId ? { sessionId: pullRequestSessionId } : {}),
        })
        if (result.outcome === "refused") {
          toast.error(
            t(`commit.pullRequest.refused.${result.reason}`, {
              branch,
              number: result.opened?.number ?? 0,
            })
          )
          return
        }
        const { url, number } = result.pullRequest
        toast.success(t("commit.pullRequest.opened", { number }), {
          action: { label: t("commit.pullRequest.open"), onClick: () => void openExternal(url) },
        })
      } catch (error) {
        toast.error(
          t("commit.pullRequest.failed", {
            error: error instanceof Error ? error.message : String(error),
          })
        )
      }
    },
    [pullRequestSessionId, rootDir, t]
  )

  const runCommit = useCallback(
    async (attempt: CommitAttempt): Promise<GitErrorPayload | undefined> => {
      const store = useGitStore.getState()
      if (store.running.some((entry) => entry.op === "commit" && entry.rootDir === rootDir)) return
      const finish = store.beginOp("commit", rootDir)
      try {
        if (attempt.stagePaths.length > 0 && (await actions.stage(attempt.stagePaths))) return
        const { message, amend, signoff, expected, branch, draftKey } = attempt
        const { value: sha, error } = await actions.commit(message, {
          amend,
          signoff,
          expected,
          ...(attempt.onlyPaths ? { paths: attempt.onlyPaths } : {}),
        })
        if (error) return error
        // Whatever was typed while this one was under way is the next message.
        const { commitDraft, amendTarget } = useGitStore.getState()
        if (commitDraft[draftKey] === message) setCommitDraft(draftKey, "")
        if (amendTarget?.rootDir === rootDir) setAmend(false)

        if (attempt.followUp === "none") return
        if (attempt.followUp === "sync" && attempt.hasUpstream) {
          await actions.sync()
          return
        }
        if (branch === null) {
          toast.error(t("commit.detachedPush"))
          return
        }
        // An existing tracking target may not be `origin`, so only a branch
        // that has none is published; that also leaves it synchronized.
        const pushed = await actions.push({
          branch,
          source: sha,
          ...(attempt.hasUpstream ? {} : { setUpstream: true }),
        })
        if (attempt.followUp === "pull-request" && pushed.value) {
          await proposeBranch(message, branch, pushed.value.target)
        }
      } finally {
        finish()
      }
    },
    [actions, proposeBranch, rootDir, setAmend, setCommitDraft, t]
  )

  function submit(attempt: CommitAttempt) {
    void runCommit(attempt).then((stopped) => {
      // What was to be staged already is.
      const again = { rootDir, run: () => submit({ ...attempt, stagePaths: [] }) }
      if (stopped?.kind === "identityRequired") setIdentityRetry(again)
      if (stopped?.kind === "signingFailed") {
        setSigningRetry({ ...again, detail: stopped.detail ?? "" })
      }
    })
  }

  const doCommit = (followUp: CommitFollowUp = prefs.postCommit) => {
    if (!canCommit) return
    history.record(draft)
    submit({
      message: draft,
      amend,
      signoff,
      expected: amendTarget
        ? { branch: amendTarget.branch, head: amendTarget.head }
        : expectedHead(status),
      branch: status.branch,
      hasUpstream: status.upstream !== null,
      stagePaths: smartWillStage ? collectPaths(rest) : [],
      onlyPaths: picked ? collectPaths(picked.changes) : null,
      draftKey,
      followUp,
    })
  }

  // The label says what a click will commit: a count, "all" when smart commit
  // is about to stage the working tree, or an amend.
  const commitLabel = amend
    ? t("commit.amend")
    : picked || smartWillStage
      ? picked || changeLists.lists.length > 0
        ? t("commit.commitCount", { count: picked ? picked.changes.length : unstagedCount })
        : t(listsPart ? "commit.commitListed" : "commit.commitAll", { count: unstagedCount })
      : stagedCount > 0
        ? t("commit.commitCount", { count: stagedCount })
        : t("commit.commit")
  const aiLabel = ai.agentName
    ? t("commit.ai.generateWith", { agent: ai.agentName })
    : t("commit.autoGenerateAI")
  const aiBlocked = picked ? picked.changes.length === 0 : stagedCount === 0
  // While a message streams in, the box shows it and cannot be edited: two
  // writers into one draft is how a half-typed sentence gets overwritten.
  const shownMessage = ai.generating ? ai.preview : draft

  const aiControl = aiEnabled ? (
    ai.generating ? (
      <InputGroupButton
        size="xs"
        className={cn("h-7 min-w-0 text-xs text-muted-foreground", touch && "h-11 px-3")}
        aria-label={t("commit.ai.stop")}
        onClick={ai.cancel}
        data-testid="commit-ai-stop"
      >
        <Spinner className="size-3.5" />
        <span className="truncate">
          {ai.agentName
            ? t("commit.ai.writingWith", { agent: ai.agentName })
            : t("commit.ai.generating")}
        </span>
        <SquareIcon aria-hidden className="size-3 fill-current" />
      </InputGroupButton>
    ) : (
      <Tooltip>
        <TooltipTrigger asChild>
          {/* A disabled button fires no pointer events, so the tooltip that
              says WHY it is disabled hangs off this wrapper instead. */}
          <span className="inline-flex min-w-0" tabIndex={aiBlocked ? 0 : undefined}>
            <InputGroupButton
              size="xs"
              className={cn(
                "h-7 min-w-0 text-xs text-muted-foreground hover:text-foreground",
                touch && "h-11 px-3"
              )}
              disabled={aiBlocked}
              aria-label={aiLabel}
              onClick={() => void ai.generate()}
              data-testid="commit-ai-generate"
            >
              <SparklesIcon className="size-3.5" />
              <span>{t("commit.ai.generate")}</span>
              {ai.agentName && (
                <span
                  className="max-w-28 truncate text-muted-foreground/80"
                  data-testid="commit-ai-agent"
                >
                  · {ai.agentName}
                </span>
              )}
            </InputGroupButton>
          </span>
        </TooltipTrigger>
        <TooltipContent>
          {aiBlocked ? t(picked ? "lists.empty" : "commit.ai.noStaged") : aiLabel}
        </TooltipContent>
      </Tooltip>
    )
  ) : null

  return (
    <div className="p-2" data-testid="commit-box">
      <InputGroup
        className={cn(
          "rounded-lg border-border bg-card shadow-(--card-shadow)",
          ai.generating && "border-primary/40 ring-[3px] ring-primary/10"
        )}
        data-generating={ai.generating ? "true" : undefined}
      >
        {changeLists.lists.length > 0 ? (
          <InputGroupAddon
            align="block-start"
            className="flex-col items-start gap-0.5 px-1.5 pt-1.5 pb-0 text-xs font-normal"
          >
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <InputGroupButton
                  size="xs"
                  className={cn("h-6 max-w-full min-w-0 text-xs", touch && "h-11 px-3")}
                  disabled={committing || ai.generating}
                  data-testid="commit-target"
                >
                  <ListIcon className="size-3.5 text-muted-foreground" />
                  <span className="truncate">
                    {picked
                      ? picked.list.name
                      : t(stagedCount > 0 || !smartWillStage ? "lists.staged" : "lists.unlisted")}
                  </span>
                  <ChevronDownIcon className="size-3 text-muted-foreground" />
                </InputGroupButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-60">
                <DropdownMenuRadioGroup
                  value={picked?.list.id ?? INDEX_TARGET}
                  onValueChange={(id) => changeLists.setTarget(id === INDEX_TARGET ? null : id)}
                >
                  <DropdownMenuRadioItem value={INDEX_TARGET} data-testid="commit-target-staged">
                    <span className="min-w-0 flex-1 truncate">{t("lists.staged")}</span>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {stagedCount}
                    </span>
                  </DropdownMenuRadioItem>
                  {listed.map(({ list, changes }) => (
                    <DropdownMenuRadioItem
                      key={list.id}
                      value={list.id}
                      disabled={status.isMerging}
                      data-testid={`commit-target-${list.id}`}
                    >
                      <span className="min-w-0 flex-1 truncate">{list.name}</span>
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {changes.length}
                      </span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
                {status.isMerging ? (
                  <p className="px-2 py-1.5 text-xs text-muted-foreground">{t("lists.merging")}</p>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
            {partlyStaged > 0 ? (
              <span className="px-1.5" data-testid="commit-partly-staged">
                {t("lists.partlyStaged", { count: partlyStaged })}
              </span>
            ) : null}
          </InputGroupAddon>
        ) : null}
        {amendOid ? (
          <InputGroupAddon align="block-start" className="px-3 pt-2 pb-0 text-xs font-normal">
            <span
              className="truncate"
              title={amended.data?.[0]?.summary}
              data-testid="commit-amend-target"
            >
              {t("commit.amending", {
                sha: amendOid.slice(0, 7),
                subject: amended.data?.[0]?.summary ?? "",
              })}
            </span>
          </InputGroupAddon>
        ) : null}
        <InputGroupTextarea
          value={shownMessage}
          readOnly={ai.generating}
          onChange={(e) => {
            setCommitDraft(draftKey, e.target.value)
            history.noteEdit()
          }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault()
              doCommit()
              return
            }
            if (ai.generating) return
            handleHistoryArrowKey(e, history, (v) => setCommitDraft(draftKey, v))
          }}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          rows={collapsed ? 1 : GIT_DEFAULTS.commitBoxRows}
          placeholder={t(amend ? "commit.amendPlaceholder" : "commit.placeholder")}
          aria-label={t("commit.messageLabel")}
          aria-keyshortcuts={toAriaKeyShortcuts(COMMIT_SHORTCUT)}
          aria-busy={ai.generating || undefined}
          className={cn(
            "max-h-60 min-h-12 px-3 pt-2.5 pb-1",
            touch ? "text-base" : "text-[13px] md:text-[13px]",
            // One fixed line while collapsed; the base field grows with content.
            collapsed && "[field-sizing:fixed] min-h-0 pt-2",
            collapsed && (touch ? "h-11" : "h-8")
          )}
          data-testid="commit-message"
          data-expanded={collapsed ? "false" : "true"}
        />
        {/* The message and what is done with it are one thing, so the buttons
            live in its card rather than as a bar underneath. */}
        <InputGroupAddon
          align="block-end"
          className={cn("cursor-default justify-between gap-2 p-1.5 pt-1", touch && "p-2")}
        >
          <div className="flex min-w-0 items-center">{aiControl}</div>
          {/* One control in two halves. Both share the primary look, and the
              chevron only dims (it stays usable: amend and sign-off live
              there) when the commit half is disabled, so the pair never reads
              as two unrelated buttons. */}
          <ButtonGroup className="ml-auto min-w-0">
            <Button
              className={cn("h-7 min-w-0 gap-1.5 px-2.5 text-xs", touch && "h-11 px-4 text-sm")}
              size="sm"
              disabled={!canCommit}
              onClick={() => doCommit()}
              data-testid="commit-button"
            >
              {committing ? <Spinner className="size-3.5" /> : <CheckIcon className="size-3.5" />}
              <span className="truncate">{commitLabel}</span>
              {!touch && (
                <span
                  aria-hidden
                  className="shrink-0 font-normal opacity-60"
                  data-testid="commit-shortcut-hint"
                >
                  {formatKeybinding(COMMIT_SHORTCUT)}
                </span>
              )}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size="sm"
                  className={cn(
                    "h-7 border-l border-primary-foreground/20 px-1.5 has-[>svg]:px-1.5",
                    !canCommit && "opacity-50 hover:opacity-100",
                    touch && "h-11 min-w-11"
                  )}
                  aria-label={t("commit.more")}
                  data-testid="commit-more"
                >
                  <ChevronDownIcon className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                <DropdownMenuItem
                  disabled={!canCommit || !can("git_push")}
                  onSelect={() => doCommit("push")}
                  data-testid="commit-and-push"
                >
                  <ArrowUpFromLineIcon className="size-3.5" />
                  {t("commit.commitAndPush")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!canCommit || !can("git_sync")}
                  onSelect={() => doCommit("sync")}
                  data-testid="commit-and-sync"
                >
                  <RefreshCwIcon className="size-3.5" />
                  {t("commit.commitAndSync")}
                </DropdownMenuItem>
                {openPullRequest ? (
                  <DropdownMenuItem
                    disabled={!canCommit || amend || !can("git_push")}
                    onSelect={() => doCommit("pull-request")}
                    data-testid="commit-and-pull-request"
                  >
                    <GitPullRequestIcon className="size-3.5" />
                    {t("commit.commitAndPullRequest")}
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuSeparator />
                <DropdownMenuCheckboxItem
                  checked={amend}
                  disabled={!status.headOid || picked !== null}
                  onCheckedChange={setAmend}
                  data-testid="commit-amend-toggle"
                >
                  {t("commit.amend")}
                </DropdownMenuCheckboxItem>
                <DropdownMenuCheckboxItem
                  checked={signoff}
                  onCheckedChange={(v) => setSignoff(Boolean(v))}
                  data-testid="commit-signoff-toggle"
                >
                  {t("commit.signoff")}
                </DropdownMenuCheckboxItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </ButtonGroup>
        </InputGroupAddon>
      </InputGroup>
      <GitIdentityDialog
        open={identityRetry !== null}
        repoPath={identityRetry?.rootDir ?? rootDir}
        onOpenChange={(open) => {
          if (!open) setIdentityRetry(null)
        }}
        onSaved={() => {
          // The dialog closes on the saved identity; the commit reports itself.
          identityRetry?.run()
        }}
      />
      <IdentityPanel
        open={signingRetry !== null}
        rootDir={signingRetry?.rootDir ?? rootDir}
        onOpenChange={(open) => {
          if (!open) setSigningRetry(null)
        }}
        signingFailure={signingRetry?.detail ?? null}
        onRetry={() => {
          setSigningRetry(null)
          signingRetry?.run()
        }}
      />
    </div>
  )
}
