/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { useState, type ComponentProps } from "react"
import * as promotion from "@/lib/workflow/publish/promotion-preflight"
import { loadPort } from "@/lib/modules/ports"
import zhMessages from "@/i18n/messages/zh-CN.json"
import enMessages from "@/i18n/messages/en.json"
import type {
  VisualWorkflow,
  WorkflowPublication,
} from "@cognia/plugin-contract/types/workflow/visual"

jest.mock("@/lib/workflow/publish/promotion-preflight", () => ({
  ...jest.requireActual("@/lib/workflow/publish/promotion-preflight"),
  evaluateWorkflowPromotionPreflight: jest.fn(),
}))

jest.mock("dexie-react-hooks", () => {
  const React = jest.requireActual<typeof import("react")>("react")
  const { act } =
    jest.requireActual<typeof import("@testing-library/react")>("@testing-library/react")
  return {
    useLiveQuery: <T,>(query: () => Promise<T>, dependencies: unknown[]) => {
      const [value, setValue] = React.useState<T>()
      React.useEffect(() => {
        let active = true
        void query().then((next) => {
          if (active) act(() => setValue(next))
        })
        return () => {
          active = false
        }
        // The production hook uses the caller-supplied dependency list.
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, dependencies)
      return value
    },
  }
})

const publishWorkflow = jest.fn()
const publishWorkflowToStaging = jest.fn()
const registerDeployedTriggers = jest.fn()
const unpublishWorkflow = jest.fn()
const rollbackWorkflow = jest.fn()
const promoteWorkflowVersion = jest.fn()
const getWorkflowDeployment = jest.fn()
/** Every version of the workflow, oldest first. */
const listWorkflowVersions = jest.fn()
const pages = jest.fn()
const getWorkflowVersionDetails = jest.fn()
const restoreWorkflowVersionToDraft = jest.fn()
const exportWorkflowVersion = jest.fn()
const deleteWorkflowVersion = jest.fn()
jest.mock("@/lib/workflow/publish/publish-workflow", () => ({
  publishWorkflow: (...a: unknown[]) => publishWorkflow(...a),
  publishWorkflowToStaging: (...a: unknown[]) => publishWorkflowToStaging(...a),
  registerDeployedTriggers: (...a: unknown[]) => registerDeployedTriggers(...a),
  unpublishWorkflow: (...a: unknown[]) => unpublishWorkflow(...a),
  rollbackWorkflow: (...a: unknown[]) => rollbackWorkflow(...a),
  promoteWorkflowVersion: (...a: unknown[]) => promoteWorkflowVersion(...a),
}))
jest.mock("@/lib/db/workflow-deployments", () => ({
  getWorkflowDeployment: (...a: unknown[]) => getWorkflowDeployment(...a),
  getWorkflowVersion: async (id: string) =>
    (await listWorkflowVersions()).find((version: { id: string }) => version.id === id),
  listWorkflowVersionPage: async (_id: string, page: { limit: number; text?: string }) => {
    pages(page)
    const all = [...(await listWorkflowVersions())].reverse()
    const found = all.filter((version) =>
      (version.versionName ?? "").toLowerCase().includes((page.text ?? "").toLowerCase())
    )
    return {
      versions: found.slice(0, page.limit),
      more: found.length > page.limit,
      total: all.length,
    }
  },
}))
jest.mock("@/lib/workflow/versioning/version-workbench", () => ({
  getWorkflowVersionDetails: (...a: unknown[]) => getWorkflowVersionDetails(...a),
  restoreWorkflowVersionToDraft: (...a: unknown[]) => restoreWorkflowVersionToDraft(...a),
  exportWorkflowVersion: (...a: unknown[]) => exportWorkflowVersion(...a),
  deleteWorkflowVersion: (...a: unknown[]) => deleteWorkflowVersion(...a),
}))

let writeAuthority: "local" | "host" = "local"
jest.mock("@/components/workflow/approvals/workflow-targets", () => ({
  VersionTargets: ({ versionId }: { versionId: string }) => (
    <div data-testid="version-targets">{versionId}</div>
  ),
}))
jest.mock("@/lib/workflow/remote/write-authority", () => ({
  workflowWriteAuthority: () => writeAuthority,
}))

import { WorkflowPublicationChangedError } from "@/lib/workflow/publish/publication-lifecycle"
import { WorkflowSaveConflictError } from "@/lib/workflow/publish/save-conflict-error"
import { WorkflowPublishSection } from "./workflow-publish-section"
import { WorkflowPublishBlockedError } from "@/lib/workflow/publish/publish-validation"

function wrap(ui: React.ReactElement) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {ui}
    </NextIntlClientProvider>
  )
}

