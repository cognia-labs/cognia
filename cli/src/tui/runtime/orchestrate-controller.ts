/**
 * `/orchestrate <objective> [--panel]` controller.
 *
 * Analyzes an objective (reusing `planAutoOrchestration` — PII gate → routing
 * assessment → roster → tasks), chooses a concrete executor via the dispatcher,
 * then either RUNS it (a Router + Fusion Panel or a single routed prompt, shown
 * in the scrollable document pager) or, for team-shaped executors, previews the
 * plan and defers execution to the desktop (the CLI has no renderer-side team
 * runtime — same boundary as `/team auto`).
 *
 * `--panel` asks for a Panel: two models answer, a judge writes one answer.
 * Reuses the same client/settings/alias seams as `/team auto` and `/council`.
 * CLI is English-only; system messages are plain strings by repo convention.
 */
import type { PanelSignal } from "@/lib/squads/auto/dispatch-executor"
import {
  routedAgentPrompt,
  runPanelFromProposal,
  runSingleSendFromProposal,
  type RoutedPromptRunner,
} from "@/lib/squads/auto/run-executor"
import { renderProposalDoc } from "@/lib/squads/auto/preview-doc"

import { runAutoOrchestrationPlan, type AutoOrchestrateBaseDeps } from "./auto-orchestrate-shared"
import { errorMessage, truncate } from "./shared"

export interface OrchestrateDeps extends AutoOrchestrateBaseDeps {
  /** Enabled routing aliases (defaults to the shared Dexie settings). */
  loadAliases?: () => Promise<string[]>
  /** Routed prompt runner for single-send (defaults to the ADR-0043 routing engine). */
  runPrompt?: RoutedPromptRunner
  /** The Panel executor; injected in tests. */
  runPanel?: typeof runPanelFromProposal
}

const USAGE = [
  "Usage: /orchestrate <objective> — analyze a task and run the best multi-model shape.",
  "",
  "Optional flags:",
  "- --panel — ask a Panel: two models answer independently, a judge writes one answer",
].join("\n")

export interface ParsedOrchestrateArgs {
  objective: string
  signal: PanelSignal
}

/** Extract the `--panel` flag; the remainder is the objective. */
export function parseOrchestrateArgs(raw: string): ParsedOrchestrateArgs {
  let rest = raw ?? ""
  const signal: PanelSignal = {}
  if (/(^|\s)--panel(\s|$)/.test(rest)) {
    signal.panelNeeded = true
    rest = rest.replace(/(^|\s)--panel(\s|$)/, " ")
  }
  return { objective: rest.replace(/\s+/g, " ").trim(), signal }
}

/** Default alias source: enabled model-mapping aliases from the shared settings. */
async function loadConfiguredAliases(): Promise<string[]> {
  const { getSettings } = await import("@/lib/db/settings")
  const settings = await getSettings()
  const mappings = Array.isArray(settings.modelMappings) ? settings.modelMappings : []
  return mappings.filter((m) => m && m.enabled !== false && m.alias).map((m) => m.alias)
}

export async function orchestrateRun(rawArgs: string, deps: OrchestrateDeps): Promise<void> {
  const parsed = parseOrchestrateArgs(rawArgs ?? "")
  if (!parsed.objective) {
    deps.dispatch({ type: "NOTICE", message: USAGE })
    return
  }

  const planned = await runAutoOrchestrationPlan(deps, {
    objective: parsed.objective,
    label: "Orchestrate",
    panelSignal: parsed.signal,
  })
  if (!planned) return
  const { proposal, client, appSettings } = planned

  const kind = proposal.executor?.kind ?? "team-flat"

  // Team-shaped / handoff executors need the renderer-only team runtime — the
  // CLI can't run them, so preview the plan and defer. The footer tells the
  // operator what approving on the desktop will actually do per kind.
  if (kind === "team-flat" || kind === "team-ultracode" || kind.endsWith("-handoff")) {
    const footer =
      kind === "background-handoff"
        ? "_Preview only — approve this plan on the desktop, where it will be queued as a one-shot scheduler task and run in the background (you'll get a completion notification)._"
        : kind === "external-handoff"
          ? "_Preview only — approve on the desktop to mark the team awaiting external pickup; an external CLI agent can then claim it via the Cognia bridge (team_list / team_run)._"
          : "_Preview only — materialize and run this team from the desktop app._"
    const body = `${renderProposalDoc(proposal)}\n\n---\n${footer}`
    deps.dispatch({
      type: "OVERLAY_OPEN",
      overlay: { kind: "document", title: "Orchestrate", body, format: "markdown" },
    })
    return
  }

  // Analysis executors run right here.
  deps.dispatch({ type: "ACTIVITY_START", kind: "council", label: truncate(parsed.objective) })
  try {
    let result: { markdown: string; ok: boolean }
    let title: string
    if (kind === "panel") {
      title = "Orchestrate · Panel"
      result = await (deps.runPanel ?? runPanelFromProposal)(proposal, {
        settings: appSettings,
        // The TUI has no workspace to attribute the run to.
        workspaceId: null,
        scopeId: deps.sessionId,
        featureId: "cli-orchestrate:panel",
        ...(deps.signal ? { signal: deps.signal } : {}),
      })
    } else {
      // single-send: run the objective once through the top routing alias,
      // booked like the desktop dialog's as Agent work (ADR-0188 D27).
      title = "Orchestrate · Single agent"
      const aliases = await (deps.loadAliases ?? loadConfiguredAliases)()
      const runPrompt =
        deps.runPrompt ??
        (aliases.length > 0
          ? await routedAgentPrompt({
              surface: "agentsWorkflows",
              origin: "agent",
              featureId: "cli-orchestrate:single-send",
              workspaceId: null,
            })
          : async () => ({ completion: "" }))
      // With no alias, the planning client answers it instead.
      result = await runSingleSendFromProposal(proposal, {
        loadAliases: async () => aliases,
        runPrompt,
        client,
      })
    }
    deps.dispatch({
      type: "OVERLAY_OPEN",
      overlay: { kind: "document", title, body: result.markdown, format: "markdown" },
    })
    deps.dispatch({ type: "ACTIVITY_END", status: result.ok ? "done" : "error" })
  } catch (err) {
    deps.dispatch({ type: "NOTICE", message: `Orchestrate failed: ${errorMessage(err)}` })
    deps.dispatch({ type: "ACTIVITY_END", status: "error" })
  }
}
