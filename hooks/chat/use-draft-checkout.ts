"use client"

/**
 * Applies the branch a new conversation's draft picked (ADR-0270 §7).
 *
 * The welcome composer's context bar never runs `git checkout` when a branch
 * is clicked: the pick is part of the new-conversation draft
 * (`NewChatExecutionSelection.checkoutBranch`) and takes effect only when the
 * first message is sent, so browsing the list moves nothing under a running
 * agent. At send time:
 *
 *   - nothing to do outside `local` mode, without a pick, or when the
 *     checkout is already on that branch;
 *   - when other conversations have a turn running directly in the checkout
 *     (`useLocalCheckoutPeers`), the caller is asked first: start in a new
 *     worktree off that branch instead, switch anyway, or cancel;
 *   - otherwise the checkout switches, and a failed switch refuses the send
 *     rather than starting the conversation on the wrong branch.
 *
 * The execution handed back never carries `checkoutBranch`: it is a draft
 * field, not a session `create()` argument.
 */

import { useCallback, useEffect, useRef } from "react"

import { useLocalCheckoutPeers } from "@/hooks/chat/use-local-checkout-peers"
import { gitBranches, gitCheckoutBranch } from "@/lib/git/commands"
import { primaryRootOf } from "@/lib/workspace/roots"
import { useProjectStore } from "@/stores/project/project-store"
import type { NewChatExecutionSelection } from "@/components/chat/new-chat-execution-picker"

/** What the person chose when the checkout is busy. */
export type DraftCheckoutChoice = "worktree" | "switch"

export interface DraftCheckoutQuestion {
  /** The branch the draft picked. */
  branch: string
  /** The branch the checkout is on now, when it is on one. */
  current: string | null
  /** Conversations with a turn running directly in the checkout. */
  peers: number
}

/** Asks what to do with a busy checkout; `null` cancels the send. */
export type DraftCheckoutAsk = (
  question: DraftCheckoutQuestion
) => Promise<DraftCheckoutChoice | null>

export type DraftCheckoutOutcome =
  | { ok: true; execution: Omit<NewChatExecutionSelection, "checkoutBranch"> }
  | { ok: false; reason: "cancelled" }
  | { ok: false; reason: "failed"; branch: string; message: string }

function withoutBranch(
  execution: NewChatExecutionSelection
): Omit<NewChatExecutionSelection, "checkoutBranch"> {
  const { checkoutBranch: _drop, ...rest } = execution
  return rest
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Returns `prepare(execution, ask)`, which the new-conversation paths await
 * before `create()`. The root the checkout lives in is the active
 * workspace's root the execution points at (its primary root by default).
 */
export function useDraftCheckout(
  execution: NewChatExecutionSelection
): (execution: NewChatExecutionSelection, ask: DraftCheckoutAsk) => Promise<DraftCheckoutOutcome> {
  const activeProject = useProjectStore((s) =>
    s.projects.find((project) => project.id === s.activeProjectId)
  )
  const root = activeProject
    ? (activeProject.roots.find((r) => r.id === execution.rootId) ?? primaryRootOf(activeProject))
    : undefined
  const rootPath = root?.path
  const peers = useLocalCheckoutPeers(rootPath)

  // `prepare` keeps one identity across peer-count and root changes; it reads
  // the latest values when it runs, which is when the person presses send.
  const live = useRef({ rootPath, peers })
  useEffect(() => {
    live.current = { rootPath, peers }
  }, [rootPath, peers])

  return useCallback(async (draft, ask) => {
    const branch = draft.checkoutBranch
    const rest = withoutBranch(draft)
    const { rootPath: path, peers: running } = live.current
    if (!branch || draft.location !== "local" || !path) return { ok: true, execution: rest }

    let current: string | null
    try {
      current = (await gitBranches(path)).find((b) => b.isCurrent)?.name ?? null
    } catch (error) {
      return { ok: false, reason: "failed", branch, message: messageOf(error) }
    }
    if (current === branch) return { ok: true, execution: rest }

    if (running > 0) {
      const choice = await ask({ branch, current, peers: running })
      if (choice === null) return { ok: false, reason: "cancelled" }
      if (choice === "worktree") {
        // A worktree cut from the picked branch leaves the busy checkout as
        // it is; the host names it unless the draft already did.
        return {
          ok: true,
          execution: {
            ...rest,
            location: "managedWorktree",
            base: { kind: "gitRef", gitRef: branch },
          },
        }
      }
    }

    try {
      await gitCheckoutBranch(path, branch)
    } catch (error) {
      return { ok: false, reason: "failed", branch, message: messageOf(error) }
    }
    return { ok: true, execution: rest }
  }, [])
}