const saved = (updatedAt: number) => ({ id: "wf1", updatedAt }) as VisualWorkflow

function PublishSection(
  props: Omit<ComponentProps<typeof WorkflowPublishSection>, "savedWorkflow">
) {
  return <WorkflowPublishSection savedWorkflow={saved(1)} {...props} />
}

function ControlledPublishSection({
  initialPublished,
}: {
  initialPublished?: WorkflowPublication
}) {
  const [published, setPublished] = useState(initialPublished)
  return (
    <PublishSection workflowId="wf1" published={published} onPublicationChange={setPublished} />
  )
}

beforeEach(() => {
  writeAuthority = "local"
  publishWorkflow.mockReset()
  publishWorkflowToStaging.mockReset()
  registerDeployedTriggers.mockReset()
  unpublishWorkflow.mockReset()
  rollbackWorkflow.mockReset()
  promoteWorkflowVersion.mockReset()
  getWorkflowDeployment.mockResolvedValue(undefined)
  listWorkflowVersions.mockResolvedValue([])
  getWorkflowVersionDetails.mockReset()
  restoreWorkflowVersionToDraft.mockReset()
  exportWorkflowVersion.mockReset()
  deleteWorkflowVersion.mockReset()
})

describe("WorkflowPublishSection", () => {
  it("publishes and shows the resulting tool name", async () => {
    publishWorkflow.mockResolvedValue({
      toolName: "wf_demo",
      workflowInterface: {},
      created: true,
      skillId: "s1",
    })
    wrap(<ControlledPublishSection />)
    fireEvent.click(screen.getByTestId("workflow-publish-button"))
    await waitFor(() => expect(screen.getByText("wf_demo")).toBeInTheDocument())
    expect(publishWorkflow).toHaveBeenCalledWith("wf1", expect.any(Number), {})
  })

  it("shows the published state up front and can unpublish", async () => {
    unpublishWorkflow.mockResolvedValue({})
    wrap(<ControlledPublishSection initialPublished={{ at: 1, toolName: "wf_demo" }} />)
    expect(screen.getByText("wf_demo")).toBeInTheDocument()
    fireEvent.click(screen.getByText("Unpublish"))
    await waitFor(() =>
      expect(unpublishWorkflow).toHaveBeenCalledWith("wf1", { productionRevision: 0 })
    )
    await waitFor(() => expect(screen.getByTestId("workflow-publish-button")).toBeInTheDocument())
  })

  it("surfaces a publish error", async () => {
    publishWorkflow.mockRejectedValue(new Error("workflow not found"))
    wrap(<PublishSection workflowId="wf1" onPublicationChange={() => undefined} />)
    fireEvent.click(screen.getByTestId("workflow-publish-button"))
    await waitFor(() => expect(screen.getByText("workflow not found")).toBeInTheDocument())
  })

  it("surfaces an unpublish error (non-Error rejection)", async () => {
    unpublishWorkflow.mockRejectedValue("boom")
    wrap(
      <PublishSection
        workflowId="wf1"
        published={{ at: 1, toolName: "wf_demo" }}
        onPublicationChange={() => undefined}
      />
    )
    fireEvent.click(screen.getByText("Unpublish"))
    await waitFor(() => expect(screen.getByText("boom")).toBeInTheDocument())
  })

  it("re-publishes from the published state", async () => {
    publishWorkflow.mockResolvedValue({
      toolName: "wf_demo2",
      workflowInterface: {},
      created: false,
      skillId: "s1",
    })
    wrap(<ControlledPublishSection initialPublished={{ at: 1, toolName: "wf_demo" }} />)
    fireEvent.click(screen.getByText("Re-publish"))
    await waitFor(() => expect(screen.getByText("wf_demo2")).toBeInTheDocument())
  })

  it("publishes immutable version metadata", async () => {
    publishWorkflow.mockResolvedValue({
      toolName: "wf_demo",
      workflowInterface: {},
      created: true,
      skillId: "s1",
    })
    wrap(<ControlledPublishSection />)
    fireEvent.change(screen.getByLabelText("Version name"), {
      target: { value: "August baseline" },
    })
    fireEvent.change(screen.getByLabelText("Release notes"), {
      target: { value: "Reviewed answer path" },
    })
    fireEvent.click(screen.getByTestId("workflow-publish-button"))

    await waitFor(() =>
      expect(publishWorkflow).toHaveBeenCalledWith("wf1", expect.any(Number), {
        versionName: "August baseline",
        releaseNotes: "Reviewed answer path",
      })
    )
  })

  it("follows publication prop changes instead of retaining stale local state", () => {
    const view = wrap(
      <PublishSection
        workflowId="wf1"
        published={{ at: 1, toolName: "wf_demo" }}
        onPublicationChange={() => undefined}
      />
    )
    expect(screen.getByText("wf_demo")).toBeInTheDocument()

    view.rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <PublishSection workflowId="wf1" onPublicationChange={() => undefined} />
      </NextIntlClientProvider>
    )

    expect(screen.getByTestId("workflow-publish-button")).toBeInTheDocument()
    expect(screen.queryByText("wf_demo")).not.toBeInTheDocument()
  })

  it("shows production revision history and rolls back through the existing API", async () => {
    getWorkflowDeployment.mockResolvedValue({
      id: "deployment_1",
      workflowId: "wf1",
      versionId: "version_2",
      previousVersionIds: ["version_1"],
      revision: 4,
      status: "active",
    })
    listWorkflowVersions.mockResolvedValue([
      { id: "version_1", workflowId: "wf1", sequence: 1, createdAt: 1 },
      { id: "version_2", workflowId: "wf1", sequence: 2, createdAt: 2 },
    ])
    rollbackWorkflow.mockResolvedValue({
      toolName: "wf_demo",
      workflowInterface: {},
      versionId: "version_1",
      deploymentId: "deployment_1",
      deploymentRevision: 5,
    })

    wrap(<ControlledPublishSection initialPublished={{ at: 1, toolName: "wf_demo" }} />)
    expect(await screen.findByTestId("deployment-summary")).toHaveTextContent(
      "Production v2 · revision 4 · active"
    )
    // What runs nobody watches may act on is set for the version in production.
    expect(screen.getByTestId("version-targets")).toHaveTextContent("version_2")
    fireEvent.click(screen.getByText("Roll back"))
    await waitFor(() =>
      expect(rollbackWorkflow).toHaveBeenCalledWith("wf1", "version_1", expect.any(Number), {
        productionRevision: 4,
      })
    )
  })

  it("promotes a version that never was in production, held to the gate on screen (WF45–WF47)", async () => {
    getWorkflowDeployment.mockImplementation(async (_id: string, environment: string) =>
      environment === "production"
        ? { id: "d", workflowId: "wf1", versionId: "version_2", revision: 4, status: "active" }
        : undefined
    )
    listWorkflowVersions.mockResolvedValue([
      { id: "version_1", workflowId: "wf1", sequence: 1, createdAt: 1 },
      { id: "version_2", workflowId: "wf1", sequence: 2, createdAt: 2 },
    ])
    promoteWorkflowVersion.mockResolvedValue({ toolName: "wf_demo", workflowInterface: {} })
    const saveDraft = jest.fn(async () => ({ editedDuringSave: false, workflow: saved(9) }))
    wrap(
      <PublishSection
        workflowId="wf1"
        published={{ at: 1, toolName: "wf_demo" }}
        dirty
        savedAt={3}
        saveDraft={saveDraft}
        promotionGate={{ requireCredentialsReady: true }}
        onPublicationChange={() => undefined}
      />
    )
    expect(screen.queryByText("Roll back")).not.toBeInTheDocument()
    fireEvent.click(await screen.findByText("Publish this version"))
    await waitFor(() =>
      expect(promoteWorkflowVersion).toHaveBeenCalledWith("wf1", expect.any(Number), {
        versionId: "version_1",
        productionRevision: 4,
        expectedUpdatedAt: 9,
      })
    )
    expect(rollbackWorkflow).not.toHaveBeenCalled()
  })

  it("promotes the staging version it shows, and says when that is another one now (W06)", async () => {
    getWorkflowDeployment.mockImplementation(async (_id: string, environment: string) =>
      environment === "staging"
        ? { id: "s", workflowId: "wf1", versionId: "version_2", revision: 1, status: "active" }
        : undefined
    )
    promoteWorkflowVersion.mockRejectedValue(new WorkflowPublicationChangedError("wf1"))
    wrap(<PublishSection workflowId="wf1" onPublicationChange={() => undefined} />)
    fireEvent.click(await screen.findByTestId("workflow-promote-staging-button"))
    expect(await screen.findByText(/changed meanwhile, so nothing was done/)).toBeInTheDocument()
    expect(promoteWorkflowVersion).toHaveBeenCalledWith("wf1", expect.any(Number), {
      stagingVersionId: "version_2",
      productionRevision: 0,
    })
  })

  it("reads a long history a page at a time (W44)", async () => {
    listWorkflowVersions.mockResolvedValue(
      Array.from({ length: 25 }, (_, index) => ({
        id: `version_${index + 1}`,
        workflowId: "wf1",
        sequence: index + 1,
        createdAt: 1,
        versionName: `Release ${index + 1}`,
      }))
    )
    wrap(<PublishSection workflowId="wf1" onPublicationChange={() => undefined} />)
    expect(await screen.findByText("Release 25")).toBeInTheDocument()
    expect(screen.queryByText("Release 5")).not.toBeInTheDocument()
    fireEvent.click(screen.getByText("Show older versions"))
    expect(await screen.findByText("Release 1")).toBeInTheDocument()
    expect(screen.queryByText("Show older versions")).not.toBeInTheDocument()
    expect(pages.mock.calls[0]![0]).toMatchObject({ limit: 20 })
  })

  it("filters versions, shows immutable details, and restores the selected draft", async () => {
    const restored = {
      id: "wf1",
      name: "Restored",
      nodes: [],
      edges: [],
      settings: {},
      createdAt: 1,
      updatedAt: 2,
    }
    listWorkflowVersions.mockResolvedValue([
      {
        id: "version_1",
        workflowId: "wf1",
        sequence: 1,
        createdAt: 1,
        versionName: "Stable baseline",
      },
      {
        id: "version_2",
        workflowId: "wf1",
        sequence: 2,
        createdAt: 2,
        versionName: "Experiment",
      },
    ])
    getWorkflowVersionDetails.mockResolvedValue({
      version: {
        id: "version_1",
        workflowId: "wf1",
        sequence: 1,
        createdAt: 1,
        versionName: "Stable baseline",
        releaseNotes: "Approved",
        digest: "wfv1:abc",
        definition: { nodes: [] },
        dependencyManifest: { workflows: [] },
        configDefinition: { secretRefs: [] },
      },
      references: {},
      currentEnvironments: [],
      deletable: true,
      deleteBlockers: [],
    })
    restoreWorkflowVersionToDraft.mockResolvedValue(restored)
    const onDraftRestored = jest.fn()
    wrap(
      <PublishSection
        workflowId="wf1"
        published={{ at: 1, toolName: "wf_demo" }}
        onPublicationChange={() => undefined}
        onDraftRestored={onDraftRestored}
      />
    )

    expect(await screen.findByText("Stable baseline")).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText("Filter versions"), {
      target: { value: "stable" },
    })
    await waitFor(() => expect(screen.queryByText("Experiment")).not.toBeInTheDocument())
    fireEvent.click(screen.getByText("Details"))
    expect(await screen.findByTestId("version-details")).toHaveTextContent("Approved")
    fireEvent.click(screen.getByText("Restore to draft"))
    fireEvent.click(await screen.findByTestId("workflow-confirm-restore-draft"))
    await waitFor(() => expect(onDraftRestored).toHaveBeenCalledWith(restored))
  })
  it("saves unsaved edits before publishing the saved graph", async () => {
    const order: string[] = []
    const saveDraft = jest.fn(async () => {
      order.push("save")
      return { editedDuringSave: false, workflow: saved(2) }
    })
    publishWorkflow.mockImplementation(async () => {
      order.push("publish")
      return { toolName: "wf_demo", workflowInterface: {}, created: true, skillId: "s1" }
    })
    wrap(
      <PublishSection
        workflowId="wf1"
        dirty
        saveDraft={saveDraft}
        onPublicationChange={() => undefined}
      />
    )
    fireEvent.click(screen.getByTestId("workflow-publish-button"))
    await waitFor(() => expect(order).toEqual(["save", "publish"]))
  })

  it("names the revision on screen, the one just saved when it had edits", async () => {
    publishWorkflow.mockResolvedValue({ toolName: "wf_demo", workflowInterface: {} })
    const section = (dirty: boolean) => (
      <PublishSection
        workflowId="wf1"
        dirty={dirty}
        savedAt={7}
        saveDraft={async () => ({ editedDuringSave: false, workflow: saved(9) })}
        onPublicationChange={() => undefined}
      />
    )
    const { unmount } = wrap(section(false))
    fireEvent.click(screen.getByTestId("workflow-publish-button"))
    await waitFor(() =>
      expect(publishWorkflow).toHaveBeenLastCalledWith("wf1", expect.any(Number), {
        expectedUpdatedAt: 7,
      })
    )
    unmount()

    wrap(section(true))
    fireEvent.click(screen.getByTestId("workflow-publish-button"))
    await waitFor(() =>
      expect(publishWorkflow).toHaveBeenLastCalledWith("wf1", expect.any(Number), {
        expectedUpdatedAt: 9,
      })
    )
    fireEvent.click(screen.getByTestId("workflow-publish-staging-button"))
    await waitFor(() =>
      expect(publishWorkflowToStaging).toHaveBeenCalledWith("wf1", expect.any(Number), {
        expectedUpdatedAt: 9,
      })
    )
  })

  it("offers the latest version when the workflow was saved somewhere else", async () => {
    const latest = { id: "wf1", name: "Saved elsewhere" } as VisualWorkflow
    publishWorkflow.mockRejectedValue(new WorkflowSaveConflictError("wf1", 7, 8, latest))
    const onReload = jest.fn(async () => undefined)
    wrap(
      <PublishSection
        workflowId="wf1"
        savedAt={7}
        onReload={onReload}
        onPublicationChange={() => undefined}
      />
    )
    fireEvent.click(screen.getByTestId("workflow-publish-button"))
    expect(await screen.findByTestId("workflow-publish-conflict")).toHaveTextContent(
      "nothing was changed"
    )
    fireEvent.click(screen.getByText("Reload latest"))
    await waitFor(() =>
      expect(screen.queryByTestId("workflow-publish-conflict")).not.toBeInTheDocument()
    )
    expect(onReload).toHaveBeenCalledTimes(1)
  })

  it("keeps the publication and retries only the triggers that could not be registered", async () => {
    publishWorkflow.mockResolvedValue({
      toolName: "wf_demo",
      workflowInterface: {},
      triggerRegistration: { ok: false, error: "listener is down" },
    })
    registerDeployedTriggers.mockResolvedValue({ ok: true })
    wrap(<ControlledPublishSection />)
    fireEvent.click(screen.getByTestId("workflow-publish-button"))
    expect(await screen.findByTestId("workflow-publish-triggers-failed")).toHaveTextContent(
      "listener is down"
    )
    expect(screen.getByText("wf_demo")).toBeInTheDocument()

    fireEvent.click(screen.getByText("Update triggers again"))
    await waitFor(() =>
      expect(screen.queryByTestId("workflow-publish-triggers-failed")).not.toBeInTheDocument()
    )
    expect(registerDeployedTriggers).toHaveBeenCalledWith("wf1")
    expect(publishWorkflow).toHaveBeenCalledTimes(1)
  })

  it("publishes through the paired Host that owns the workflow", () => {
    writeAuthority = "host"
    wrap(<ControlledPublishSection initialPublished={{ at: 1, toolName: "wf_demo" }} />)
    expect(screen.getByTestId("workflow-publish-on-host")).toHaveTextContent("wf_demo")
    expect(screen.getByRole("button", { name: "Re-publish" })).toBeInTheDocument()
    expect(screen.queryByText("Unpublish")).not.toBeInTheDocument()
  })

  it("publishes nothing when the editor changed while the save was writing", async () => {
    const saveDraft = jest.fn(async () => ({ editedDuringSave: true, workflow: saved(2) }))
    wrap(
      <PublishSection
        workflowId="wf1"
        dirty
        saveDraft={saveDraft}
        onPublicationChange={() => undefined}
      />
    )
    fireEvent.click(screen.getByTestId("workflow-publish-button"))
    expect(
      await screen.findByText(
        "The workflow changed while it was being saved, so nothing was published. Save again, then publish."
      )
    ).toBeInTheDocument()
    expect(publishWorkflow).not.toHaveBeenCalled()
  })

  it("does not save a clean editor before publishing", async () => {
    const saveDraft = jest.fn(async () => ({ editedDuringSave: false, workflow: saved(2) }))
    publishWorkflow.mockResolvedValue({
      toolName: "wf_demo",
      workflowInterface: {},
      created: true,
      skillId: "s1",
    })
    wrap(
      <PublishSection
        workflowId="wf1"
        saveDraft={saveDraft}
        onPublicationChange={() => undefined}
      />
    )
    fireEvent.click(screen.getByTestId("workflow-publish-button"))
    await waitFor(() => expect(publishWorkflow).toHaveBeenCalled())
    expect(saveDraft).not.toHaveBeenCalled()
  })

  it("explains a publish-gate refusal and asks the host to show the problems", async () => {
    publishWorkflow.mockRejectedValue(
      new WorkflowPublishBlockedError("wf1", [
        { code: "nodeParam", nodeId: "n1", field: "userPrompt", message: "x" },
        { code: "credentialMissing", nodeId: "n2", message: "y" },
      ])
    )
    const onPublishBlocked = jest.fn()
    wrap(
      <PublishSection
        workflowId="wf1"
        onPublicationChange={() => undefined}
        onPublishBlocked={onPublishBlocked}
      />
    )
    fireEvent.click(screen.getByTestId("workflow-publish-button"))
    expect(
      await screen.findByText(
        "Publishing is blocked by 2 problems in this workflow. Fix them in the Problems panel, then publish again."
      )
    ).toBeInTheDocument()
    expect(onPublishBlocked).toHaveBeenCalledTimes(1)
  })

  it("keeps version history, export and restore available after unpublishing", async () => {
    // Unpublished: the deployment row is disabled but still names the last version.
    getWorkflowDeployment.mockResolvedValue({
      id: "deployment_1",
      workflowId: "wf1",
      versionId: "version_1",
      revision: 5,
      status: "disabled",
    })
    listWorkflowVersions.mockResolvedValue([
      { id: "version_1", workflowId: "wf1", sequence: 1, createdAt: 1, versionName: "Baseline" },
    ])
    restoreWorkflowVersionToDraft.mockResolvedValue({ id: "wf1" })
    exportWorkflowVersion.mockResolvedValue({ kind: "bundle" })
    rollbackWorkflow.mockResolvedValue({
      toolName: "wf_demo",
      workflowInterface: {},
      versionId: "version_1",
      deploymentId: "deployment_1",
      deploymentRevision: 6,
    })
    const createObjectURL = jest.fn(() => "blob:x")
    const revokeObjectURL = jest.fn()
    Object.assign(URL, { createObjectURL, revokeObjectURL })
    const onDraftRestored = jest.fn()
    wrap(
      <PublishSection
        workflowId="wf1"
        onPublicationChange={() => undefined}
        onDraftRestored={onDraftRestored}
      />
    )

    expect(await screen.findByTestId("workflow-version-history")).toBeInTheDocument()
    expect(screen.getByTestId("workflow-not-published")).toBeInTheDocument()
    expect(screen.getByText("Baseline")).toBeInTheDocument()
    // A disabled deployment has no current version.
    expect(screen.queryByText("Current")).not.toBeInTheDocument()

    fireEvent.click(screen.getByText("Export"))
    await waitFor(() => expect(exportWorkflowVersion).toHaveBeenCalledWith("wf1", "version_1"))
    fireEvent.click(screen.getByText("Restore to draft"))
    fireEvent.click(await screen.findByTestId("workflow-confirm-restore-draft"))
    await waitFor(() => expect(onDraftRestored).toHaveBeenCalledWith({ id: "wf1" }))

    // Putting it back into production is its own, explicitly named action.
    fireEvent.click(screen.getByText("Publish this version"))
    await waitFor(() =>
      expect(rollbackWorkflow).toHaveBeenCalledWith("wf1", "version_1", expect.any(Number), {
        productionRevision: 5,
      })
    )
  })

  it("warns about unsaved changes before restoring a historical version and aborts on cancel (ADV-13)", async () => {
    listWorkflowVersions.mockResolvedValue([
      { id: "version_1", workflowId: "wf1", sequence: 1, createdAt: 1, versionName: "v1-safe" },
    ])
    const onDraftRestored = jest.fn()
    wrap(
      <PublishSection
        workflowId="wf1"
        dirty
        onPublicationChange={() => undefined}
        onDraftRestored={onDraftRestored}
      />
    )
    expect(await screen.findByText("v1-safe")).toBeInTheDocument()
    fireEvent.click(screen.getByText("Restore to draft"))
    expect(await screen.findByText(/unsaved changes/i)).toBeInTheDocument()
    fireEvent.click(screen.getByText("Cancel"))
    expect(restoreWorkflowVersionToDraft).not.toHaveBeenCalled()
    expect(onDraftRestored).not.toHaveBeenCalled()
  })
})

