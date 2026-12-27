/** @jest-environment jsdom */

import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { getNativeSelect, selectOption } from "@/lib/testing/select-option"
import type { PromptDefinitionV1 } from "@/lib/prompts/types"
import { useEvalRunStore } from "@/stores/eval/eval-run-store"
import { PromptEvaluationLauncher } from "./prompt-evaluation-launcher"

const mockRun = jest.fn()
const mockListDatasets = jest.fn()
const mockListCases = jest.fn()
const mockSaveProject = jest.fn(async (_project: unknown) => undefined)
const mockPush = jest.fn()
const mockLabEnabled = jest.fn(() => false)
const mockBuildProject = jest.fn(async (_input: unknown) => ({ id: "eval-project-1" }))

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${JSON.stringify(values)}` : key,
  useFormatter: () => ({
    number: (value: number) => `${Math.round(value * 100)}%`,
    dateTime: () => "date",
  }),
}))
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }))
jest.mock("@/hooks/eval/use-run-config-options", () => ({
  useEvalRunConfiguration: () => ({ run: mockRun }),
}))
jest.mock("@/lib/ai/eval/service", () => ({
  listDatasetSummaries: () => mockListDatasets(),
}))
jest.mock("@/lib/db/eval-datasets", () => ({
  listCases: (id: string) => mockListCases(id),
}))
jest.mock("@/lib/db/eval-lab", () => ({
  saveEvalProject: (project: unknown) => mockSaveProject(project),
}))
jest.mock("@/lib/ai/eval/feature-flags", () => ({ isEvalLabEnabled: () => mockLabEnabled() }))
jest.mock("@/lib/agent/composition/digest", () => ({
  digestPrompt: async (text: string) => `sha256:${text.length}-${text}`,
}))
jest.mock("@/lib/ai/eval/prompt-evaluation", () => ({
  ...jest.requireActual("@/lib/ai/eval/prompt-evaluation"),
  buildPromptComparisonProject: (input: unknown) => mockBuildProject(input),
}))
let mockSettings: { defaultProvider?: string; defaultModel?: string } = {}
jest.mock("@/lib/eval/settings", () => ({
  useEvalSettingsView: (select: (settings: unknown) => unknown) => select(mockSettings),
}))
jest.mock("@/components/shared/model-field", () => ({
  ModelField: (props: {
    label: string
    provider?: string
    model?: string
    onChange: (choice: { providerId: string; modelId: string }) => void
  }) => (
    <button
      aria-label={props.label}
      onClick={() => props.onChange({ providerId: "openrouter", modelId: "gpt-b" })}
    >
      {`${props.provider}/${props.model}`}
    </button>
  ),
}))
jest.mock("@/lib/ai/model-options", () => ({
  collectModelOptions: () => [
    { providerId: "openai", providerName: "OpenAI", modelId: "gpt-a", modelName: "GPT A" },
    { providerId: "openrouter", providerName: "OpenRouter", modelId: "gpt-b", modelName: "GPT B" },
    { providerId: "openai", providerName: "OpenAI", modelId: "gpt-b", modelName: "GPT B" },
    {
      providerId: "openai",
      providerName: "OpenAI",
      modelId: "old",
      modelName: "Old",
      disabled: true,
    },
  ],
}))

const DEF = {
  id: "agent.plan-mode",
  defaultBody: "Shipped {{goal}}",
  variables: [{ name: "goal", required: true, maxChars: 100 }],
} as unknown as PromptDefinitionV1

const CASES = [
  { id: "c1", inputVars: { goal: "ship" } },
  { id: "c2", inputVars: {} },
  { id: "c3", inputVars: { goal: "land" } },
]

function renderLauncher(draftReason?: string) {
  render(
    <PromptEvaluationLauncher
      def={DEF}
      title="Plan mode"
      versions={[
        { key: "shipped", body: "Shipped {{goal}}" },
        { key: "published", body: "Shipped {{goal}}" },
        {
          key: "draft",
          body: "Draft {{goal}}",
          ...(draftReason ? { unavailableReason: draftReason } : {}),
        },
      ]}
      trigger={<button type="button">open</button>}
    />
  )
}

async function openAndChooseDataset() {
  await userEvent.click(screen.getByRole("button", { name: "open" }))
  await waitFor(() =>
    expect(getNativeSelect(screen.getByLabelText("dataset")).options).toHaveLength(2)
  )
  await selectOption(screen.getByLabelText("dataset"), "ds")
  await screen.findByTestId("prompt-evaluation-coverage")
}

beforeEach(() => {
  jest.clearAllMocks()
  mockSettings = { defaultProvider: "openai", defaultModel: "gpt-b" }
  mockLabEnabled.mockReturnValue(false)
  mockListDatasets.mockResolvedValue([{ id: "ds", name: "Plans", caseCount: 3 }])
  mockListCases.mockResolvedValue(CASES)
  useEvalRunStore.setState({ active: null, controller: null })
})

it("freezes the distinct texts, skips cases without the variables, and runs one comparison", async () => {
  let release: (value: unknown) => void = () => undefined
  mockRun.mockImplementation(
    () =>
      new Promise((resolve) => {
        release = resolve
      })
  )
  renderLauncher()
  await openAndChooseDataset()

  const versions = screen.getByTestId("prompt-evaluation-versions")
  expect(versions).toHaveTextContent("version.shipped = version.published")
  expect(versions).toHaveTextContent("version.draft")
  expect(screen.getByTestId("prompt-evaluation-coverage")).toHaveTextContent(
    'coverage.partial {"covered":2,"total":3,"names":"goal"}'
  )
  expect(screen.getByLabelText("model")).toHaveTextContent("openai/gpt-b")

  await userEvent.click(screen.getByRole("button", { name: "run" }))
  expect(useEvalRunStore.getState().active).toMatchObject({ datasetId: "ds", label: "Plan mode" })
  const input = mockRun.mock.calls[0][0]
  expect(input.datasetId).toBe("ds")
  expect(input.config.subset).toEqual({ caseIds: ["c1", "c3"] })
  expect(input.config.k).toBe(1)
  expect(
    input.config.targets.map(
      (target: { label: string; template: string; providerId: string; model: string }) => [
        target.label,
        target.template,
        target.providerId,
        target.model,
      ]
    )
  ).toEqual([
    ["Plan mode · version.shipped = version.published", "Shipped {{goal}}", "openai", "gpt-b"],
    ["Plan mode · version.draft", "Draft {{goal}}", "openai", "gpt-b"],
  ])

  release({
    reports: [
      { runId: "r1", targetLabel: "A", gradedCaseCount: 2, passAt1: 0.5, status: "completed" },
      { runId: "r2", targetLabel: "B", gradedCaseCount: 0, passAt1: 0, status: "completed" },
    ],
  })
  const results = await screen.findByTestId("prompt-evaluation-results")
  expect(results).toHaveTextContent('resultRow {"label":"A","rate":"50%","status":"completed"}')
  expect(results).toHaveTextContent('resultRowUngraded {"label":"B","status":"completed"}')
  expect(screen.getByRole("link", { name: "openInEval" })).toHaveAttribute(
    "href",
    "/eval?dataset=ds"
  )
  expect(useEvalRunStore.getState().active).toBeNull()
})

it("says why editor text is left out and blocks a dataset no case of which can render", async () => {
  mockListCases.mockResolvedValue([{ id: "c2", inputVars: {} }])
  renderLauncher("It does not pass validation yet.")
  await openAndChooseDataset()
  expect(screen.getByTestId("prompt-evaluation-versions")).not.toHaveTextContent("version.draft")
  expect(
    screen.getByText(
      'unavailable {"version":"version.draft","reason":"It does not pass validation yet."}'
    )
  ).toBeInTheDocument()
  expect(screen.getByTestId("prompt-evaluation-coverage")).toHaveTextContent(
    'coverage.none {"names":"goal"}'
  )
  expect(screen.getByRole("button", { name: "run" })).toBeDisabled()
})

it("waits for another evaluation run instead of starting a second", async () => {
  renderLauncher()
  await openAndChooseDataset()
  useEvalRunStore.setState({
    active: { datasetId: "other", label: "x", progress: null, cancelling: false },
    controller: new AbortController(),
  })
  expect(await screen.findByText("otherRunActive")).toBeInTheDocument()
  expect(screen.getByRole("button", { name: "run" })).toBeDisabled()
})

it("creates an Eval Lab project over the covered cases and opens it when the build has Eval Lab", async () => {
  mockLabEnabled.mockReturnValue(true)
  renderLauncher()
  await openAndChooseDataset()
  expect(screen.getByText("labHint")).toBeInTheDocument()
  await userEvent.click(screen.getByLabelText("model"))
  await userEvent.click(screen.getByRole("button", { name: "createProject" }))
  await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/eval?project=eval-project-1"))
  expect(mockBuildProject).toHaveBeenCalledWith(
    expect.objectContaining({
      promptId: "agent.plan-mode",
      name: "Plan mode",
      datasetId: "ds",
      coveredCaseIds: ["c1", "c3"],
      providerId: "openrouter",
      model: "gpt-b",
    })
  )
  expect(mockSaveProject).toHaveBeenCalledWith({ id: "eval-project-1" })
  expect(mockRun).not.toHaveBeenCalled()
})

it.each([
  ["there is no app default", {}],
  ["the app default is not usable here", { defaultProvider: "openai", defaultModel: "old" }],
])("starts on the first usable model when %s", async (_case, settings) => {
  mockSettings = settings
  renderLauncher()
  await userEvent.click(screen.getByRole("button", { name: "open" }))
  expect(screen.getByLabelText("model")).toHaveTextContent("openai/gpt-a")
})
