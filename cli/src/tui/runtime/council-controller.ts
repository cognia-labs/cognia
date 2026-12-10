/**
 * `/council <question>` controller — ask a Panel from the TUI (ADR-0268 R5).
 *
 * Two models answer independently, a judge compares them and one answer is
 * written; the report opens in the scrollable document pager. It is the same
 * Router + Fusion Panel the desktop `/council` asks (`askPanel`), routed
 * against the TUI's resolved settings and ledgered in the CLI-local database
 * (`ensureCliDb()` installs the `window` + IndexedDB shims and restores the
 * `~/.cognia/db.json` snapshot), the conversation being its scope.
 *
 * CLI is English-only; system messages are plain strings by repo convention.
 */
import { askPanel, PANEL_SETUP_HINT, panelReportMarkdown } from "@/lib/router-fusion/gate/panel-run"
import type { AppSettings } from "@cognia/agent-config-types"

import { ensureCliDb } from "../../db/bootstrap"
import type { ResolvedConfig } from "../../config/schema"
import { resolveAppSettings } from "./goal-controller"
import { errorMessage, truncate } from "./shared"
import type { TuiAction } from "../state/types"

export interface CouncilDeps {
  dispatch: (action: TuiAction) => void
  config: ResolvedConfig
  sessionId: string
  signal?: AbortSignal
  /** Open the CLI-local db first. Defaults to {@link ensureCliDb}; a no-op in tests. */
  ensureDb?: () => Promise<unknown>
  resolveSettings?: (sessionId: string, config: ResolvedConfig) => AppSettings | null
  /** The Panel runner; injected in tests. */
  ask?: typeof askPanel
}

const USAGE = [
  "Usage: /council <question> — two models answer independently, a judge compares them and writes one answer (a Panel).",
  "",
  PANEL_SETUP_HINT,
].join("\n")

export async function councilRun(rawArgs: string, deps: CouncilDeps): Promise<void> {
  const question = (rawArgs ?? "").trim()
  if (!question) {
    deps.dispatch({ type: "NOTICE", message: USAGE })
    return
  }

  await (deps.ensureDb ?? (() => ensureCliDb()))()
  const settings = (deps.resolveSettings ?? resolveAppSettings)(deps.sessionId, deps.config)
  deps.dispatch({ type: "ACTIVITY_START", kind: "council", label: truncate(question) })
  try {
    const outcome = await (deps.ask ?? askPanel)({
      question,
      origin: "agent",
      featureId: "cli-council",
      settings,
      // The TUI has no workspace to attribute the run to.
      workspaceId: null,
      scopeId: deps.sessionId,
      ...(deps.signal ? { signal: deps.signal } : {}),
    })
    deps.dispatch({
      type: "OVERLAY_OPEN",
      overlay: {
        kind: "document",
        title: "Panel",
        body: panelReportMarkdown(outcome),
        format: "markdown",
      },
    })
    deps.dispatch({ type: "ACTIVITY_END", status: outcome.kind === "answered" ? "done" : "error" })
  } catch (err) {
    deps.dispatch({ type: "NOTICE", message: `Panel failed: ${errorMessage(err)}` })
    deps.dispatch({ type: "ACTIVITY_END", status: "error" })
  }
}
