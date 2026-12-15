// @cognia-host-integration-test
/**
 * Work mode calls cognia-office and cognia-documents tools by name through
 * `invokeDependencyTool`. Its own tests mock that seam, so a renamed tool or a
 * changed argument shape in a dependency would pass them and fail in the app.
 * This test runs each native writer's create and read contract against the
 * dependencies' real tool registrations.
 */

import type { Artifact, PluginToolRegistration } from "@cognia/plugin-sdk"
import presentationManifest from "../../cognia-presentations/plugin.json"
import {
  createPresentationTools,
  PRESENTATION_TOOL_NAMES,
} from "../../cognia-presentations/src/tools"
import officeManifest from "../../cognia-office/plugin.json"
import { MAX_READ_CELLS } from "../../cognia-office/src/read-range"
import { createOfficeTools, OFFICE_TOOL_NAMES } from "../../cognia-office/src/tools"
import documentsManifest from "../../cognia-documents/plugin.json"
import { createDocumentTools, DOCUMENT_TOOL_NAMES } from "../../cognia-documents/src/tools"
import manifestJson from "../plugin.json"
import {
  DOCUMENTS_DOCX_WRITER,
  PRESENTATIONS_WRITER,
  NATIVE_DELIVERABLE_WRITERS,
  OFFICE_WORKBOOK_WRITER,
  REVIEW_READ_CELLS,
} from "./deliverables"

function dependencyContext(pluginId: string) {
  const artifacts = new Map<string, Artifact>()
  return {
    pluginId,
    artifact: {
      createArtifact: async (input: {
        title: string
        content: string
        kind?: string
        schemaVersion?: number
      }) => {
        const id = `${pluginId}-${artifacts.size + 1}`
        artifacts.set(id, {
          id,
          sessionId: "",
          messageId: "",
          type: "document",
          title: input.title,
          content: input.content,
          version: 1,
          createdAt: new Date(),
          updatedAt: new Date(),
          metadata: {
            plugin: {
              kind: input.kind!,
              schemaVersion: input.schemaVersion ?? 1,
              ownerPluginId: pluginId,
            },
          },
        })
        return id
      },
      getArtifact: (id: string) => artifacts.get(id) ?? null,
      openArtifact: () => {},
    },
    i18n: { t: (key: string) => key },
  }
}

async function invoke(
  tools: PluginToolRegistration[],
  name: string,
  args: Record<string, unknown>
) {
  const tool = tools.find((candidate) => candidate.name === name)
  if (!tool) throw new Error(`dependency has no tool ${name}`)
  return tool.execute(args, { config: {} })
}

it("names only tools its dependencies register", () => {
  const registered: Record<string, readonly string[]> = {
    [officeManifest.id]: OFFICE_TOOL_NAMES,
    [presentationManifest.id]: PRESENTATION_TOOL_NAMES,
    [documentsManifest.id]: DOCUMENT_TOOL_NAMES,
  }
  for (const writer of NATIVE_DELIVERABLE_WRITERS) {
    expect(manifestJson.dependencies).toHaveProperty(writer.pluginId)
    const tools = registered[writer.pluginId]
    expect(tools).toBeDefined()
    for (const name of [
      writer.create.tool,
      writer.read.tool,
      writer.validateTool,
      ...writer.editTools,
    ])
      expect(tools).toContain(name)
  }
})

it("reads no more workbook cells than cognia-office allows", () => {
  expect(REVIEW_READ_CELLS).toBeLessThanOrEqual(MAX_READ_CELLS)
})

it("creates a workbook from CSV and reads it back as review text", async () => {
  const tools = createOfficeTools(dependencyContext("cognia-office") as never)
  const created = (await invoke(
    tools,
    OFFICE_WORKBOOK_WRITER.create.tool,
    OFFICE_WORKBOOK_WRITER.create.args({ title: "Stock", content: "SKU,Qty\nA-1,4" })
  )) as { ok: boolean; artifactId: string }
  expect(created.ok).toBe(true)
  const read = await invoke(
    tools,
    OFFICE_WORKBOOK_WRITER.read.tool,
    OFFICE_WORKBOOK_WRITER.read.args(created.artifactId)
  )
  expect(OFFICE_WORKBOOK_WRITER.read.text(read)).toEqual({
    text: "## Sheet1 (A1:B2)\nSKU\tQty\nA-1\t4",
    truncated: false,
  })
})

