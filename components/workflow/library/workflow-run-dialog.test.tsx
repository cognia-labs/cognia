/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))

type LibraryRun = typeof import("@/lib/workflow/remote/library-run")
const startLibraryRun = jest.fn<
  ReturnType<LibraryRun["startLibraryRun"]>,
  Parameters<LibraryRun["startLibraryRun"]>
>()
jest.mock("@/lib/workflow/remote/library-run", () => ({
  ...jest.requireActual<LibraryRun>("@/lib/workflow/remote/library-run"),
  startLibraryRun: (...args: Parameters<LibraryRun["startLibraryRun"]>) => startLibraryRun(...args),
}))

const authority = jest.fn<"local" | "host", []>(() => "local")
jest.mock("@/lib/workflow/remote/write-authority", () => ({
  workflowWriteAuthority: () => authority(),
}))

const getWorkflowDeployment = jest.fn(
  async (_id: string, _environment: string): Promise<unknown> => undefined
)
jest.mock("@/lib/db/workflow-deployments", () => ({
  getWorkflowDeployment: (id: string, environment: string) =>
    getWorkflowDeployment(id, environment),
}))

const toast = { success: jest.fn(), error: jest.fn(), message: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toast.success(...a),
    error: (...a: unknown[]) => toast.error(...a),
    message: (...a: unknown[]) => toast.message(...a),
  },
}))

