/**
 * @jest-environment jsdom
 */
import type { ComponentProps } from "react"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import enMessages from "@/i18n/messages/en.json"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

const publishWorkflowOnHost = jest.fn()
jest.mock("@/lib/workflow/remote/host-publish", () => ({
  publishWorkflowOnHost: (...args: unknown[]) => publishWorkflowOnHost(...args),
}))
const getWorkflow = jest.fn()
jest.mock("@/lib/db/workflows", () => ({ getWorkflow: (id: string) => getWorkflow(id) }))

import { HostPublishSection } from "./host-publish-section"

const loaded = { id: "wf1", name: "Loaded", updatedAt: 1 } as VisualWorkflow
const answer = { published: { at: 9, toolName: "wf_demo" }, interface: { inputSchema: {} } }

function renderSection(props: Partial<ComponentProps<typeof HostPublishSection>> = {}) {
  const onPublicationChange = jest.fn()
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <HostPublishSection
        savedWorkflow={loaded}
        onPublicationChange={onPublicationChange}
        {...props}
      />
    </NextIntlClientProvider>
  )
  return { onPublicationChange }
}
const publish = () => fireEvent.click(screen.getByTestId("workflow-publish-button"))

beforeEach(() => jest.resetAllMocks())

describe("HostPublishSection", () => {
  it("asks the Host to publish the loaded definition under the label entered", async () => {
    publishWorkflowOnHost.mockResolvedValue({ status: "published", ...answer })
    const saveDraft = jest.fn()
    const { onPublicationChange } = renderSection({ saveDraft })
    fireEvent.change(screen.getByLabelText("Version name"), { target: { value: " Baseline " } })
    publish()
    await waitFor(() =>
      expect(onPublicationChange).toHaveBeenCalledWith(answer.published, answer.interface)
    )
    expect(publishWorkflowOnHost).toHaveBeenCalledWith(loaded, { versionName: "Baseline" })
    expect(saveDraft).not.toHaveBeenCalled()
    expect(screen.getByLabelText("Version name")).toHaveValue("")
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("saves unsaved edits first, and publishes what that save wrote", async () => {
    const written = { ...loaded, name: "Edited", updatedAt: 2 }
    publishWorkflowOnHost.mockResolvedValue({ status: "published", ...answer })
    renderSection({
      dirty: true,
      saveDraft: async () => ({ editedDuringSave: false, workflow: written }),
    })
    publish()
    await waitFor(() => expect(publishWorkflowOnHost).toHaveBeenCalledWith(written, {}))
  })

  it("publishes nothing when the editor changed while the save was writing", async () => {
    renderSection({
      dirty: true,
      saveDraft: async () => ({ editedDuringSave: true, workflow: loaded }),
    })
    publish()
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "changed while it was being saved, so nothing was published"
    )
    expect(publishWorkflowOnHost).not.toHaveBeenCalled()
  })

  it.each([
    [{ status: "host-pending" }, "They stay queued"],
    [
      { status: "refused", reason: "host_write_refused", detail: "400 bad request" },
      "did not accept the latest changes, so nothing was published: 400 bad request",
    ],
    [
      { status: "refused", reason: "workflow_not_found", detail: "not on this Host" },
      "Nothing was published: not on this Host",
    ],
    [
      { status: "published", ...answer, triggerError: "listener is down" },
      "its triggers could not be updated: listener is down",
    ],
  ])("says what came of it: %j", async (outcome, text) => {
    publishWorkflowOnHost.mockResolvedValue(outcome)
    renderSection()
    publish()
    expect(await screen.findByRole("alert")).toHaveTextContent(text)
  })

  it("shows where the problems are when the Host's publish gate refuses", async () => {
    publishWorkflowOnHost.mockResolvedValue({
      status: "refused",
      reason: "publish_blocked",
      detail: "node n1 field prompt is required",
    })
    const onPublishBlocked = jest.fn()
    renderSection({ onPublishBlocked })
    publish()
    expect(await screen.findByRole("alert")).toHaveTextContent("node n1 field prompt is required")
    expect(onPublishBlocked).toHaveBeenCalled()
  })

  it("offers the synced version when the Host's draft is another one", async () => {
    publishWorkflowOnHost.mockResolvedValue({
      status: "refused",
      reason: "draft_changed",
      detail: "x",
    })
    const latest = { ...loaded, name: "Saved on the Host" }
    getWorkflow.mockResolvedValue(latest)
    const onReload = jest.fn()
    renderSection({ onReload })
    publish()
    expect(await screen.findByTestId("workflow-publish-conflict")).toHaveTextContent(
      "nothing was published"
    )
    fireEvent.click(screen.getByText("Reload latest"))
    await waitFor(() => expect(onReload).toHaveBeenCalledWith(latest))
    expect(getWorkflow).toHaveBeenCalledWith("wf1")
    expect(screen.queryByTestId("workflow-publish-conflict")).not.toBeInTheDocument()
  })

  it.each([
    [new HostConsentRequiredError("consent", "42"), "approve this on the Host first (code 42)"],
    [new Error("offline"), "Nothing was published: offline"],
  ])("explains a call that did not go through, and can be tried again", async (error, text) => {
    publishWorkflowOnHost.mockRejectedValue(error)
    renderSection({ published: { at: 1, toolName: "wf_demo" } })
    publish()
    expect(await screen.findByRole("alert")).toHaveTextContent(text)
    expect(screen.getByRole("button", { name: "Re-publish" })).toBeEnabled()
    expect(screen.getByText("wf_demo")).toBeInTheDocument()
  })
})
