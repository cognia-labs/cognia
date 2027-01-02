import type { Page } from "@playwright/test"
import { openWorkflowEditor, seedAndOpenWorkflow, seedChatMessageWorkflow } from "./seed-workflow"

const mockEditorURL = jest.fn()
jest.mock("@playwright/test", () => ({
  expect: (value: unknown) => ({
    toBeTruthy: () => expect(value).toBeTruthy(),
    toHaveURL: mockEditorURL,
  }),
}))
jest.mock("./db-reset", () => ({ waitForTestGlobals: jest.fn() }))

it.each(["http://localhost:3422", "http://tauri.localhost"])(
  "opens the editor on %s without relying on a browser context base URL",
  async (origin) => {
    const goto = jest.fn()
    const page = { goto, url: () => `${origin}/workflows?tab=library` } as unknown as Page
    await openWorkflowEditor(page, "draft/a & b")
    expect(goto).toHaveBeenCalledWith(`${origin}/workflows/editor?id=draft%2Fa%20%26%20b`, {
      waitUntil: "domcontentloaded",
    })
  }
)

it("opens the newly seeded library row without remounting the app", async () => {
  const click = jest.fn()
  const getByTestId = jest.fn(() => ({ click }))
  const goto = jest.fn()
  const page = {
    getByTestId,
    goto,
    url: () => "http://localhost:3422/workflows",
    evaluate: jest.fn().mockResolvedValue("selected"),
  } as unknown as Page
  await expect(seedAndOpenWorkflow(page, "branch")).resolves.toBe("selected")
  expect(getByTestId).toHaveBeenCalledWith("workflow-open-selected")
  expect(click).toHaveBeenCalledTimes(1)
  expect(goto).not.toHaveBeenCalled()
  const matches = mockEditorURL.mock.calls[0][0]
  const target = new URL("/workflows/editor?id=selected", page.url())
  expect(matches(target)).toBe(true)
  target.searchParams.set("id", "other")
  expect(matches(target)).toBe(false)
})

it("can open a second seeded workflow directly from the editor", async () => {
  const goto = jest.fn()
  const page = {
    goto,
    url: () => "http://localhost:3422/workflows/editor?id=first",
    evaluate: jest.fn().mockResolvedValue("second"),
  } as unknown as Page
  await seedAndOpenWorkflow(page, "branch")
  expect(goto).toHaveBeenCalledWith("http://localhost:3422/workflows/editor?id=second", {
    waitUntil: "domcontentloaded",
  })
})

it("seeds a chat subscription scoped to the selected character and records the incoming text", async () => {
  const evaluate = jest.fn().mockResolvedValue("wf-chat")
  const page = { evaluate } as unknown as Page
  await expect(seedChatMessageWorkflow(page, "char-selected")).resolves.toBe("wf-chat")
  const graph = evaluate.mock.calls[0][1]
  expect(graph.nodes).toMatchObject([
    { type: "trigger.chat.message", data: { params: { characterId: "char-selected" } } },
    {
      type: "flow.set",
      data: { params: { variable: "message", value: "{{ $trigger.payload.text }}" } },
    },
  ])
  expect(graph.nodes[0].data.params).not.toHaveProperty("sessionId")
  expect(graph.edges).toMatchObject([{ source: graph.nodes[0].id, target: graph.nodes[1].id }])
})