it("does not claim rows beyond the actual Work reviewer prompt", async () => {
  const { createWorkRuntime } = await import("./runtime")
  const context = dependencyContext("cognia-office")
  const tools = createOfficeTools(context as never)
  const dispatchSubagent = jest.fn(async (_id: string, _prompt: string) => ({
    text: "PASS",
    finishReason: "stop",
  }))
  const runtime = createWorkRuntime({
    ...context,
    agent: {
      dispatchSubagent,
      invokeDependencyTool: (_owner: string, name: string, args: Record<string, unknown>) =>
        invoke(tools, name, args),
    },
  } as never)
  const { artifactId } = await runtime.createDeliverable({
    kind: "spreadsheet",
    title: "Inventory",
    content:
      "ID,Description\n" +
      Array.from({ length: 1000 }, (_, i) => i + "," + "x".repeat(100)).join("\n"),
  })
  const first = await runtime.reviewDeliverable({ artifactId })
  expect(first).toMatchObject({
    truncated: true,
    scope: {
      end: 60000,
      sheets: [
        {
          readRange: "A1:B1001",
          truncated: true,
          range: "A1:B573",
          visibleRanges: ["A1:B573", "A574"],
        },
      ],
    },
  })
  expect(dispatchSubagent.mock.calls[0][1]).not.toContain("999\t")
  const last = await runtime.reviewDeliverable({ artifactId, startOffset: first.scope.end })
  expect(last.scope.sheets).toMatchObject([{ truncated: true, range: "A575:B1001" }])
  expect(dispatchSubagent.mock.calls[1][1]).toContain("999\t")
})

it("creates a DOCX document from Markdown and reads it back as review text", async () => {
  const tools = createDocumentTools(dependencyContext("cognia-documents") as never)
  const created = (await invoke(
    tools,
    DOCUMENTS_DOCX_WRITER.create.tool,
    DOCUMENTS_DOCX_WRITER.create.args({ title: "Memo", content: "# Decision\n\n- ship it" })
  )) as { ok: boolean; artifactId: string; conversionNotes?: string[] }
  expect(created.ok).toBe(true)
  expect(created.conversionNotes).toBeUndefined()
  const read = await invoke(
    tools,
    DOCUMENTS_DOCX_WRITER.read.tool,
    DOCUMENTS_DOCX_WRITER.read.args(created.artifactId)
  )
  expect(DOCUMENTS_DOCX_WRITER.read.text(read)).toEqual({
    text: "# Decision\n\n- ship it",
    truncated: false,
  })
})

it("opens a real PPTX in memory, reads all slides and reports validation", async () => {
  const tools = createPresentationTools(dependencyContext("cognia-presentations") as never)
  const writer = PRESENTATIONS_WRITER
  const { artifactId } = (await invoke(
    tools,
    writer.create.tool,
    writer.create.args({
      title: "Recap",
      content: "# Status\nTests passed\n---\n# Risk\nManual review",
    })
  )) as { artifactId: string }
  const read = writer.read.text(await invoke(tools, writer.read.tool, writer.read.args(artifactId)))
  expect(read.text).toContain("Tests passed")
  expect(read.text).toContain("Manual review")
  expect(await invoke(tools, "presentations_validate", { artifactId })).toMatchObject({ ok: true })
})

it("forwards cancellation to a native writer before it commits", async () => {
  const { createWorkTools } = await import("./tools")
  const context = dependencyContext("cognia-office")
  const tools = createOfficeTools(context as never)
  const ac = new AbortController()
  const create = jest.spyOn(context.artifact, "createArtifact")
  const [createWork] = createWorkTools(
    {
      ...context,
      agent: {
        invokeDependencyTool: (
          _owner: string,
          name: string,
          args: Record<string, unknown>,
          opts: { signal: AbortSignal }
        ) => {
          const promise = tools
            .find((t) => t.name === name)!
            .execute(args, { config: {}, signal: opts.signal })
          ac.abort()
          return promise
        },
      },
    } as never,
    ac.signal
  )
  await expect(
    createWork.execute({ kind: "spreadsheet", title: "Report", content: "ID\n001" }, { config: {} })
  ).rejects.toMatchObject({ name: "AbortError" })
  expect(create).not.toHaveBeenCalled()
})

it("propagates recalculation cells through the real Work and Office registrations", async () => {
  const { createWorkTools } = await import("./tools")
  const context = dependencyContext("cognia-office")
  const tools = createOfficeTools(context as never)
  const [createWork] = createWorkTools({
    ...context,
    agent: {
      invokeDependencyTool: (_owner: string, name: string, args: Record<string, unknown>) =>
        invoke(tools, name, args),
    },
  } as never)
  const result = await createWork.execute(
    { kind: "spreadsheet", title: "Report", content: "ID,Formula\n001,=1/0\n9007199254740993,=B3" },
    { config: {} }
  )
  expect(result).toMatchObject({
    ok: true,
    validation: {
      ok: false,
      recalculation: {
        errorCount: 2,
        errorCells: expect.arrayContaining([
          expect.objectContaining({ cell: "B2", error: "#DIV/0!" }),
          expect.objectContaining({ cell: "B3", error: "#REF!" }),
        ]),
      },
    },
  })
  const valid = await createWork.execute(
    { kind: "spreadsheet", title: "Report", content: "ID,Formula\n001,=1+2" },
    { config: {} }
  )
  expect(valid).toMatchObject({
    ok: true,
    validation: { ok: true, recalculation: { formulaCells: 1, errorCount: 0 } },
  })
})
