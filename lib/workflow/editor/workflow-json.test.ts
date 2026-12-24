/**
 * @jest-environment jsdom
 */
import {
  downloadWorkflowJson,
  downloadWorkflowsBundle,
  importWorkflowJson,
  parseWorkflowImport,
  parseWorkflowsImport,
  prepareImportedWorkflowsForCreation,
} from "./workflow-json"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import { DEFAULT_WORKFLOW_SETTINGS } from "@cognia/plugin-contract/types/workflow/visual"
import { createEditorStore } from "./store"

describe("workflow-json", () => {
  describe("importWorkflowJson", () => {
    const open = (): VisualWorkflow => ({
      id: "wf_open",
      schemaVersion: 2,
      name: "Open",
      createdAt: 1,
      updatedAt: 5,
      folderId: "folder_reports",
      published: { at: 3, toolName: "wf_open" },
      nodes: [
        {
          id: "mine",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "Mine", params: {} },
        },
      ],
      edges: [],
      settings: DEFAULT_WORKFLOW_SETTINGS,
    })
    const file = JSON.stringify({
      ...open(),
      id: "wf_file",
      name: "From a file",
      folderId: "folder_elsewhere",
      published: { at: 9, toolName: "wf_file" },
      nodes: [{ ...open().nodes[0], id: "theirs" }],
    })

    it("replaces the graph, keeps what the open workflow is, and can be undone", () => {
      const store = createEditorStore(open())
      importWorkflowJson(store, file)
      expect(store.getState().toWorkflow()).toMatchObject({
        id: "wf_open",
        name: "From a file",
        folderId: "folder_reports",
        published: { toolName: "wf_open" },
        updatedAt: 5,
        nodes: [{ id: "theirs" }],
      })
      expect(store.getState().dirty).toBe(true)

      store.temporal.getState().undo()
      expect(store.getState().nodes.map((node) => node.id)).toEqual(["mine"])
    })

    it("leaves the open workflow alone when the file is no workflow", () => {
      const store = createEditorStore(open())
      expect(() => importWorkflowJson(store, "{}")).toThrow()
      expect(store.getState().nodes.map((node) => node.id)).toEqual(["mine"])
      expect(store.getState().dirty).toBe(false)
    })
  })

  describe("parseWorkflowImport", () => {
    it("returns the parsed workflow when nodes + edges arrays are present", () => {
      const parsed = parseWorkflowImport(JSON.stringify({ name: "X", nodes: [], edges: [] }))
      expect(parsed.name).toBe("X")
      expect(parsed.nodes).toEqual([])
    })

    it("throws on a non-object top-level value", () => {
      expect(() => parseWorkflowImport("42")).toThrow(/object/i)
    })

    it("throws when the nodes/edges arrays are missing", () => {
      expect(() => parseWorkflowImport(JSON.stringify({ name: "X" }))).toThrow(/nodes/i)
    })

    it("propagates JSON syntax errors", () => {
      expect(() => parseWorkflowImport("{not json")).toThrow()
    })

    it("rejects a malformed complete export instead of accepting its shallow shape", () => {
      const malformed: VisualWorkflow = {
        id: "wf_bad",
        schemaVersion: 2,
        name: "Bad",
        createdAt: 0,
        updatedAt: 0,
        nodes: [
          {
            id: "trigger",
            type: "trigger.manual",
            typeVersion: 1,
            position: { x: 0, y: 0 },
            data: { label: "Start", params: {} },
          },
        ],
        edges: [{ id: "dangling", source: "trigger", target: "missing" }],
        settings: {
          errorPolicy: "stop",
          timeoutMs: 60_000,
          concurrency: 1,
          retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
        },
      }

      expect(() => parseWorkflowImport(JSON.stringify(malformed))).toThrow(/unknown node/i)
    })
  })

  describe("parseWorkflowsImport", () => {
    it("wraps a single workflow into a one-element array", () => {
      const out = parseWorkflowsImport(JSON.stringify({ name: "A", nodes: [], edges: [] }))
      expect(out).toHaveLength(1)
      expect(out[0].name).toBe("A")
    })

    it("unpacks a { workflows: [...] } bundle", () => {
      const bundle = {
        version: 1,
        workflows: [
          { name: "A", nodes: [], edges: [] },
          { name: "B", nodes: [], edges: [] },
        ],
      }
      const out = parseWorkflowsImport(JSON.stringify(bundle))
      expect(out.map((w) => w.name)).toEqual(["A", "B"])
    })

    it("throws on an empty bundle", () => {
      expect(() => parseWorkflowsImport(JSON.stringify({ workflows: [] }))).toThrow(/no workflows/i)
    })

    it("throws when a bundle entry is malformed", () => {
      const bundle = { workflows: [{ name: "A" }] }
      expect(() => parseWorkflowsImport(JSON.stringify(bundle))).toThrow(/nodes/i)
    })

    it("throws on a non-object single value", () => {
      expect(() => parseWorkflowsImport("42")).toThrow(/object/i)
    })
  })

  describe("downloadWorkflowsBundle", () => {
    it("writes a bundle file named after the count", () => {
      const createObjectURL = jest.fn(() => "blob:b")
      const revokeObjectURL = jest.fn()
      ;(URL as unknown as { createObjectURL: unknown }).createObjectURL = createObjectURL
      ;(URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = revokeObjectURL
      const realCreate = document.createElement.bind(document)
      let downloadName = ""
      const spy = jest.spyOn(document, "createElement").mockImplementation((tag: string) => {
        const el = realCreate(tag)
        if (tag === "a") {
          ;(el as HTMLAnchorElement).click = () => {
            downloadName = (el as HTMLAnchorElement).download
          }
        }
        return el
      })

      downloadWorkflowsBundle([
        { name: "A", nodes: [], edges: [] } as unknown as VisualWorkflow,
        { name: "B", nodes: [], edges: [] } as unknown as VisualWorkflow,
      ])

      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:b")
      expect(downloadName).toBe("workflows-2.json")
      spy.mockRestore()
    })
  })

  describe("downloadWorkflowJson", () => {
    it("creates, clicks, and revokes a blob anchor with a sanitized filename", () => {
      const click = jest.fn()
      const createObjectURL = jest.fn(() => "blob:x")
      const revokeObjectURL = jest.fn()
      ;(URL as unknown as { createObjectURL: unknown }).createObjectURL = createObjectURL
      ;(URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = revokeObjectURL

      const realCreate = document.createElement.bind(document)
      let downloadName = ""
      const spy = jest.spyOn(document, "createElement").mockImplementation((tag: string) => {
        const el = realCreate(tag)
        if (tag === "a") {
          const a = el as HTMLAnchorElement
          a.click = () => {
            click()
            downloadName = a.download
          }
        }
        return el
      })

      downloadWorkflowJson({ name: "My Flow!?", nodes: [], edges: [] } as unknown as VisualWorkflow)

      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(click).toHaveBeenCalledTimes(1)
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:x")
      expect(downloadName).toBe("My_Flow_.json")
      spy.mockRestore()
    })
  })

  describe("prepareImportedWorkflowsForCreation (ADV-09)", () => {
    it("remaps in-bundle parent→child workflow references to fresh ids and groups the two", () => {
      let counter = 0
      const allocate = () => `wf_new_${++counter}`
      const parent: Partial<VisualWorkflow> = {
        id: "wf_old_parent",
        name: "Parent",
        nodes: [
          {
            id: "sub",
            type: "flow.subworkflow",
            typeVersion: 1,
            position: { x: 0, y: 0 },
            data: { label: "Sub", params: { workflowId: "wf_old_child" } },
          },
          {
            id: "trig",
            type: "trigger.workflow.completed",
            typeVersion: 1,
            position: { x: 200, y: 0 },
            data: { label: "On done", params: { workflowId: "wf_old_child" } },
          },
          {
            id: "ext",
            type: "flow.subworkflow",
            typeVersion: 1,
            position: { x: 300, y: 0 },
            data: { label: "External", params: { workflowId: "wf_external_only" } },
          },
        ],
        edges: [],
      }
      const child: Partial<VisualWorkflow> = {
        id: "wf_old_child",
        name: "Child",
        nodes: [],
        edges: [],
      }

      const plan = prepareImportedWorkflowsForCreation(
        [parent, { id: "wf_old_other", name: "Unrelated", nodes: [], edges: [] }, child],
        allocate
      )

      expect(plan.groups.map((group) => group.map((entry) => entry.draft.name))).toEqual([
        ["Parent", "Child"],
        ["Unrelated"],
      ])
      const [parentEntry, childEntry] = plan.groups[0]
      expect(childEntry.id).not.toBe("wf_old_child")
      expect(parentEntry.id).not.toBe("wf_old_parent")

      // Both in-bundle references point to the new child id, never wf_old_child.
      const subNode = parentEntry.draft.nodes!.find((n) => n.id === "sub")!
      const trigNode = parentEntry.draft.nodes!.find((n) => n.id === "trig")!
      expect((subNode.data.params as Record<string, unknown>).workflowId).toBe(childEntry.id)
      expect((trigNode.data.params as Record<string, unknown>).workflowId).toBe(childEntry.id)

      // Out-of-bundle reference is left intact and surfaced in externalReferences.
      expect(plan.externalReferences).toEqual(["wf_external_only"])
    })
  })
})
