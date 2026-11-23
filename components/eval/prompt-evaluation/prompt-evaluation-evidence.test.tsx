/** @jest-environment jsdom */

import { render, screen, waitFor } from "@testing-library/react"
import type { PromptEvaluationEvidence as Evidence } from "@/lib/ai/eval/prompt-evaluation"
import { PromptEvaluationEvidence } from "./prompt-evaluation-evidence"

const mockList = jest.fn(async (_promptId: string, _digest: string): Promise<Evidence[]> => [])
const mockLabEnabled = jest.fn(() => false)

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${JSON.stringify(values)}` : key,
  useFormatter: () => ({
    number: (value: number) => `${Math.round(value * 100)}%`,
    dateTime: () => "date",
  }),
}))
jest.mock("dexie-react-hooks", () => {
  const { useEffect, useState } = jest.requireActual<typeof import("react")>("react")
  return {
    useLiveQuery: (query: () => Promise<unknown>, deps: unknown[], initial: unknown) => {
      const [value, setValue] = useState(initial)
      useEffect(() => {
        void query().then(setValue)
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, deps)
      return value
    },
  }
})
jest.mock("@/lib/ai/eval/feature-flags", () => ({ isEvalLabEnabled: () => mockLabEnabled() }))
jest.mock("@/lib/ai/eval/prompt-evaluation", () => ({
  promptTemplateDigest: async (body: string) => `sha256:${body}`,
  listPromptEvaluationEvidence: (promptId: string, digest: string) => mockList(promptId, digest),
}))

const RUN: Evidence = {
  kind: "run",
  runId: "r1",
  datasetId: "ds 1",
  label: "Plan · Editor text",
  status: "completed",
  passAt1: 0.8,
  caseCount: 5,
  createdAt: 2,
}
const EXPERIMENT: Evidence = {
  kind: "experiment",
  experimentId: "e1",
  projectId: "p1",
  datasetId: "ds",
  label: "Plan · Published",
  state: "running",
  createdAt: 1,
}

beforeEach(() => {
  jest.clearAllMocks()
  mockLabEnabled.mockReturnValue(false)
})

it("renders nothing for a text no evaluation scored", async () => {
  const { container } = render(<PromptEvaluationEvidence promptId="slot" body="Never run." />)
  await waitFor(() => expect(mockList).toHaveBeenCalledWith("slot", "sha256:Never run."))
  expect(container).toBeEmptyDOMElement()
})

it("lists the runs and experiments that scored exactly this text, with links into Eval", async () => {
  mockList.mockResolvedValue([RUN, EXPERIMENT, { ...RUN, runId: "r2", passAt1: null }])
  mockLabEnabled.mockReturnValue(true)
  render(<PromptEvaluationEvidence promptId="slot" body="Words." />)
  const list = await screen.findByTestId("prompt-evaluation-evidence")
  expect(list).toHaveTextContent(
    'run {"label":"Plan · Editor text","rate":"80%","cases":5,"status":"completed","date":"date"}'
  )
  expect(list).toHaveTextContent('experiment {"label":"Plan · Published","state":"running"')
  expect(list).toHaveTextContent('runUngraded {"label":"Plan · Editor text","cases":5')
  expect(
    screen.getAllByRole("link", { name: "open" }).map((link) => link.getAttribute("href"))
  ).toEqual(["/eval?dataset=ds%201", "/eval?project=p1", "/eval?dataset=ds%201"])
})

it("offers no link to an experiment when the build has no Eval Lab", async () => {
  mockList.mockResolvedValue([EXPERIMENT])
  render(<PromptEvaluationEvidence promptId="slot" body="Words." />)
  await screen.findByTestId("prompt-evaluation-evidence")
  expect(screen.queryByRole("link")).toBeNull()
})

it("summarizes in one line for a history row and follows the text it is given", async () => {
  mockList.mockResolvedValue([RUN, EXPERIMENT])
  const { rerender } = render(<PromptEvaluationEvidence promptId="slot" body="One." compact />)
  expect(await screen.findByTestId("prompt-evaluation-evidence")).toHaveTextContent(
    'compact {"count":2,"latest":"run'
  )
  rerender(<PromptEvaluationEvidence promptId="slot" body="Two." compact />)
  await waitFor(() => expect(mockList).toHaveBeenLastCalledWith("slot", "sha256:Two."))
})
