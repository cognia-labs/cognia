/**
 * @jest-environment jsdom
 */
import "@testing-library/jest-dom"
import { useState } from "react"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {
  WORKFLOW_NODE_KINDS,
  type WorkflowNodeKind,
} from "@cognia/plugin-contract/types/workflow/visual"
import { __resetPluginI18nForTesting, registerPluginI18n } from "@/lib/i18n/plugin-i18n-registry"
import { nodeCatalogEntry } from "@/lib/workflow/nodes/catalog"
import {
  NodeConfigForm,
  hasDedicatedConfig,
  hasDedicatedConfigForEntry,
  type NodeConfigFormProps,
} from "./node-config-registry"

// Kinds that intentionally fall back to the raw-JSON editor (no dedicated form).
// Keep this list tight — adding a kind here must be a deliberate decision.
const INTENTIONAL_FALLBACKS = new Set<WorkflowNodeKind>([
  // The kinds below are synthesizer-emitted. They are `hidden` in the catalog
  // so the palette never offers them, and they are built by the synthesizer at
  // run time and validated by their executors:
  //   • the six `pattern.*` kinds — ultracode orchestration nodes emitted by
  //     `synthesize-ultracode.ts` (ADR-0022 addendum).
  //   • `action.team.task.review` — one-per-task blocking lead review, emitted
  //     by `synthesize-workflow.ts` when `taskReview.enabled` (ADR-0071).
  //
  // `action.plan.step.dispatch` is deliberately NOT here any more:
  // `/plan to-workflow` writes a durable workflow made of those nodes and
  // hands it to the author, so one of them WILL be selected in the inspector.
  "action.team.task.review",
  "pattern.multi-modal-sweep",
  "pattern.loop-until-dry",
  "pattern.adversarial-verify",
  "pattern.judge-panel",
  "pattern.completeness-critic",
  "pattern.synthesize",
])

const DESKTOP_KINDS: WorkflowNodeKind[] = [
  "action.desktop.listApps",
  "action.desktop.getAppState",
  "action.desktop.queryElements",
  "action.desktop.expandElement",
  "action.desktop.performAction",
]

const NEWLY_WIRED: WorkflowNodeKind[] = [
  "trigger.integration.event",
  "trigger.team",
  "action.team.task.dispatch",
  "trigger.desktop.event",
  "ai.browserModel",
  "action.issue.create",
  "action.issue.get",
  "action.issue.list",
  "action.issue.update",
  "action.issue.assign",
  "action.issue.comment",
  "action.issue.label",
  "trigger.issue.event",
  "action.plan.create",
  "action.plan.get",
  "action.plan.list",
  "action.plan.events",
  "action.plan.updateDraft",
  "action.plan.approve",
  "action.plan.reject",
  "action.plan.refine",
  "action.plan.pause",
  "action.plan.resume",
  "action.plan.cancel",
  "action.plan.delete",
  "action.plan.run",
  "action.plan.setStepStatus",
  "action.scheduler.task.create",
  "action.scheduler.task.get",
  "action.scheduler.task.list",
  "action.scheduler.task.update",
  "action.scheduler.task.pause",
  "action.scheduler.task.resume",
  "action.scheduler.task.delete",
  "action.scheduler.task.runNow",
  "action.scheduler.task.executions",
  "action.scheduler.task.backfill",
  "action.scheduler.task.export",
  "action.scheduler.task.import",
  "action.scheduler.status",
  "action.scheduler.statistics",
  "action.scheduler.upcoming",
  "action.scheduler.executions.recent",
  "action.scheduler.execution.get",
  "action.scheduler.event.trigger",
  ...DESKTOP_KINDS,
]

jest.mock("@/hooks/sandbox/use-computer-use-targets", () => ({
  useComputerUseTargets: () => ({
    connections: [{ id: "desktop-1", name: "Dev desktop" }],
    managed: [],
    failed: false,
  }),
}))

