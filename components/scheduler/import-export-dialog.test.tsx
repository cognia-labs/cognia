/**
 * @jest-environment jsdom
 */

import { render, screen, fireEvent, waitFor } from "@testing-library/react"

import { useSchedulerStore } from "@/stores/scheduler/scheduler-store"
import { SchedulerApprovalCancelledError } from "@/lib/scheduler/errors"
import { makeScheduledTask } from "@/lib/storybook/fixtures/scheduler"

jest.mock("next-intl", () => ({
  useTranslations: () => translate,
}))

function translate(key: string, values?: Record<string, unknown>) {
  if (values) return `${key}(${JSON.stringify(values)})`
  return key
}

const source = {
  host: "local",
  listTasks: jest.fn(),
  getStatistics: jest.fn(async () => ({})),
  getTaskExecutions: jest.fn(),
  exportTasks: jest.fn(),
  importTasks: jest.fn(),
}
jest.mock("@/lib/scheduler/scheduler-data-source", () => ({ getSchedulerDataSource: () => source }))
jest.mock("@/lib/scheduler/executors/plugin-executor", () => ({}))

const documentData = {
  version: 1,
  exportedAt: new Date().toISOString(),
  tasks: [
    makeScheduledTask({ id: "t1", endAt: new Date("2099-01-01") }),
    makeScheduledTask({ id: "t2" }),
  ],
}
const json = JSON.stringify(documentData)

const toastSuccess = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
  },
}))

// Stub Dialog + RadioGroup + Label to render inline.
jest.mock("@/components/ui/dialog")

jest.mock("@/components/ui/radio-group", () => ({
  RadioGroup: ({
    value,
    onValueChange,
    children,
  }: {
    value: string
    onValueChange: (v: string) => void
    children: React.ReactNode
  }) => (
    <div data-testid="radio-group" data-value={value}>
      {children}
      <button
        type="button"
        data-testid="radio-set-selected"
        onClick={() => onValueChange("selected")}
      />
      <button
        type="button"
        data-testid="radio-set-replace"
        onClick={() => onValueChange("replace")}
      />
      <button type="button" data-testid="radio-set-merge" onClick={() => onValueChange("merge")} />
      <button type="button" data-testid="radio-set-all" onClick={() => onValueChange("all")} />
    </div>
  ),
  RadioGroupItem: () => <input type="radio" />,
}))

jest.mock("@/components/ui/label")

import { ExportTasksDialog, ImportTasksDialog } from "./import-export-dialog"

beforeEach(() => {
  jest.clearAllMocks()
  useSchedulerStore.getState().reset()
  useSchedulerStore.setState({ isInitialized: true, autoRefreshInterval: 0 })
  source.listTasks.mockResolvedValue([])
  source.exportTasks.mockResolvedValue(documentData)
  source.importTasks.mockResolvedValue({ imported: 2, skipped: 0, errors: [] })
})

afterEach(() => jest.restoreAllMocks())

function upload(file: Blob | string) {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
  fireEvent.change(input, { target: { files: [new File([file], "export.json")] } })
}

const importButton = () => screen.getByRole("button", { name: "importExport.importTitle" })
const exportButton = () => screen.getByRole("button", { name: "importExport.exportTitle" })

it("T005 invalidates an import preview when the host changes before confirmation", async () => {
  const preview = await useSchedulerStore.getState().previewTaskImport(json, "merge")
  expect(preview.isCurrent()).toBe(true)
  useSchedulerStore.setState((state) => ({ hostRevision: state.hostRevision + 1 }))
  expect(preview.isCurrent()).toBe(false)
  await expect(useSchedulerStore.getState().importTasks(preview)).resolves.toEqual({
    imported: 0,
    skipped: 0,
    errors: ["Scheduler host changed"],
  })
  expect(source.importTasks).not.toHaveBeenCalled()
})

