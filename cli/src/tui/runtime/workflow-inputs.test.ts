/**
 * @jest-environment node
 */
import "@/lib/workflow/nodes/built-ins"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createWorkflow } from "@/lib/db/workflows"
import { parseInputArgs } from "@/lib/workflow/definition/input-args"
import { publishWorkflow } from "@/lib/workflow/publish/publish-workflow"

import { createCliTranslator } from "../i18n"
import { formSubmit } from "../state/form"
import type { TuiAction } from "../state/types"
import { workflowRun } from "./workflow-controller"
import { inputErrorText, workflowInputsForm } from "./workflow-inputs"

const t = createCliTranslator("en", "cliUiWorkflow")
const schema = {
  type: "object",
  required: ["query"],
  properties: {
    query: { type: "string", title: "Query", description: "What to look up" },
    tone: { enum: ["formal", "casual"] },
    dry: { type: "boolean" },
    limit: { type: "integer" },
    tags: { type: "array", items: { type: "string" } },
  },
}
const form = (values: Record<string, unknown>) =>
  workflowInputsForm({ id: "w1", name: "Nightly" }, schema, values, t)

describe("workflowInputsForm", () => {
  it("asks for each input with the control its type needs", () => {
    const { title, commandName, subcommand, fields } = form({ query: "a", tags: ["x"] })
    expect({ title, commandName, subcommand }).toEqual({
      title: "Start inputs for Nightly",
      commandName: "workflow",
      subcommand: "run w1",
    })
    expect(fields.map((f) => [f.spec.label, f.spec.type, f.value, f.spec.placeholder])).toEqual([
      ["Query", "string", "a", "What to look up"],
      ["tone", "enum", "", undefined],
      ["dry", "boolean", "false", undefined],
      ["limit", "string", "", undefined],
      ["tags", "string", '["x"]', "as JSON"],
    ])
  })

  it("submits a line the command reads back as the same values", () => {
    const submitted = formSubmit(form({ query: "a", tone: "casual", dry: true, tags: ["x"] }))
    expect(submitted.ok && parseInputArgs(submitted.args, schema)).toMatchObject({
      complete: true,
      values: { query: "a", tone: "casual", dry: true, tags: ["x"] },
    })
  })
})

describe("inputErrorText", () => {
  it.each([
    ["--topic x", "--topic is not one of its inputs (--query, --tone, --dry, --limit, --tags)"],
    ["--query", "--query needs a value"],
    ["--limit x", "--limit takes a whole number"],
    ["--dry x", "--dry takes true or false"],
    ["--tags x", "--tags takes a JSON array"],
    ["--tone x", "--tone takes one of: formal, casual"],
  ])("words %j", (line, text) => {
    const parsed = parseInputArgs(line, schema)
    if (parsed.ok) throw new Error("expected an error")
    expect(inputErrorText(parsed.error, t)).toBe(text)
  })

  it("says where a nested value is wrong, and when there is nothing to give", () => {
    const nested = parseInputArgs("--tags [1]", schema)
    expect(!nested.ok && inputErrorText(nested.error, t)).toContain("--tags does not fit: tags.0")
    const none = parseInputArgs("--query x", undefined)
    expect(!none.ok && inputErrorText(none.error, t)).toBe("This workflow takes no inputs")
  })

  it("has Chinese words too", () => {
    const zh = createCliTranslator("zh-CN", "cliUiWorkflow")
    expect(inputErrorText({ code: "wrong-type", name: "limit", expected: "integer" }, zh)).toBe(
      "--limit 需要填写整数"
    )
  })
})

describe("a published workflow started from the terminal", () => {
  const dbFixture = createDbTestFixture()
  beforeAll(dbFixture.initialize)
  beforeEach(dbFixture.restore)
  afterAll(dbFixture.dispose)

  it("asks for its declared input, then hands it to the steps", async () => {
    const node = (id: string, type: string, params: Record<string, unknown>) =>
      ({ id, type, typeVersion: 1, position: { x: 0, y: 0 }, data: { label: id, params } }) as never
    const workflow = await createWorkflow({
      name: "echo",
      nodes: [
        node("start", "trigger.manual", {
          inputSchema: {
            type: "object",
            required: ["query"],
            properties: { query: { type: "string" } },
          },
        }),
        node("echo", "io.output", { value: "{{ $trigger.payload.query }}" }),
      ],
      edges: [{ id: "e", source: "start", target: "echo" }],
    })
    await publishWorkflow(workflow.id, 1)

    const actions: TuiAction[] = []
    const deps = {
      dispatch: (action: TuiAction) => actions.push(action),
      ensureDb: async () => {},
      subscribe: () => () => {},
    }
    await workflowRun(workflow.id, deps)
    expect(actions).toMatchObject([
      {
        type: "OVERLAY_OPEN",
        overlay: { kind: "form", form: { subcommand: `run ${workflow.id}` } },
      },
    ])
    expect(await getDb().workflowRuns.count()).toBe(0)

    await workflowRun(`${workflow.id} --query today's AI news`, deps)
    expect(await getDb().workflowRuns.toArray()).toMatchObject([
      { status: "succeeded", output: { value: "today's AI news" } },
    ])
  })
})
