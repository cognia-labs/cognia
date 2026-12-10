/**
 * `/council <question>` — ask a Panel from the chat (ADR-0268 R5).
 *
 * Two models answer the question independently, a judge compares them and one
 * answer is written from what survived; the report lands in the transcript.
 * It is Router + Fusion's Panel, the same run a workflow node or a Squad
 * member asks for by name: its members come from the fast and balanced model
 * aliases, its judge from powerful, and it is ledgered on the Agents surface
 * with origin `agent`. The conversation is the run's scope, so a Panel cannot
 * start inside a fusion turn of the same conversation (INV-09), and its
 * workspace decides the data class the members may see.
 *
 * Output strings are plain English by repo convention (slash-command system
 * messages aren't next-intl-localized — see `actions/run-saved-workflow.ts`).
 */

import type { SlashContext } from "../builtin"
import type { RouterFusionGateSettings } from "@/lib/router-fusion/gate/feature-gate"
import { askPanel, PANEL_SETUP_HINT, panelReportMarkdown } from "@/lib/router-fusion/gate/panel-run"
import { sessionWorkspaceId } from "@/lib/workspace/session-workspace"

export interface CouncilCommandDeps {
  /** The account settings the gate reads and the run is routed against. */
  loadSettings: () => Promise<RouterFusionGateSettings | null>
  /** The conversation's workspace, whose data class the members see. */
  workspaceIdOf: (sessionId: string | null) => Promise<string | null>
  /** The Panel runner (`askPanel`); injected in tests. */
  ask: typeof askPanel
}

const USAGE = [
  "Usage: `/council <question>` — two models answer independently, a judge compares them and writes one answer (a Panel).",
  "",
  PANEL_SETUP_HINT,
].join("\n")

/** Testable core. `handleCouncil` wraps this with production deps. */
export async function executeCouncilCommand(
  ctx: SlashContext,
  deps: CouncilCommandDeps
): Promise<void> {
  if (ctx.chatStatus === "streaming" || ctx.chatStatus === "awaiting_approval") {
    ctx.pushSystemMessage(
      "Can't ask a Panel while a turn is in progress. Try again once it settles."
    )
    return
  }
  const question = ctx.args.trim()
  if (!question) {
    ctx.pushSystemMessage(USAGE)
    return
  }

  ctx.pushSystemMessage("Asking a Panel: two models answer, a judge compares them…")
  try {
    const outcome = await deps.ask({
      question,
      origin: "agent",
      featureId: "slash-council",
      settings: await deps.loadSettings(),
      workspaceId: await deps.workspaceIdOf(ctx.activeSessionId),
      scopeId: ctx.activeSessionId,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    })
    ctx.pushSystemMessage(panelReportMarkdown(outcome))
  } catch (err) {
    ctx.pushSystemMessage(`Panel failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** The conversation's own workspace, or none when there is no conversation or it cannot be read. */
export async function councilWorkspaceIdOf(
  sessionId: string | null,
  loadSession: (id: string) => Promise<Parameters<typeof sessionWorkspaceId>[0]> = async (id) =>
    (await import("@/lib/db/sessions")).getSession(id)
): Promise<string | null> {
  const session = sessionId ? await loadSession(sessionId).catch(() => undefined) : undefined
  return sessionWorkspaceId(session)
}

/** Production handler registered as the `/council` action command. */
export async function handleCouncil(ctx: SlashContext): Promise<void> {
  await executeCouncilCommand(ctx, {
    loadSettings: async () =>
      (await import("@/lib/router-fusion/gate/current-settings")).currentRouterFusionGateSettings(),
    workspaceIdOf: (sessionId) => councilWorkspaceIdOf(sessionId),
    ask: askPanel,
  })
}