describe("ExportTasksDialog", () => {
  beforeEach(() => {
    Object.assign(URL, {
      createObjectURL: jest.fn(() => "blob:fake"),
      revokeObjectURL: jest.fn(),
    })
    jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
  })

  it("returns null when closed", () => {
    const { container } = render(<ExportTasksDialog open={false} onOpenChange={jest.fn()} />)
    expect(container.firstChild).toBeNull()
  })

  it("round trips the actual download through FileReader and the store in merge mode", async () => {
    const onOpenChange = jest.fn()
    const view = render(<ExportTasksDialog open onOpenChange={onOpenChange} />)
    fireEvent.click(exportButton())
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    expect(source.exportTasks).toHaveBeenCalledWith(undefined)
    expect(toastSuccess).toHaveBeenCalledWith("exportSuccess")
    const blob = jest.mocked(URL.createObjectURL).mock.calls[0][0] as Blob
    const raw = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = reject
      reader.readAsText(blob)
    })
    expect(JSON.parse(raw)).toEqual(JSON.parse(json))
    view.unmount()
    toastSuccess.mockClear()
    onOpenChange.mockClear()
    render(<ImportTasksDialog open onOpenChange={onOpenChange} />)
    upload(blob)
    expect(await screen.findByText(/importExport.preview/)).toHaveTextContent('"count":2')
    expect(importButton()).toBeEnabled()
    fireEvent.click(importButton())
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled())
    expect(source.importTasks).toHaveBeenCalledWith(
      expect.objectContaining({ tasks: documentData.tasks }),
      "merge"
    )
    expect(source.listTasks).toHaveBeenCalled()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("exports only the selected subset", async () => {
    render(
      <ExportTasksDialog open onOpenChange={jest.fn()} selectedTaskIds={new Set(["t1", "t2"])} />
    )
    fireEvent.click(screen.getByTestId("radio-set-selected"))
    fireEvent.click(exportButton())
    await waitFor(() => expect(source.exportTasks).toHaveBeenCalledWith(["t1", "t2"]))
  })

  it("shows source errors without offering an empty download or closing the dialog", async () => {
    source.exportTasks.mockRejectedValueOnce(new Error("boom"))
    const onOpenChange = jest.fn()
    render(<ExportTasksDialog open onOpenChange={onOpenChange} />)
    fireEvent.click(exportButton())
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringContaining("boom")))
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  it("dispatches cancel via the Cancel button", () => {
    const onOpenChange = jest.fn()
    render(<ExportTasksDialog open onOpenChange={onOpenChange} />)
    fireEvent.click(screen.getByText("cancel"))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})

describe("ImportTasksDialog", () => {
  it("returns null when closed", () => {
    const { container } = render(<ImportTasksDialog open={false} onOpenChange={jest.fn()} />)
    expect(container.firstChild).toBeNull()
  })

  it("recognizes a legacy double-encoded download for preview and import", async () => {
    render(<ImportTasksDialog open onOpenChange={jest.fn()} />)
    upload(JSON.stringify(json))
    expect(await screen.findByText(/importExport.preview/)).toHaveTextContent('"count":2')
    expect(importButton()).toBeEnabled()
    fireEvent.click(importButton())
    await waitFor(() =>
      expect(source.importTasks).toHaveBeenCalledWith(
        expect.objectContaining({ tasks: documentData.tasks }),
        "merge"
      )
    )
  })

  it.each([
    "not json",
    JSON.stringify(documentData.tasks),
    JSON.stringify({ ...documentData, version: 2 }),
  ])("rejects malformed, unversioned or unsupported documents at preview %#", async (text) => {
    render(<ImportTasksDialog open onOpenChange={jest.fn()} />)
    upload(text)
    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent(
      text === "not json" ? "importExport.issue.invalidJson" : "importExport.issue.invalidFormat"
    )
    expect(alert).not.toHaveTextContent(/Invalid import format|Unexpected token/)
    expect(screen.queryByText(/importExport.preview/)).toBeNull()
    expect(importButton()).toBeDisabled()
  })

  it("localizes duplicate IDs and invalid fields and keeps each row number", async () => {
    render(<ImportTasksDialog open onOpenChange={jest.fn()} />)
    const task = documentData.tasks[0]
    upload(
      JSON.stringify({ version: 1, tasks: [task, task, { ...task, id: "t3", endAt: "invalid" }] })
    )
    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("importExport.issue.duplicateId")
    expect(alert).toHaveTextContent("importExport.issue.invalidFields")
    expect(alert).toHaveTextContent("t1")
    expect(alert).toHaveTextContent("endAt")
    expect(alert).toHaveTextContent('"row":2')
    expect(alert).toHaveTextContent('"row":3')
    expect(alert).not.toHaveTextContent(/Duplicate task id|Invalid task fields/)
    expect(importButton()).toBeDisabled()
  })

  it.each([
    ["Scheduler host changed", "hostChanged"],
    ["The scheduler changed during import", "hostChanged"],
    ["Tasks changed since preview. Review the replacement again.", "stale"],
    ["Wait for active and queued tasks before replacing them", "active"],
  ])("explains an import refusal %s in the active locale", async (reason, key) => {
    source.importTasks.mockResolvedValueOnce({ imported: 0, skipped: 2, errors: [reason] })
    render(<ImportTasksDialog open onOpenChange={jest.fn()} />)
    upload(json)
    await screen.findByText(/importExport.preview/)
    fireEvent.click(importButton())
    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("importExport.issue." + key)
    expect(alert).not.toHaveTextContent(reason)
  })

  it("supports named errors from paired scheduler versions", async () => {
    source.importTasks.mockResolvedValueOnce({
      imported: 0,
      skipped: 2,
      errors: [
        'Skipped "Daily": its workspace (project-x) does not exist on this host',
        'Invalid task reference in "Weekly"',
      ],
    })
    render(<ImportTasksDialog open onOpenChange={jest.fn()} />)
    upload(json)
    await screen.findByText(/importExport.preview/)
    fireEvent.click(importButton())
    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("Daily")
    expect(alert).toHaveTextContent("Weekly")
    expect(alert).toHaveTextContent("importExport.issue.project")
    expect(alert).toHaveTextContent("importExport.issue.reference")
    expect(alert).not.toHaveTextContent(/Invalid task reference|does not exist on this host/)
  })

  it("renders the replace-mode warning when switching modes", () => {
    render(<ImportTasksDialog open onOpenChange={jest.fn()} />)
    fireEvent.click(screen.getByTestId("radio-set-replace"))
    expect(screen.getByText(/importExport.replaceWarning/)).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("radio-set-merge"))
    expect(screen.queryByText(/importExport.replaceWarning/)).toBeNull()
  })

  it("previews every affected task and submits exactly the versions shown", async () => {
    const rows = [
      makeScheduledTask({ id: "t1", name: "Same ID", definitionRevision: "reviewed" }),
      makeScheduledTask({ id: "old", name: "Only here" }),
    ]
    source.listTasks.mockResolvedValueOnce(rows)
    render(<ImportTasksDialog open onOpenChange={jest.fn()} />)
    upload(json)
    await screen.findByText(/importExport.preview/)
    fireEvent.click(screen.getByTestId("radio-set-replace"))
    expect(importButton()).toBeDisabled()
    expect(await screen.findByText("Same ID")).toBeInTheDocument()
    expect(screen.getByText("Only here")).toBeInTheDocument()
    fireEvent.click(importButton())
    await waitFor(() =>
      expect(source.importTasks).toHaveBeenCalledWith(
        expect.objectContaining({ tasks: documentData.tasks }),
        "replace",
        rows.map(({ id, createdAt, updatedAt, definitionRevision }) => ({
          id,
          createdAt: createdAt.toISOString(),
          updatedAt: updatedAt.toISOString(),
          definitionRevision,
        }))
      )
    )
  })

  it("invalidates a successful preview when switching files", async () => {
    render(<ImportTasksDialog open onOpenChange={jest.fn()} />)
    upload(json)
    await screen.findByText(/importExport.preview/)
    upload("bad")
    expect(importButton()).toBeDisabled()
    await screen.findByRole("alert")
    expect(importButton()).toBeDisabled()
    expect(source.importTasks).not.toHaveBeenCalled()
  })

  it.each([0, 1])(
    "shows every failed row and keeps the dialog open for %d successful imports",
    async (imported) => {
      source.importTasks.mockResolvedValueOnce({
        imported,
        skipped: 2 - imported,
        errors: ["row 1: missing project", "row 2: invalid reference"],
      })
      const onOpenChange = jest.fn()
      render(<ImportTasksDialog open onOpenChange={onOpenChange} />)
      upload(json)
      await screen.findByText(/importExport.preview/)
      fireEvent.click(importButton())
      const alert = await screen.findByRole("alert")
      expect(alert).toHaveTextContent('"imported":' + imported)
      expect(alert).toHaveTextContent('"row":1')
      expect(alert).toHaveTextContent('"row":2')
      expect(alert).toHaveTextContent("importExport.issue.project")
      expect(alert).toHaveTextContent("importExport.issue.reference")
      expect(alert).not.toHaveTextContent(/missing project|invalid reference/)
      expect(toastSuccess).not.toHaveBeenCalled()
      expect(onOpenChange).not.toHaveBeenCalled()
      if (imported) expect(source.listTasks).toHaveBeenCalled()
    }
  )

  it("explains when a paired host cannot perform an import", async () => {
    source.importTasks.mockRejectedValueOnce(
      Object.assign(new Error("legacy"), { code: "unsupported-on-remote" })
    )
    render(<ImportTasksDialog open onOpenChange={jest.fn()} />)
    upload(json)
    await screen.findByText(/importExport.preview/)
    fireEvent.click(importButton())
    expect(await screen.findByRole("alert")).toHaveTextContent("hostSupport.unsupportedOperation")
    expect(toastSuccess).not.toHaveBeenCalled()
  })

  it("keeps the preview without posting a failed import when approval is dismissed", async () => {
    source.importTasks.mockRejectedValueOnce(new SchedulerApprovalCancelledError())
    const onOpenChange = jest.fn()
    render(<ImportTasksDialog open onOpenChange={onOpenChange} />)
    upload(json)
    await screen.findByText(/importExport.preview/)
    fireEvent.click(importButton())
    await waitFor(() => expect(source.importTasks).toHaveBeenCalledTimes(1))
    expect(await screen.findByRole("button", { name: "importExport.importTitle" })).toBeEnabled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByText(/importExport.preview/)).toBeInTheDocument()
    expect(useSchedulerStore.getState().error).toBeNull()
    expect(toastError).not.toHaveBeenCalled()
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it("reports source exceptions and leaves the import open", async () => {
    source.importTasks.mockRejectedValueOnce(new Error("import boom"))
    const onOpenChange = jest.fn()
    render(<ImportTasksDialog open onOpenChange={onOpenChange} />)
    upload(json)
    await screen.findByText(/importExport.preview/)
    fireEvent.click(importButton())
    await waitFor(() => expect(toastError).toHaveBeenCalled())
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(screen.getByRole("alert")).toHaveTextContent("importExport.issue.unknown")
    expect(screen.getByRole("alert")).not.toHaveTextContent("import boom")
  })

  it("invokes onOpenChange(false) via Cancel", () => {
    const onOpenChange = jest.fn()
    render(<ImportTasksDialog open onOpenChange={onOpenChange} />)
    fireEvent.click(screen.getByText("cancel"))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