jest.mock("@/components/eval/run-config-dialog", () => ({
  RunConfigDialog: ({
    pinnedWorkflow,
    datasetId,
  }: {
    pinnedWorkflow: { workflowId: string; versionId: string; split?: string }
    datasetId: string
  }) => (
    <div>
      {[datasetId, pinnedWorkflow.workflowId, pinnedWorkflow.versionId, pinnedWorkflow.split]
        .filter(Boolean)
        .join("/")}
    </div>
  ),
}))

it("starts an evaluation bound to the current staging version and policy dataset", async () => {
  const provider = await loadPort("workflow-evaluation")
  expect(provider).not.toBeNull()
  const load = jest.spyOn(provider!, "loadDialog")
  getWorkflowDeployment.mockResolvedValue({
    id: "staged",
    workflowId: "wf1",
    versionId: "v1",
    status: "active",
    revision: 1,
  })
  wrap(
    <PublishSection
      workflowId="wf1"
      onPublicationChange={jest.fn()}
      promotionGate={{ requireEval: true, evalDatasetId: "data", evalSplit: "test" }}
    />
  )
  try {
    expect(load).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole("button", { name: /Evaluate staging version/i }))
    expect(await screen.findByText("data/wf1/v1/test")).toBeInTheDocument()
    expect(load).toHaveBeenCalledTimes(1)
  } finally {
    load.mockRestore()
  }
})

