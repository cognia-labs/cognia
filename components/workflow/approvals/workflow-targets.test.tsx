import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createWorkflow } from "@/lib/db/workflows"
import * as grants from "@/lib/workflow/runtime/target-grants"
import enMessages from "@/i18n/messages/en.json"
import { usePluginStore } from "@/stores/plugin-runtime"

jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))

import { toast } from "sonner"
import { RefusedTargets, VersionTargets } from "./workflow-targets"

const { isTargetGranted, recordTarget, setTargetGranted, targetGrantId } = grants
const fixture = createDbTestFixture()

beforeAll(fixture.initialize)
beforeEach(async () => {
  await fixture.restore()
  await getDb().workflowVersions.bulkPut(
    ["v0", "v1", "v2"].map((id, i) => ({ id, workflowId: "wf", sequence: i + 1 })) as never
  )
  usePluginStore.setState({ plugins: { phones: { manifest: { name: "Phone tools" } } } as never })
})
afterEach(() => jest.restoreAllMocks())
afterAll(fixture.dispose)

const show = (ui: React.ReactElement) =>
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {ui}
    </NextIntlClientProvider>
  )
const phone = { id: "phone-1", label: "Test phone", action: "Tap the screen" }
const key = { versionId: "v1", pluginId: "phones", targetId: phone.id }
const ask = (over: Partial<grants.RecordedTarget> = {}) =>
  recordTarget({ workflowId: "wf", versionId: "v1", pluginId: "phones", target: phone, ...over })

describe("VersionTargets", () => {
  it("lets a person allow a target for this version and take it back", async () => {
    await ask()
    await ask({ versionId: "v2", target: { id: "other", label: "Another phone" } })
    show(<VersionTargets workflowId="wf" versionId="v1" />)

    const allowed = await screen.findByRole("switch", { name: "Test phone" })
    expect(allowed).not.toBeChecked()
    expect(screen.getByText("Phone tools · Tap the screen")).toBeInTheDocument()
    expect(screen.queryByText("Another phone")).not.toBeInTheDocument()

    fireEvent.click(allowed)
    await waitFor(() => expect(allowed).toBeChecked())
    expect(await isTargetGranted(key)).toBe(true)
    fireEvent.click(allowed)
    await waitFor(() => expect(allowed).not.toBeChecked())
    expect(await isTargetGranted(key)).toBe(false)
  })

  it("shows what an older version may still use, and lets a person take it back", async () => {
    await ask()
    await ask({ versionId: "v0", target: { id: "old", label: "Old phone" } })
    await ask({ versionId: "v2", target: { id: "asked", label: "Only asked for" } })
    const old = { versionId: "v0", pluginId: "phones", targetId: "old" }
    await setTargetGranted(targetGrantId(old), true)
    const { rerender } = show(<VersionTargets workflowId="wf" versionId="v1" />)

    const others = await screen.findByRole("list", { name: "Still allowed for other versions" })
    expect(within(others).getByText("Old phone")).toBeInTheDocument()
    expect(within(others).getByText(/Version 1/)).toHaveTextContent("Version 1 · Phone tools")
    expect(screen.queryByText("Only asked for")).not.toBeInTheDocument()

    // Also when no version is in production any more.
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <VersionTargets workflowId="wf" />
      </NextIntlClientProvider>
    )
    expect(screen.queryByRole("switch")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Turn off Old phone for version 1" }))
    await waitFor(() => expect(screen.queryByText("Old phone")).not.toBeInTheDocument())
    expect(await isTargetGranted(old)).toBe(false)
  })

  it("says when a run was stopped, and names a plugin that is gone by its id", async () => {
    await ask({ pluginId: "removed", refusedRunId: "r1", target: { id: "a", label: "Account" } })
    show(<VersionTargets workflowId="wf" versionId="v1" />)
    expect(await screen.findByText(/A run was stopped on/)).toBeInTheDocument()
    expect(screen.getByText("removed")).toBeInTheDocument()
  })

  it("writes the date in the app's language, not the system's", async () => {
    await ask({ refusedRunId: "r1" })
    const format = jest.spyOn(Date.prototype, "toLocaleString")
    show(<VersionTargets workflowId="wf" versionId="v1" />)
    await screen.findByText(/A run was stopped on/)
    expect(format).toHaveBeenCalledWith("en")
  })

  it("shows nothing for a version that never asked", async () => {
    await ask({ versionId: "v2" })
    const { container } = show(<VersionTargets workflowId="wf" versionId="v1" />)
    await waitFor(async () => expect(await getDb().workflowTargetGrants.count()).toBe(1))
    expect(container).toBeEmptyDOMElement()
  })

  it("says so when the answer could not be saved, and does not look allowed", async () => {
    await ask()
    const table = getDb().workflowTargetGrants
    const where = table.where.bind(table) as (index: string) => unknown
    jest.spyOn(table, "where").mockImplementation(((index: string) => {
      if (index === "id") throw new Error("disk full")
      return where(index)
    }) as never)
    show(<VersionTargets workflowId="wf" versionId="v1" />)
    fireEvent.click(await screen.findByRole("switch", { name: "Test phone" }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("The answer could not be saved", {
        description: "disk full",
      })
    )
    expect(screen.getByRole("switch", { name: "Test phone" })).not.toBeChecked()
  })
})

describe("RefusedTargets", () => {
  it("offers the target of a stopped run, for the version that asked", async () => {
    const workflow = await createWorkflow({ name: "Nightly check" })
    await ask({ workflowId: workflow.id, refusedRunId: "run-7" })
    await ask({ versionId: "v0", target: { id: "asked-only", label: "Asked by a person's run" } })
    show(<RefusedTargets />)

    const section = await screen.findByRole("region", { name: "Runs that had nobody to ask" })
    expect(within(section).getByText("Test phone")).toBeInTheDocument()
    // Allowing it does nothing for the version in production, so it says so.
    expect(within(section).getByText(/Nightly check/)).toHaveTextContent(
      "Nightly check · Version 2, not in production · Phone tools"
    )
    expect(within(section).queryByText("Asked by a person's run")).not.toBeInTheDocument()
    expect(within(section).getByRole("link", { name: "Open run" })).toHaveAttribute(
      "href",
      expect.stringContaining("run-7")
    )

    fireEvent.click(within(section).getByRole("button", { name: "Allow for this version" }))
    await waitFor(() => expect(section).not.toBeInTheDocument())
    expect(await isTargetGranted(key)).toBe(true)
  })

  it("stops offering a target that a person keeps blocked", async () => {
    await ask({ refusedRunId: "run-7" })
    await setTargetGranted(targetGrantId({ ...key, targetId: "none" }), true)
    show(<RefusedTargets />)
    // The workflow is gone from the library: its id stands for its name.
    expect(await screen.findByText(/^wf ·/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Keep blocked" }))
    await waitFor(() => expect(screen.queryByText("Test phone")).not.toBeInTheDocument())
    expect(await isTargetGranted(key)).toBe(false)
  })
})
