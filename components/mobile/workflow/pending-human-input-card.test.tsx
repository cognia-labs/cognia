import { selectOption } from "@/lib/testing/select-option"
/**
 * @jest-environment jsdom
 */
import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

const toastSuccess = jest.fn()
const toastError = jest.fn()
const toastInfo = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
    info: (...args: unknown[]) => toastInfo(...args),
  },
}))

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) => {
    if (key === "heading") return `${String(vars?.count)} forms waiting`
    if (key === "requiredError") return `${String(vars?.field)} is required`
    if (key === "numberMinError") return `${String(vars?.field)} too small`
    if (key === "numberMaxError") return `${String(vars?.field)} too large`
    return key
  },
}))

const mockCall = jest.fn()
const subscriptions = new Map<string, (payload: unknown) => void>()
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: {
    call: (...args: unknown[]) => mockCall(...args),
    subscribe: (event: string, handler: (payload: unknown) => void) => {
      subscriptions.set(event, handler)
      return () => subscriptions.delete(event)
    },
  },
}))

const uploadSessionAttachment = jest.fn()
jest.mock("@/lib/companion/attachment-upload-client", () => ({
  uploadSessionAttachment: (...args: unknown[]) => uploadSessionAttachment(...args),
}))

let mockRoute = "remote"
jest.mock("@/lib/connectors/inbox-writes/use-inbox-write-route", () => ({
  useInboxWriteRoute: () => mockRoute,
}))

let mockConnection: string | null = null
jest.mock("@/hooks/companion/use-connection-state", () => ({
  useConnectionState: () => mockConnection,
}))

import { PendingHumanInputCard } from "./pending-human-input-card"
import { localHumanInputSource } from "@/lib/workflow/runs/human-input-source"

const request = {
  id: "hir_1",
  status: "pending" as const,
  runId: "run_1",
  workflowId: "wf_1",
  stepId: "ask",
  title: "Release review",
  message: "Complete the deployment checklist.",
  fields: [
    { id: "summary", type: "short-text" as const, label: "Summary", required: true },
    { id: "details", type: "long-text" as const, label: "Details" },
    { id: "score", type: "number" as const, label: "Score", min: 1, max: 5 },
    { id: "confirmed", type: "boolean" as const, label: "Confirmed", required: true },
    {
      id: "region",
      type: "single-select" as const,
      label: "Region",
      options: [
        { value: "us", label: "US" },
        { value: "eu", label: "EU" },
      ],
    },
    {
      id: "checks",
      type: "multi-select" as const,
      label: "Checks",
      options: [
        { value: "security", label: "Security" },
        { value: "legal", label: "Legal" },
      ],
    },
    { id: "evidence", type: "file" as const, label: "Evidence" },
  ],
  actions: [
    { id: "approve", label: "Approve", tone: "primary" as const },
    { id: "reject", label: "Reject", tone: "destructive" as const },
  ],
  completionPolicy: { mode: "any" as const },
  createdAt: 1_000,
  expiresAt: 61_000,
}

beforeEach(() => {
  jest.clearAllMocks()
  mockConnection = null
  mockRoute = "remote"
  Element.prototype.scrollIntoView = jest.fn()
  subscriptions.clear()
  mockCall.mockImplementation(async (name: string) =>
    name === "workflow_human_input_list"
      ? { requests: [request] }
      : { ok: true, completed: true }
  )
  uploadSessionAttachment.mockResolvedValue({
    ref: "cognia-upload:upl_1",
    name: "proof.png",
    mediaType: "image/png",
    size: 3,
    hash: "a".repeat(64),
  })
})