it("renders translated recovery instructions for an interrupted evaluation import", async () => {
  getWorkflowDeployment.mockResolvedValue({ versionId: "v1", status: "active" })
  listWorkflowVersions.mockResolvedValue([{ id: "v1", sequence: 1, definition: { settings: {} } }])
  const reason =
    "Incomplete import. Re-import the same source with the same mapping and rerun Eval before release."
  const preflight = jest.mocked(promotion.evaluateWorkflowPromotionPreflight).mockResolvedValue({
    workflowId: "wf1",
    targetEnvironment: "production",
    ok: false,
    evaluatedAt: 1,
    blockingReasons: [reason],
    checks: {
      graph: { status: "pass", problems: [] },
      eval: { status: "fail", required: true, failures: [reason] },
      host: { status: "skipped", required: false, mode: "auto", availableHosts: [] },
      credentials: { status: "skipped", required: false, checkedRefIds: [], missingRefIds: [] },
    },
  })
  // The shared Jest translator reads the English bundle regardless of provider locale.
  const translation = jest.replaceProperty(
    enMessages.evalRepair,
    "workflow",
    zhMessages.evalRepair.workflow
  )
  try {
    wrap(<PublishSection workflowId="wf1" onPublicationChange={jest.fn()} />)
    expect(await screen.findByText(/导入尚未完成/)).toBeInTheDocument()
    expect(screen.queryByText(reason)).not.toBeInTheDocument()
  } finally {
    translation.restore()
    preflight.mockReset()
  }
})
