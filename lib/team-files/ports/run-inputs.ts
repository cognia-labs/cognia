// The team files module's `team-file-run-inputs` port
// (`types/modules/ports/team-file-run-inputs.ts`, ADR-0262): a chat run's
// team file inputs, made ready on the Host that runs it. The chat send path
// reaches it through `lib/chat/team-file-inputs.ts`.

import { getExecutionRun } from "@/lib/db/execution-runs"
import { isTerminalRunStatus } from "@cognia/plugin-contract/types/execution/run"
import type { TeamFileRunInputsPort } from "@/types/modules/ports/team-file-run-inputs"

import { prepareRunInputs } from "../run-inputs"
import { resolveTeamFilesSession } from "../session"

/** A run goes on while its record exists and has not reached an end. */
export async function isRunLive(runId: string): Promise<boolean> {
  const run = await getExecutionRun(runId)
  return run !== undefined && !isTerminalRunStatus(run.status)
}

export const port: TeamFileRunInputsPort = {
  prepare: (request) =>
    prepareRunInputs(request, {
      resolveSession: () => resolveTeamFilesSession(),
      isRunLive,
    }),
}