describe("<PendingHumanInputCard />", () => {
  it("renders authored fields and actions", async () => {
    render(<PendingHumanInputCard />)

    expect(await screen.findByText("Release review")).toBeInTheDocument()
    expect(screen.getByText("Complete the deployment checklist.")).toBeInTheDocument()
    expect(screen.getByLabelText(/Summary/)).toBeInTheDocument()
    expect(screen.getByLabelText("Details")).toHaveAttribute("rows")
    expect(screen.getByLabelText("Score")).toHaveAttribute("type", "number")
    expect(screen.getByLabelText(/Confirmed/)).toHaveAttribute("role", "checkbox")
    expect(screen.getByLabelText("Region")).toBeInTheDocument()
    expect(screen.getByLabelText("Security")).toBeInTheDocument()
    expect(screen.getByLabelText("Evidence")).toHaveAttribute("type", "file")
    expect(screen.getByRole("button", { name: "Approve" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Reject" })).toBeInTheDocument()
  })

  it("validates required values and numeric bounds before calling the Host", async () => {
    const user = userEvent.setup()
    render(<PendingHumanInputCard />)
    await screen.findByText("Release review")

    await user.type(screen.getByLabelText("Score"), "9")
    await user.click(screen.getByRole("button", { name: "Approve" }))

    expect(await screen.findByText("Summary is required")).toBeInTheDocument()
    expect(screen.getByText("Confirmed is required")).toBeInTheDocument()
    expect(screen.getByText("Score too large")).toBeInTheDocument()
    expect(mockCall).not.toHaveBeenCalledWith(
      "workflow_human_input_submit",
      expect.anything()
    )
  })

  it("uploads a file, submits normalized values, and removes a completed request", async () => {
    const user = userEvent.setup()
    render(<PendingHumanInputCard />)
    await screen.findByText("Release review")

    await user.type(screen.getByLabelText(/Summary/), "Ready")
    await user.type(screen.getByLabelText("Details"), "All checks passed")
    await user.type(screen.getByLabelText("Score"), "5")
    await user.click(screen.getByLabelText(/Confirmed/))
    await selectOption(screen.getByLabelText("Region"), "eu")
    await user.click(screen.getByLabelText("Security"))
    const file = new File([new Uint8Array([1, 2, 3])], "proof.png", { type: "image/png" })
    await user.upload(screen.getByLabelText("Evidence"), file)
    await waitFor(() => expect(uploadSessionAttachment).toHaveBeenCalled())

    await user.click(screen.getByRole("button", { name: "Approve" }))

    await waitFor(() =>
      expect(mockCall).toHaveBeenCalledWith("workflow_human_input_submit", {
        requestId: "hir_1",
        actionId: "approve",
        values: {
          summary: "Ready",
          details: "All checks passed",
          score: 5,
          confirmed: true,
          region: "eu",
          checks: ["security"],
          evidence: "cognia-upload:upl_1",
        },
      })
    )
    expect(uploadSessionAttachment).toHaveBeenCalledWith(
      "human-input:hir_1",
      expect.objectContaining({ name: "proof.png", mediaType: "image/png" })
    )
    expect(toastSuccess).toHaveBeenCalledWith("submittedToast")
    await waitFor(() => expect(screen.queryByText("Release review")).not.toBeInTheDocument())
  })

  it("keeps an all/quorum request visible until the Host reports completion", async () => {
    const user = userEvent.setup()
    mockCall.mockImplementation(async (name: string) =>
      name === "workflow_human_input_list"
        ? { requests: [{ ...request, fields: [] }] }
        : { ok: true, completed: false }
    )
    render(<PendingHumanInputCard />)
    await screen.findByText("Release review")
    await user.click(screen.getByRole("button", { name: "Approve" }))

    await waitFor(() => expect(toastInfo).toHaveBeenCalledWith("waitingForOthersToast"))
    expect(screen.getByText("Release review")).toBeInTheDocument()
    expect(within(screen.getByTestId("human-input-hir_1")).getByText("responded")).toBeVisible()
  })

  it("reloads for request and resolution lifecycle frames", async () => {
    render(<PendingHumanInputCard />)
    await screen.findByText("Release review")
    expect(subscriptions.has("workflow://human-input-request")).toBe(true)
    expect(subscriptions.has("workflow://human-input-resolved")).toBe(true)

    mockCall.mockResolvedValue({ requests: [] })
    subscriptions.get("workflow://human-input-resolved")?.({ requestId: "hir_1" })
    await waitFor(() => expect(screen.queryByText("Release review")).not.toBeInTheDocument())
  })

  it("keeps submission disabled until every selected field is uploaded", async () => {
    const user = userEvent.setup()
    let finish!: (result: { ref: string }) => void
    uploadSessionAttachment.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const fields = [
      { id: "a", type: "file", label: "A" },
      { id: "b", type: "file", label: "B" },
    ]
    mockCall.mockResolvedValueOnce({ requests: [{ ...request, fields }] })
    render(<PendingHumanInputCard />)
    await user.upload(await screen.findByLabelText("A"), new File(["a"], "a.txt"))
    await waitFor(() => expect(uploadSessionAttachment).toHaveBeenCalledTimes(1))
    await user.upload(screen.getByLabelText("B"), new File(["b"], "b.txt"))
    await waitFor(() => expect(uploadSessionAttachment).toHaveBeenCalledTimes(2))
    const approve = screen.getByRole("button", { name: "Approve" })
    expect(approve).toBeDisabled()
    await act(async () => finish({ ref: "ref-a" }))
    await user.click(approve)
    expect(mockCall).toHaveBeenCalledWith(
      "workflow_human_input_submit",
      expect.objectContaining({
        values: { a: "ref-a", b: "cognia-upload:upl_1" },
      })
    )
  })

  it("discards a stale response that arrives after a resolved request refresh", async () => {
    let finish!: (data: unknown) => void
    mockCall
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      .mockResolvedValueOnce({ requests: [] })
    render(<PendingHumanInputCard />)
    await waitFor(() => expect(mockCall).toHaveBeenCalledTimes(1))
    await act(async () => {
      subscriptions.get("workflow://human-input-resolved")?.({})
    })
    await act(async () => finish({ requests: [request] }))
    expect(screen.queryByText("Release review")).not.toBeInTheDocument()
  })

  it("labels a stale list and checks it again when network returns", async () => {
    mockCall.mockRejectedValueOnce(new Error("offline"))
    render(<PendingHumanInputCard />)
    expect(await screen.findByRole("alert")).toHaveTextContent("listUnavailable")
    window.dispatchEvent(new Event("online"))
    expect(await screen.findByText("Release review")).toBeVisible()
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("does not offer a second submission when the Host reports this device already answered", async () => {
    mockCall.mockResolvedValueOnce({ requests: [{ ...request, responded: true }] })
    render(<PendingHumanInputCard />)
    expect(await screen.findByText("responded")).toBeVisible()
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull()
    expect(screen.queryByLabelText(/Summary/)).toBeNull()
  })

  it("masks sensitive short text and drops the form while waiting for other responses", async () => {
    const user = userEvent.setup()
    mockCall
      .mockResolvedValueOnce({
        requests: [{ ...request, fields: [{ ...request.fields[0], sensitive: true }] }],
      })
      .mockResolvedValueOnce({ ok: true, completed: false })
    render(<PendingHumanInputCard />)
    const input = await screen.findByLabelText(/Summary/)
    expect(input).toHaveAttribute("type", "password")
    await user.type(input, "private note")
    await user.click(screen.getByRole("button", { name: "Approve" }))
    expect(await screen.findByText("responded")).toBeVisible()
    expect(screen.queryByDisplayValue("private note")).toBeNull()
  })

  it("surfaces upload and submission failures", async () => {
    const user = userEvent.setup()
    render(<PendingHumanInputCard />)
    await screen.findByText("Release review")
    uploadSessionAttachment.mockRejectedValueOnce(new Error("bad mime"))
    const file = new File([new Uint8Array([1])], "proof.png", { type: "image/png" })
    await user.upload(screen.getByLabelText("Evidence"), file)
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("uploadFailedToast"))
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled()
    await user.click(screen.getByRole("button", { name: "removeFile" }))

    mockCall.mockImplementation(async (name: string) => {
      if (name === "workflow_human_input_list") return { requests: [request] }
      throw new Error("offline")
    })
    await user.type(screen.getByLabelText(/Summary/), "Ready")
    await user.click(screen.getByLabelText(/Confirmed/))
    await user.click(screen.getByRole("button", { name: "Approve" }))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("submitFailedToast"))
  })
})

describe("the form a tapped notification was about", () => {
  const form = { ...request, fields: [] }
  const other = { ...form, id: "hir_2", title: "Older form" }

  it("comes first, marked and in view", async () => {
    mockCall.mockResolvedValue({ requests: [other, form] })
    render(<PendingHumanInputCard linkedId="hir_1" />)
    const tapped = await screen.findByTestId("human-input-hir_1")
    expect(screen.getAllByRole("listitem")[0]).toBe(tapped)
    expect(within(tapped).getByText("linked")).toBeInTheDocument()
    expect(screen.getAllByText("linked")).toHaveLength(1)
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1)
  })

  it("says so when it is no longer waiting", async () => {
    mockCall.mockResolvedValue({ requests: [] })
    const view = render(<PendingHumanInputCard linkedId="hir_1" />)
    expect(view.container).toBeEmptyDOMElement()
    expect(await screen.findByRole("status")).toHaveTextContent("linkedSettled")
    expect(screen.queryByText("0 forms waiting")).toBeNull()
  })

  it("does not call it settled before the list was read, and reads it once the Host link is up", async () => {
    mockCall.mockRejectedValue(new Error("offline"))
    const view = render(<PendingHumanInputCard linkedId="hir_1" />)
    expect(await screen.findByRole("alert")).toHaveTextContent("listUnavailable")
    expect(screen.queryByRole("status")).toBeNull()
    mockCall.mockResolvedValue({ requests: [form] })
    mockConnection = "connected"
    view.rerender(<PendingHumanInputCard linkedId="hir_1" />)
    expect(await screen.findByText("Release review")).toBeVisible()
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("leaves without a notice once it is answered here", async () => {
    let requests = [form]
    mockCall.mockImplementation(async (name: string) => {
      if (name === "workflow_human_input_list") return { requests }
      requests = []
      return { ok: true, completed: true }
    })
    const view = render(<PendingHumanInputCard linkedId="hir_1" />)
    await userEvent.setup().click(await screen.findByRole("button", { name: "Approve" }))
    await waitFor(() => expect(view.container).toBeEmptyDOMElement())
  })
})

describe("on the machine that runs the workflows", () => {
  afterEach(() => jest.restoreAllMocks())

  it.each(["local", "unavailable"])("answers its own forms (%s)", async (route) => {
    mockRoute = route
    const waiting = { ...request, responded: false, fields: request.fields.slice(0, 1) }
    jest.spyOn(localHumanInputSource, "list").mockResolvedValue([waiting])
    jest.spyOn(localHumanInputSource, "subscribe").mockReturnValue(() => {})
    const submit = jest
      .spyOn(localHumanInputSource, "submit")
      .mockResolvedValue({ ok: true, completed: true })
    const user = userEvent.setup()
    render(<PendingHumanInputCard linkedId="hir_1" />)
    await user.type(await screen.findByLabelText(/Summary/), "Ready")
    await user.click(screen.getByRole("button", { name: "Approve" }))
    await waitFor(() => expect(screen.queryByText("Release review")).not.toBeInTheDocument())
    expect(submit).toHaveBeenCalledWith({
      requestId: "hir_1",
      actionId: "approve",
      values: { summary: "Ready" },
    })
    expect(mockCall).not.toHaveBeenCalled()
  })
})
