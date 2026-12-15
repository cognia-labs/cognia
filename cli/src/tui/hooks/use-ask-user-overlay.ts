/**
 * Bridge the `ask_user` elicitation store into the reducer-driven overlay
 * system. The agent's `ask_user` tool call round-trips through the plugin-tool
 * wire into `useAskUserStore` (the same store the desktop dialog uses); this
 * hook mirrors the store's active prompt into a `kind: "askUser"` overlay so the
 * CLI renders the AskUserDialog, and returns a `resolve` callback that settles
 * the blocked tool call and closes the overlay. Without this bridge the tool
 * call never resolves and the turn hangs.
 *
 * It opens the overlay only when nothing else is on screen (`overlayKind ===
 * "none"`); if a permission prompt is up it waits until that closes, then the
 * effect re-fires (overlayKind is a dependency) and opens the question. It
 * closes the overlay defensively if the active prompt disappears for any other
 * reason (e.g. the session resets).
 */
import { useCallback, useEffect, useMemo } from "react"

import { useAskUserStore } from "@/stores/agent/ask-user-store"
import type { AskUserAnswer } from "@/lib/ai/agent/execution/ask-user-tool"
import type { Overlay, TuiAction } from "../state/types"

export interface AskUserOverlayApi {
  /** Settle the active prompt with the user's answer and close the overlay. */
  resolve: (answer: AskUserAnswer, requestId?: string) => void
}

export function useAskUserOverlay(
  overlayKind: Overlay["kind"],
  dispatch: (action: TuiAction) => void,
  sessionId?: string,
  foreground = true,
  sessions?: ReadonlyMap<string, unknown>
): AskUserOverlayApi {
  // Direct questions belong to their session; unscoped and child prompts go
  // to the foreground pane. Each pane shows the first pending question it
  // owns, so a question waiting in a background session never holds back the
  // one asked here.
  const head = useAskUserStore((s) => s.active)
  const queue = useAskUserStore((s) => s.queue)
  const active = useMemo(() => {
    const owns = (prompt: NonNullable<typeof head>) =>
      prompt.sessionId && sessions?.has(prompt.sessionId)
        ? prompt.sessionId === sessionId
        : foreground
    return [head, ...queue].find((prompt) => prompt !== null && owns(prompt)) ?? null
  }, [head, queue, sessions, sessionId, foreground])
  const resolveRequest = useAskUserStore((s) => s.resolveRequest)

  useEffect(() => {
    if (active && (overlayKind === "none" || overlayKind === "askUser")) {
      dispatch({
        type: "OVERLAY_OPEN",
        overlay: { kind: "askUser", request: active.request, requestId: active.id },
      })
    } else if (!active && overlayKind === "askUser") {
      dispatch({ type: "OVERLAY_CLOSE" })
    }
  }, [active, overlayKind, dispatch])

  const resolve = useCallback(
    (answer: AskUserAnswer, requestId?: string) => {
      if (!active || (requestId ?? active.id) !== active.id) return
      resolveRequest(active.id, answer)
      dispatch({ type: "OVERLAY_CLOSE", ifKind: "askUser" })
    },
    [active, resolveRequest, dispatch]
  )

  return useMemo(() => ({ resolve }), [resolve])
}
