// The squads module's implementation of the `squad-launch` port
// (`types/modules/ports/squad-launch.ts`, ADR-0252 §3): a Squad run started
// as the child of another run, through the one launch seam (`startSquadRun`).
//
// The Squad run writes its own `team` row, linked to the launching run as its
// parent (`launchedByRunId`). Its outcome is the row's terminal status, which
// the lifecycle settles; a stop is a run-control stop, so the run ends the way
// any stopped Squad run ends and the watcher sees it settle as `cancelled`.

import type { ChildRunOutcome } from "@/types/execution/child-run"
import type { SquadLaunchPort } from "@/types/modules/ports/squad-launch"
import type { SquadRunReport } from "../squad/squad-run-report"

export const port: SquadLaunchPort = {
  async start(input) {
    const [{ startSquadRun }, { buildSquadStartInput }, { squadStartRefusalDetail }] =
      await Promise.all([
        import("../squad/start-squad-run"),
        import("../squad/build-start-input"),
        import("../squad/run-squad-to-end"),
      ])
    // Another run asked for it. The acting identity is the parent's
    // (`launchedByRunId`), not the surface's.
    const result = await startSquadRun(
      buildSquadStartInput({
        squadId: input.squadId,
        ...(input.definition ? { definition: input.definition } : {}),
        goal: input.brief,
        ...(input.ultracode !== undefined ? { ultracode: input.ultracode } : {}),
        surface: {
          kind: "child",
          origin: input.origin,
          ...(input.launchedByRunId ? { launchedByRunId: input.launchedByRunId } : {}),
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          ...(input.authority ? { authority: input.authority } : {}),
          ...(input.grantInstructions?.length
            ? { grantInstructions: [...input.grantInstructions] }
            : {}),
          ...(input.grantEffort ? { grantEffort: input.grantEffort } : {}),
          ...(input.maxBudgetUsd !== undefined ? { maxBudgetUsd: input.maxBudgetUsd } : {}),
        },
      })
    )
    if (!result.started || !result.runId || !result.executionRunId) {
      return { started: false, reason: squadStartRefusalDetail(result) }
    }
    // A fresh launch mints its run id, so it is never a replay.
    if (result.duplicate) return { started: false, reason: "duplicate" }
    const { runId, executionRunId } = result

    const outcome = (async (): Promise<ChildRunOutcome> => {
      const [{ awaitSquadRunSettlement }, { readSquadRunReport }] = await Promise.all([
        import("../squad/watch-squad-run"),
        import("../squad/squad-run-report"),
      ])
      const status = await awaitSquadRunSettlement(executionRunId)
      // This run's own report, never the Squad's last one: the team record's
      // `finalResult` belongs to whichever Ultracode run wrote it last.
      let report: SquadRunReport = {}
      let reportUnavailable = false
      try {
        report = await readSquadRunReport(runId)
      } catch {
        // Mark transient storage failure so Room handoff outbox defers
        // reconciliation instead of permanently recording an empty report.
        reportUnavailable = true
      }
      if (status === "completed") {
        return {
          status: "completed",
          ...(report.text ? { text: report.text } : {}),
          ...(reportUnavailable ? { reportUnavailable: true } : {}),
        }
      }
      if (status === "failed") {
        return {
          status: "failed",
          error: report.error ?? `Squad run ${runId} failed`,
          ...(reportUnavailable ? { reportUnavailable: true } : {}),
        }
      }
      return {
        status: "cancelled",
        error: `Squad run ${runId} was stopped`,
        ...(reportUnavailable ? { reportUnavailable: true } : {}),
      }
    })()

    return {
      started: true,
      executionRunId,
      squadRunId: runId,
      outcome,
      stop: () => {
        void import("../durable/durable-control")
          .then(({ controlSquadRun }) => controlSquadRun({ runId }, "stop"))
          .catch(() => undefined)
      },
    }
  },
}