// Radix Select needs pointer capture; what it picks is all that matters here.
jest.mock("@/components/ui/select", () => ({
  Select: (props: {
    value: string
    onValueChange: (value: string) => void
    children: React.ReactNode
  }) => (
    <select
      data-testid="environment"
      value={props.value}
      onChange={(event) => props.onValueChange(event.target.value)}
    >
      {props.children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => (
    <option value={value}>{children}</option>
  ),
}))

import { workflowDefinitionDigest } from "@/lib/workflow/remote/definition"
import type { WorkflowRow } from "@cognia/plugin-contract/types/workflow/visual"
import { WorkflowRunDialog, parseRunPayload } from "./workflow-run-dialog"

const draft = { id: "wf-1", name: "My Flow", nodes: [], edges: [] } as unknown as WorkflowRow
const published = (versionId = "v1") =>
  ({ ...draft, published: { deploymentId: "d1", versionId } }) as unknown as WorkflowRow

beforeEach(() => {
  authority.mockReturnValue("local")
  getWorkflowDeployment.mockReset().mockResolvedValue(undefined)
  startLibraryRun
    .mockReset()
    .mockResolvedValue({ status: "started", workflowId: "wf-1", runId: "r1" })
  push.mockReset()
  for (const fn of Object.values(toast)) fn.mockReset()
})

async function open(workflow: WorkflowRow) {
  const onOpenChange = jest.fn()
  const view = render(<WorkflowRunDialog workflow={workflow} open onOpenChange={onOpenChange} />)
  // The environments are read first; what it shows counts from then on.
  await waitFor(() => expect(getWorkflowDeployment).toHaveBeenCalled())
  await waitFor(() => expect(screen.getByTestId("workflow-run-submit")).toBeEnabled())
  return {
    onOpenChange,
    becomes: (next: WorkflowRow) =>
      view.rerender(<WorkflowRunDialog workflow={next} open onOpenChange={onOpenChange} />),
  }
}
const submit = async () => {
  await waitFor(() => expect(screen.getByTestId("workflow-run-submit")).toBeEnabled())
  await act(async () => {
    fireEvent.click(screen.getByTestId("workflow-run-submit"))
  })
}
const enter = (text: string) =>
  fireEvent.change(screen.getByTestId("workflow-run-payload"), { target: { value: text } })

describe("parseRunPayload", () => {
  it("reads nothing as {} and anything else as JSON", () => {
    expect(parseRunPayload("   ")).toEqual({ ok: true, value: {} })
    expect(parseRunPayload('{"a":1}')).toEqual({ ok: true, value: { a: 1 } })
    expect(parseRunPayload("{not json")).toEqual({ ok: false })
  })
})

describe("WorkflowRunDialog", () => {
  it("runs the draft it shows, and names it", async () => {
    await open(draft)
    enter('{"x":42}')
    await submit()
    expect(startLibraryRun).toHaveBeenCalledWith({
      workflow: draft,
      source: { kind: "draft", definitionDigest: workflowDefinitionDigest(draft) },
      input: { x: 42 },
      ignorePins: true,
      triggeredBy: { source: "desktop" },
    })
  })

  it("says that the run started, links to it and closes", async () => {
    const { onOpenChange } = await open(published())
    expect(screen.getByTestId("workflow-run-mode-banner")).toHaveTextContent(
      'runDialog.modePublished:{"version":"v1"}'
    )
    await submit()
    expect(startLibraryRun.mock.calls[0]![0].source).toEqual({ kind: "published", versionId: "v1" })
    const [text, options] = toast.success.mock.calls[0]!
    expect(text).toBe('started:{"name":"My Flow"}')
    options.action.onClick()
    expect(push).toHaveBeenCalledWith("/workflows/run?id=wf-1&runId=r1")
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it.each([
    [{ status: "changed" }, 'changed:{"name":"My Flow"}'],
    [{ status: "missing" }, 'missing:{"name":"My Flow"}'],
    [
      { status: "refused", reason: "input-schema-violation", detail: "missing q" },
      'refused:{"name":"My Flow","detail":"missing q"}',
    ],
    [{ status: "source-unavailable", skillId: "review" }, 'notRunnable:{"skillId":"review"}'],
    [{ status: "dormant", count: 1 }, 'dormantNotRunnable:{"count":1}'],
  ] as const)("stays open with the reason when nothing started (%o)", async (outcome, text) => {
    startLibraryRun.mockResolvedValue(outcome)
    const { onOpenChange } = await open(published())
    await submit()
    expect(screen.getByTestId("workflow-run-error")).toHaveTextContent(text)
    expect(toast.success).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it.each([
    ["taken offline", published(), draft],
    ["published again", published("v1"), published("v2")],
    ["edited", draft, { ...draft, name: "Renamed" }],
  ])("asks again when the workflow was %s while it was open", async (_, before, after) => {
    const { becomes } = await open(before)
    becomes(after)
    await submit()
    expect(screen.getByTestId("workflow-run-error")).toHaveTextContent("runDialog.changed")
    expect(startLibraryRun).not.toHaveBeenCalled()
    await submit()
    expect(startLibraryRun).toHaveBeenCalledTimes(1)
  })

  it("runs the staging version somebody picks", async () => {
    getWorkflowDeployment.mockResolvedValue({ status: "active", versionId: "v9" })
    await open(published())
    fireEvent.change(await screen.findByTestId("environment"), { target: { value: "staging" } })
    await submit()
    expect(startLibraryRun.mock.calls[0]![0].source).toEqual({
      kind: "published",
      environment: "staging",
      versionId: "v9",
    })
  })

  it("does not take a staging version that was still being read for a change", async () => {
    getWorkflowDeployment.mockResolvedValue({ status: "active", versionId: "v9" })
    const view = render(
      <WorkflowRunDialog workflow={draft} open={false} onOpenChange={jest.fn()} />
    )
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    view.rerender(<WorkflowRunDialog workflow={draft} open onOpenChange={jest.fn()} />)
    await submit()
    expect(startLibraryRun.mock.calls[0]![0].source).toMatchObject({ environment: "staging" })
  })

  it("does not submit invalid JSON", async () => {
    await open(draft)
    enter("{bad")
    await submit()
    expect(startLibraryRun).not.toHaveBeenCalled()
    expect(screen.getByTestId("workflow-run-error")).toHaveTextContent("runDialog.invalidJson")
  })

  it("keeps the input when the start fails", async () => {
    startLibraryRun.mockRejectedValue(new Error("database closed"))
    const { onOpenChange } = await open(draft)
    await submit()
    expect(toast.error).toHaveBeenCalledWith("database closed")
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  describe("on a paired client", () => {
    beforeEach(() => authority.mockReturnValue("host"))

    it("says where a published workflow runs, and that its run is queued", async () => {
      startLibraryRun.mockResolvedValue({ status: "queued" })
      render(<WorkflowRunDialog workflow={published()} open onOpenChange={jest.fn()} />)
      expect(screen.getByTestId("workflow-run-mode-banner")).toHaveTextContent("runDialog.modeHost")
      await submit()
      expect(toast.success).toHaveBeenCalledWith('queued:{"name":"My Flow"}')
      expect(getWorkflowDeployment).not.toHaveBeenCalled()
    })

    it("does not offer to run a draft", async () => {
      render(<WorkflowRunDialog workflow={draft} open onOpenChange={jest.fn()} />)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50))
      })
      expect(screen.getByTestId("workflow-run-mode-banner")).toHaveTextContent(
        "runDialog.modeHostDraft"
      )
      expect(screen.getByTestId("workflow-run-submit")).toBeDisabled()
    })
  })
})
