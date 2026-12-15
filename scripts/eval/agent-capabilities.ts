// pnpm exec tsx scripts/eval/agent-capabilities.ts --cases | <captured-runs.json>
// --cases emits the tasks. Feed the checker one JSON array of execution
// evidence per repetition. The checker never launches a model or reads secrets.
import { readFileSync } from "node:fs"
import {
  CAPABILITY_CASES,
  INITIAL_AGENT_WORKSPACE,
  capabilityRuns,
  checkAgentCapabilities,
} from "../../lib/ai/eval/ci/agent-capabilities"

const source = process.argv[2]
if (source === "--cases") {
  console.log(
    JSON.stringify(
      {
        workspace: INITIAL_AGENT_WORKSPACE,
        cases: CAPABILITY_CASES.map(({ id, target, prompt }) => ({ id, target, prompt })),
      },
      null,
      2
    )
  )
} else if (source) {
  const runs = capabilityRuns.parse(JSON.parse(readFileSync(source, "utf8")))
  const result = checkAgentCapabilities(runs)
  console.log(JSON.stringify(result, null, 2))
  if (!result.passed) process.exitCode = 1
} else {
  console.error("Expected --cases or the path to one agent capability capture.")
  process.exitCode = 2
}