describe("node-config-registry", () => {
  it("preserves incomplete desktop JSON until the target can change without losing edits", async () => {
    function Editor() {
      const [params, setParams] = useState<Record<string, unknown>>({
        locator: { displayName: "Notes" },
      })
      return (
        <NodeConfigForm
          entry={nodeCatalogEntry("action.desktop.getAppState")}
          params={params}
          onChange={setParams}
        />
      )
    }
    render(<Editor />)
    const editor = screen.getByRole("textbox")
    const draft = '{"locator":{"displayName":"TextEdit"'
    fireEvent.change(editor, { target: { value: draft } })
    const picker = screen.getByRole("combobox")
    expect(picker).toBeDisabled()
    expect(editor).toHaveValue(draft)
    expect(screen.getByRole("alert")).toBeInTheDocument()
    fireEvent.change(editor, { target: { value: draft + "}}" } })
    expect(picker).toBeEnabled()
    fireEvent.click(picker)
    fireEvent.click(await screen.findByRole("option", { name: "Dev desktop" }))
    await waitFor(() =>
      expect(JSON.parse((editor as HTMLTextAreaElement).value)).toEqual({
        locator: { displayName: "TextEdit" },
        target: { connectionId: "desktop-1" },
      })
    )
  })

  it.each(DESKTOP_KINDS)(
    "selects a GUI target independently of action parameters for %s",
    async (kind) => {
      const change = jest.fn()
      const params = { request: { target: { kind: "element" } } }
      render(<NodeConfigForm entry={nodeCatalogEntry(kind)} params={params} onChange={change} />)
      fireEvent.click(screen.getByRole("combobox"))
      fireEvent.click(await screen.findByRole("option", { name: "Dev desktop" }))
      await waitFor(() =>
        expect(change).toHaveBeenCalledWith({ ...params, target: { connectionId: "desktop-1" } })
      )
    }
  )

  it("resolves a dedicated (non-fallback) config for every newly-wired kind", () => {
    for (const kind of NEWLY_WIRED) {
      expect(hasDedicatedConfig(kind)).toBe(true)
    }
  })

  it("has a structured config for every known kind except the intentional fallbacks", () => {
    // `hasDedicatedConfigForEntry`, not `hasDedicatedConfig`: what the user
    // actually gets is what `InspectorPanel` resolves, and that consults the
    // catalog entry's `paramsSchema` before falling back to raw JSON. The
    // eight `knowledge.*` kinds are palette-visible and schema-driven — they
    // have no REGISTRY row on purpose, and the kind-only predicate reported
    // them as unconfigurable when the editor renders a real form for them.
    const missing = WORKFLOW_NODE_KINDS.filter(
      (kind) =>
        !hasDedicatedConfigForEntry(nodeCatalogEntry(kind)) && !INTENTIONAL_FALLBACKS.has(kind)
    )
    expect(missing).toEqual([])
  })

  it("keeps the fallback list honest — no listed kind secretly has a form", () => {
    // Guards the allowlist above from silently absorbing a kind that grew a
    // form later: an entry that no longer needs the exemption must be removed.
    const stale = [...INTENTIONAL_FALLBACKS].filter((kind) =>
      hasDedicatedConfigForEntry(nodeCatalogEntry(kind))
    )
    expect(stale).toEqual([])
  })

  it("still resolves the built-in registry for kinds that ship a form", () => {
    // `hasDedicatedConfig` is the narrower, REGISTRY-only predicate; keep it
    // covered so the two never drift into disagreeing about a built-in.
    for (const kind of NEWLY_WIRED) {
      expect(hasDedicatedConfig(kind)).toBe(hasDedicatedConfigForEntry(nodeCatalogEntry(kind)))
    }
  })

  describe("a plugin step's schema form", () => {
    function Editor({ entry }: { entry: NodeConfigFormProps["entry"] }) {
      const [params, setParams] = useState<Record<string, unknown>>({})
      // The panel resolves the entry again whenever the step's params change.
      return <NodeConfigForm entry={{ ...entry }} params={params} onChange={setParams} />
    }

    // The form type used to be made anew on every render: after one character
    // the field on screen was another one, and the rest went nowhere.
    it("keeps the field, its focus and every character while typing", async () => {
      const user = userEvent.setup()
      render(
        <Editor
          entry={{
            kind: "myplugin.action.fetch" as WorkflowNodeKind,
            pluginId: "myplugin",
            paramsSchema: { type: "object", properties: { url: { type: "string", title: "URL" } } },
          }}
        />
      )
      const field = screen.getByLabelText("URL")
      await user.click(field)
      await user.keyboard("abc")
      expect(screen.getByLabelText("URL")).toBe(field)
      expect(field).toHaveFocus()
      expect(field).toHaveValue("abc")
    })
  })

  describe("schema form field text", () => {
    afterEach(() => __resetPluginI18nForTesting())

    it("localizes a built-in node's fields from workflows.nodes.<kind>.fields", () => {
      render(
        <NodeConfigForm
          entry={nodeCatalogEntry("action.fs.write")}
          params={{ rootMode: "host-default", mode: "append" }}
          onChange={() => {}}
        />
      )
      // The option labels differ from the raw values the schema lists.
      const selects = screen.getAllByRole("combobox")
      expect(selects[0]).toHaveTextContent("Host default")
      expect(screen.getByText("Workspace root")).toBeInTheDocument()
      expect(selects.some((select) => select.textContent === "Append")).toBe(true)
    })

    it("localizes a plugin node's fields from its own overlay, else the schema's text", () => {
      registerPluginI18n({
        pluginId: "myplugin",
        messages: {
          en: {
            "plugin.myplugin.workflow.nodes.action.fetch.fields.url.label": "Endpoint address",
          },
        },
      })
      const entry = {
        kind: "myplugin.action.fetch" as WorkflowNodeKind,
        pluginId: "myplugin",
        paramsSchema: {
          type: "object",
          properties: {
            url: { type: "string", title: "URL" },
            method: { type: "string", title: "Method" },
          },
        },
      }
      render(<NodeConfigForm entry={entry} params={{}} onChange={() => {}} />)
      expect(screen.getByLabelText("Endpoint address")).toBeInTheDocument()
      expect(screen.getByLabelText("Method")).toBeInTheDocument()
    })
  })
})
