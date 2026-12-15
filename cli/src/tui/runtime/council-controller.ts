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
import { buildCliModelMappings } from "../../config/to-build-context"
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

const CLI_COUNCIL_CONFIG_HINT =
  'Configure Router + Fusion in ~/.cognia/config.json under "routerFusion": { "enabled": true, "models": { "fast": "...", "balanced": "...", "powerful": "..." } }.'

const USAGE = [
  "Usage: /council <question> — two models answer independently, a judge compares them and writes one answer (a Panel).",
  "       /council config     — show current Router + Fusion settings for /council.",
  "",
  PANEL_SETUP_HINT,
  CLI_COUNCIL_CONFIG_HINT,
].join("\n")

function formatCouncilConfigSummary(config: ResolvedConfig): string {
  const rf = config.routerFusion
  const enabled = rf?.enabled ?? true
  const models = rf?.models
  return [
    `Router + Fusion (/council): ${enabled ? "enabled" : "disabled"}`,
    `Budget mode: ${rf?.budgetMode ?? "tracked"}`,
    `Role overrides: fast=${models?.fast ?? "(catalog default)"}, balanced=${models?.balanced ?? "(catalog default)"}, powerful=${models?.powerful ?? "(catalog default)"}`,
    "",
    CLI_COUNCIL_CONFIG_HINT,
  ].join("\n")
}

export async function councilRun(rawArgs: string, deps: CouncilDeps): Promise<void> {
  const question = (rawArgs ?? "").trim()
  if (!question) {
    deps.dispatch({ type: "NOTICE", message: USAGE })
    return
  }
  if (question.toLowerCase() === "config") {
    deps.dispatch({ type: "NOTICE", message: formatCouncilConfigSummary(deps.config) })
    return
  }
  if (deps.signal?.aborted) return

  await (deps.ensureDb ?? (() => ensureCliDb()))()
  if (deps.signal?.aborted) return

  const rawSettings = (deps.resolveSettings ?? resolveAppSettings)(deps.sessionId, deps.config)
  // Seed default tier mappings on the Panel snapshot when the user didn't turn
  // on `autoRoute` or specify `routerFusion`, so `/council` works out of the box
  // on configured CLI providers without altering ordinary chat turns.
  const settings: AppSettings | null =
    rawSettings &&
    deps.config.routerFusion?.enabled !== false &&
    (!rawSettings.modelMappings || rawSettings.modelMappings.length === 0) &&
    (deps.config.provider || Object.keys(deps.config.providers ?? {}).length > 0)
      ? ({
          ...rawSettings,
          modelMappings: buildCliModelMappings(deps.config),
        } as AppSettings)
      : rawSettings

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
    if (deps.signal?.aborted) {
      deps.dispatch({ type: "ACTIVITY_END", status: "error", summary: "Panel cancelled." })
      return
    }
    const body =
      outcome.kind === "off"
        ? `${panelReportMarkdown(outcome)}\n\n${CLI_COUNCIL_CONFIG_HINT}`
        : panelReportMarkdown(outcome)
    deps.dispatch({
      type: "OVERLAY_OPEN",
      overlay: {
        kind: "document",
        title: "Panel",
        body,
        format: "markdown",
        ...(outcome.kind === "answered" ? { insertText: outcome.text } : {}),
      },
    })
    deps.dispatch({ type: "ACTIVITY_END", status: outcome.kind === "answered" ? "done" : "error" })
  } catch (err) {
    if (deps.signal?.aborted) {
      deps.dispatch({ type: "ACTIVITY_END", status: "error", summary: "Panel cancelled." })
      return
    }
    deps.dispatch({ type: "NOTICE", message: `Panel failed: ${errorMessage(err)}` })
    deps.dispatch({ type: "ACTIVITY_END", status: "error" })
  }
}
