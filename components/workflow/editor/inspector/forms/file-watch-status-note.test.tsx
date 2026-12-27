/**
 * @jest-environment jsdom
 */
import { act, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import enMessages from "@/i18n/messages/en.json"
import { createEditorStore } from "@/lib/workflow/editor/store"
import { nodeCatalogEntry } from "@/lib/workflow/nodes/catalog"
import {
  recordFileWatchStatus,
  recordTriggerRegistration,
  resetWorkflowTriggerHealthForTest,
} from "@/lib/workflow/runtime/trigger-registration-health"
import type { FileWatchProblemCode } from "@/lib/workflow/runtime/tauri-bridge"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
} from "@cognia/plugin-contract/types/workflow/visual"
import { NodeConfigForm } from "../node-config-registry"
import { InspectorExpressionProvider } from "./shared/inspector-context"

beforeEach(resetWorkflowTriggerHealthForTest)

function renderForm() {
  const workflow = {
    id: "wf",
    name: "watch",
    nodes: [
      {
        id: "n1",
        type: "trigger.file.watch",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "watch", params: { root: "/repo" } },
      },
    ],
    edges: [],
    settings: DEFAULT_WORKFLOW_SETTINGS,
  } as unknown as VisualWorkflow
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <InspectorExpressionProvider store={createEditorStore(workflow)} currentNodeId="n1">
        <NodeConfigForm
          entry={nodeCatalogEntry("trigger.file.watch")}
          params={{ root: "/repo" }}
          onChange={jest.fn()}
        />
      </InspectorExpressionProvider>
    </NextIntlClientProvider>
  )
}

const watch = { workflowId: "wf", triggerId: "n1" }

it("says why a directory is not watched", () => {
  renderForm()
  const note = screen.getByRole("status")
  expect(note).toHaveTextContent(/Nothing is watched here yet/)
  act(() => recordTriggerRegistration({ ...watch, status: "failed", error: "no such directory" }))
  expect(note).toHaveTextContent("The directory is not watched: no such directory")
  act(() => recordTriggerRegistration({ ...watch, status: "paired-host" }))
  expect(note).toHaveTextContent(/Host you are paired with/)
  act(() => recordTriggerRegistration({ ...watch, status: "unhosted" }))
  expect(note).toHaveTextContent(/No Host runs this workflow/)
})

it("follows what the watch says about itself, and only this one", () => {
  renderForm()
  const note = screen.getByRole("status")
  act(() => recordFileWatchStatus({ ...watch, workflowId: "copy", root: "/elsewhere" }))
  expect(note).not.toHaveTextContent("/elsewhere")
  act(() => recordFileWatchStatus({ ...watch, root: "/private/repo", runId: "r1" }))
  expect(note).toHaveTextContent("Watches /private/repo")
  expect(note).toHaveTextContent(/Waits for the run it started/)
  act(() =>
    recordFileWatchStatus({
      ...watch,
      root: "/private/repo",
      problem: { code: "unreadable", detail: "secret/", since: 1 },
    })
  )
  expect(note).toHaveTextContent(/Some folders could not be read/)
  expect(note).toHaveTextContent("secret/")
  expect(note).not.toHaveTextContent(/Waits for the run/)
})

it("has words for every problem a watch can have", () => {
  renderForm()
  const codes: Record<FileWatchProblemCode, RegExp> = {
    "watch-failed": /stopped watching/,
    "root-missing": /gone or cannot be opened/,
    "events-lost": /being compared/,
    "too-many-files": /50,000/,
    unreadable: /could not be read/,
    "deletions-unknown": /not known/,
    "not-taken": /offered again/,
    "listing-failed": /could not be saved/,
  }
  for (const [code, words] of Object.entries(codes)) {
    act(() =>
      recordFileWatchStatus({
        ...watch,
        root: "/repo",
        problem: { code: code as FileWatchProblemCode, since: 1 },
      })
    )
    expect(screen.getByRole("status")).toHaveTextContent(words)
  }
})
