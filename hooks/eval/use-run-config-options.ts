"use client"

/**
 * Assembles the RunConfigDialog's target catalogs: characters / teams /
 * workflows from their Dexie CRUD modules via useLiveQuery; executable Squads
 * come from the Agent Team store used by the evaluation runtime. Closes the v69 gap
 * where the dialog's `options` prop existed but no parent ever populated it.
 */

import { useCallback, useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useEvalSettingsView } from "@/lib/eval/settings"
import { buildConfiguredRunDeps } from "@/lib/ai/eval/browser-deps"
import { runEvalService, type RunEvalServiceInput } from "@/lib/ai/eval/service"
import { resolveEvalSettings } from "@/lib/ai/eval/settings"
import { resolveAppDefaultModel } from "@/lib/ai/app-default-model"
import { listCharacters } from "@/lib/db/characters"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import { listWorkflowsByUpdated } from "@/lib/db/workflows"
import { listTwins } from "@/lib/db/twins"

interface NameId {
  id: string
  name: string
}
export interface RunConfigOptions {
  characters?: NameId[]
  teams?: NameId[]
  workflows?: NameId[]
  twins?: NameId[]
}

const EMPTY: { id: string; name: string }[] = []

export function useRunConfigOptions(): RunConfigOptions {
  const squads = useAgentTeamStore((state) => state.teams)
  const characters = useLiveQuery(
    async () => (await listCharacters()).map((c) => ({ id: c.id, name: c.name })),
    [],
    EMPTY
  )
  const teams = useMemo(
    () => Object.values(squads).map((squad) => ({ id: squad.id, name: squad.name })),
    [squads]
  )
  const workflows = useLiveQuery(
    async () => (await listWorkflowsByUpdated()).map((w) => ({ id: w.id, name: w.name })),
    [],
    EMPTY
  )
  const twins = useLiveQuery(
    async () => (await listTwins()).map((twin) => ({ id: twin.id, name: twin.name })),
    [],
    EMPTY
  )
  return useMemo(
    () => ({ characters, teams, workflows, twins }),
    [characters, teams, workflows, twins]
  )
}

/** Keep host credentials and execution wiring out of the run configuration UI. */
export function useEvalRunConfiguration() {
  const appSettings = useEvalSettingsView((s) => s)
  const evalSettings = useMemo(() => resolveEvalSettings(appSettings), [appSettings])
  const defaultModel = useMemo(() => resolveAppDefaultModel(appSettings), [appSettings])
  // The saved judge is read from the settings on the other side. Naming its
  // model here would run it as a model picked for this run, without the
  // provider saved with it.
  const { deterministicOnly, deps } = useMemo(
    () => buildConfiguredRunDeps({ appSettings }),
    [appSettings]
  )
  const run = useCallback(
    (input: Pick<RunEvalServiceInput, "datasetId" | "config" | "signal" | "onProgress">) =>
      runEvalService({ ...input, appSettings }),
    [appSettings]
  )
  return {
    evalSettings,
    defaultModel,
    deterministicOnly,
    resolvedJudgeModel: deps?.judgeModel,
    resolvedJudgeProvider: deps?.judgeProvider,
    run,
  }
}
