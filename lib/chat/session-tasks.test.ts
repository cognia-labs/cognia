import type { UIMessage } from "ai"

import {
  deriveSessionTasks,
  diffTaskSnapshots,
  parseCreatedTaskId,
  parseTaskListOutput,
  taskCallRefusal,
  taskCallRefused,
  taskToolKind,
} from "./session-tasks"

let seq = 0
function tool(
  name: string,
  input: unknown,
  extra: { output?: unknown; state?: string; dynamic?: boolean; id?: string } = {}
) {
  seq += 1
  return extra.dynamic
    ? {
        type: "dynamic-tool",
        toolName: name,
        toolCallId: extra.id ?? `call-${seq}`,
        state: extra.state ?? "output-available",
        input,
        output: extra.output,
      }
    : {
        type: `tool-${name}`,
        toolCallId: extra.id ?? `call-${seq}`,
        state: extra.state ?? "output-available",
        input,
        output: extra.output,
      }
}

function assistant(...parts: unknown[]): UIMessage {
  seq += 1
  return { id: `m-${seq}`, role: "assistant", parts: parts as UIMessage["parts"] }
}

function user(text: string): UIMessage {
  seq += 1
  return { id: `u-${seq}`, role: "user", parts: [{ type: "text", text }] }
}

const todos = (...items: Array<[string, string]>) => ({
  todos: items.map(([content, status]) => ({ content, status })),
})

describe("taskToolKind", () => {
  it.each([
    [{ type: "tool-TodoWrite" }, "todo_write"],
    [{ type: "tool-mcp__cognia-tools__TodoWrite" }, "todo_write"],
    [{ type: "tool-mcp__cognia-plugin-tools__TaskCreate" }, "task_create"],
    [{ type: "dynamic-tool", toolName: "TaskUpdate" }, "task_update"],
    [{ type: "tool-TaskList" }, "task_list"],
    [{ type: "tool-mcp__someone-else__TodoWrite" }, null],
    [{ type: "tool-Bash" }, null],
    [{ type: "text", text: "TodoWrite" }, null],
    [null, null],
  ])("classifies %j", (part, kind) => {
    expect(taskToolKind(part)).toBe(kind)
  })
})

describe("parseCreatedTaskId", () => {
  it("reads sidecar JSON", () => {
    expect(parseCreatedTaskId('{"task":{"id":"7","subject":"x"}}')).toBe("7")
  })
  it("reads SDK text", () => {
    expect(parseCreatedTaskId("Task #3 created successfully: Run tests")).toBe("3")
  })
  it("reads MCP text content blocks", () => {
    expect(parseCreatedTaskId([{ type: "text", text: '{"task":{"id":"a1"}}' }])).toBe("a1")
  })
  it("returns null without an id", () => {
    expect(parseCreatedTaskId(undefined)).toBeNull()
    expect(parseCreatedTaskId("created")).toBeNull()
  })
})

describe("parseTaskListOutput", () => {
  it("reads sidecar JSON", () => {
    expect(
      parseTaskListOutput('{"tasks":[{"id":"1","subject":"A","status":"completed"}]}')
    ).toEqual([{ id: "1", subject: "A", status: "completed" }])
  })
  it("reads SDK lines", () => {
    expect(parseTaskListOutput("#1 [completed] A\n#2 [in_progress] B (owner: x)")).toEqual([
      { id: "1", subject: "A", status: "completed" },
      { id: "2", subject: "B (owner: x)", status: "in_progress" },
    ])
  })
  it("reads an empty list", () => {
    expect(parseTaskListOutput("No tasks found")).toEqual([])
  })
  it("returns null for unrelated text", () => {
    expect(parseTaskListOutput("hello")).toBeNull()
  })
})

describe("deriveSessionTasks", () => {
  it("returns no current list for a transcript without task tools", () => {
    expect(deriveSessionTasks([user("hi"), assistant(tool("Bash", {}))]).current).toBeNull()
  })

  it("keeps the latest TodoWrite snapshot across later turns that write none", () => {
    const messages = [
      assistant(tool("TodoWrite", todos(["a", "completed"], ["b", "in_progress"]))),
      user("next"),
      assistant(tool("Bash", { command: "ls" })),
    ]
    const { current } = deriveSessionTasks(messages)
    expect(current?.family).toBe("todo")
    expect(current?.items.map((i) => [i.title, i.status])).toEqual([
      ["a", "completed"],
      ["b", "in_progress"],
    ])
  })

  it("includes dynamic-tool TodoWrite calls", () => {
    const { current } = deriveSessionTasks([
      assistant(tool("TodoWrite", todos(["x", "pending"]), { dynamic: true })),
    ])
    expect(current?.items[0]?.title).toBe("x")
  })

  it("replays TaskCreate / TaskUpdate by id", () => {
    const messages = [
      assistant(
        tool(
          "TaskCreate",
          { subject: "Write code", activeForm: "Writing code" },
          {
            output: '{"task":{"id":"1","subject":"Write code"}}',
          }
        ),
        tool("TaskCreate", { subject: "Test" }, { output: "Task #2 created successfully: Test" }),
        tool("TaskUpdate", { taskId: "1", status: "in_progress" })
      ),
      assistant(
        tool("TaskUpdate", { taskId: "1", status: "completed" }),
        tool("TaskUpdate", { taskId: "2", status: "deleted" })
      ),
    ]
    const { current } = deriveSessionTasks(messages)
    expect(current?.family).toBe("tasks")
    expect(current?.items).toEqual([
      { id: "1", title: "Write code", status: "completed", activeForm: "Writing code" },
    ])
  })

  it("keeps an in-flight TaskCreate under a provisional id", () => {
    const { current } = deriveSessionTasks([
      assistant(tool("TaskCreate", { subject: "A" }, { state: "input-available", id: "c1" })),
    ])
    expect(current?.items).toEqual([{ id: "pending:c1", title: "A", status: "pending" }])
  })

  it("treats TaskList output as the authoritative list", () => {
    const { current } = deriveSessionTasks([
      assistant(
        tool("TaskCreate", { subject: "A", activeForm: "Doing A" }, { output: "Task #1 created" })
      ),
      assistant(tool("TaskList", {}, { output: "#1 [in_progress] A\n#5 [pending] E" })),
    ])
    expect(current?.items).toEqual([
      { id: "1", title: "A", status: "in_progress", activeForm: "Doing A" },
      { id: "5", title: "E", status: "pending" },
    ])
  })

  it("shows an update for a task created before the loaded history by id", () => {
    const { current } = deriveSessionTasks([
      assistant(tool("TaskUpdate", { taskId: "9", status: "in_progress" })),
    ])
    expect(current?.items).toEqual([{ id: "9", title: "#9", status: "in_progress" }])
  })

  it("lets the family called last win, without merging", () => {
    const messages = [
      assistant(tool("TaskCreate", { subject: "A" }, { output: "Task #1 created" })),
      assistant(tool("TodoWrite", todos(["t", "pending"]))),
    ]
    expect(deriveSessionTasks(messages).current?.items.map((i) => i.title)).toEqual(["t"])
    const back = [...messages, assistant(tool("TaskUpdate", { taskId: "1", status: "completed" }))]
    const { current } = deriveSessionTasks(back)
    expect(current?.family).toBe("tasks")
    expect(current?.items.map((i) => [i.title, i.status])).toEqual([["A", "completed"]])
  })

  it("ignores failed calls and user messages", () => {
    const { current } = deriveSessionTasks([
      assistant(tool("TodoWrite", todos(["a", "pending"]))),
      assistant(tool("TodoWrite", todos(["b", "pending"]), { state: "output-error" })),
      { id: "u", role: "user", parts: [tool("TodoWrite", todos(["c", "pending"]))] } as UIMessage,
    ])
    expect(current?.items.map((i) => i.title)).toEqual(["a"])
  })

  const created = (id: string, subject: string, call = `create-${id}`) =>
    tool("TaskCreate", { subject }, { id: call, output: JSON.stringify({ task: { id, subject } }) })

  it.each(["input-streaming", "input-available", "approval-requested", "output-denied"])(
    "leaves the list alone while an update is %s",
    (state) => {
      const { current, byToolCallId } = deriveSessionTasks([
        assistant(
          created("1", "Ship"),
          tool("TaskUpdate", { taskId: "1", status: "completed" }, { id: "u", state })
        ),
      ])
      expect(current?.items).toEqual([{ id: "1", title: "Ship", status: "pending" }])
      expect(current?.lastToolCallId).toBe("create-1")
      expect(byToolCallId.has("u")).toBe(false)
    }
  )

  it("does not add a task whose creation was denied, or a list still being written", () => {
    expect(
      deriveSessionTasks([
        assistant(
          tool("TaskCreate", { subject: "No" }, { state: "output-denied" }),
          tool("TodoWrite", todos(["a", "completed"]), { state: "approval-requested" })
        ),
      ]).current
    ).toBeNull()
  })

  it.each([
    "Task not found",
    "Interrupted: the task was not changed.",
    JSON.stringify({ success: false, taskId: "1", updatedFields: [], error: "Task not found" }),
  ])("ignores an update the tool refused without an error flag: %s", (output) => {
    const refused = tool("TaskUpdate", { taskId: "1", status: "completed" }, { output })
    const { current } = deriveSessionTasks([assistant(created("1", "Ship"), refused)])
    expect(current?.items[0]?.status).toBe("pending")
    expect(taskCallRefused(refused)).toBe(true)
  })

  it("says which task a refused call was about and why", () => {
    expect(
      taskCallRefusal(
        tool("TaskUpdate", { taskId: 7, status: "completed" }, { output: "Task not found" })
      )
    ).toEqual({ taskId: "7", reason: "Task not found" })
    expect(
      taskCallRefusal(
        tool(
          "TaskUpdate",
          { taskId: "1" },
          { output: JSON.stringify({ success: false, error: "Blocked by #2" }) }
        )
      )
    ).toEqual({ taskId: "1", reason: "Blocked by #2" })
    expect(
      taskCallRefusal({
        ...tool("TaskCreate", { subject: "Ship" }, { state: "output-error" }),
        errorText: "Quota reached",
      })
    ).toEqual({ subject: "Ship", reason: "Quota reached" })
    expect(taskCallRefusal(created("1", "Ship"))).toBeNull()
  })

  it("keeps owners and prerequisites from lists, updates and their results", () => {
    const task = (extra: object) => JSON.stringify({ task: { subject: "Ship", ...extra } })
    const read = (...parts: unknown[]) =>
      deriveSessionTasks([assistant(...parts)]).current?.items ?? []
    const listed = tool(
      "TaskList",
      {},
      {
        output: JSON.stringify({
          tasks: [
            { id: "1", subject: "Build", status: "in_progress", owner: "ana", blockedBy: [] },
            { id: "2", subject: "Ship", status: "pending", blockedBy: ["1"] },
          ],
        }),
      }
    )
    expect(read(listed)).toEqual([
      { id: "1", title: "Build", status: "in_progress", owner: "ana" },
      { id: "2", title: "Ship", status: "pending", blockedBy: ["1"] },
    ])
    // The sidecar answers with the whole task.
    expect(
      read(
        listed,
        tool(
          "TaskUpdate",
          { taskId: "2", owner: "bo", removeBlockedBy: ["1"] },
          { output: task({ id: "2", status: "pending", owner: "bo", blockedBy: [] }) }
        )
      )[1]
    ).toEqual({ id: "2", title: "Ship", status: "pending", owner: "bo" })
    // The Agent SDK only says that it did it.
    expect(
      read(
        listed,
        created("3", "Announce"),
        tool(
          "TaskUpdate",
          { taskId: "3", addBlockedBy: ["2"], owner: "cy" },
          { output: "Updated task #3 owner, blockedBy" }
        ),
        tool(
          "TaskUpdate",
          { taskId: "1", owner: null, addBlocks: ["3"], removeBlocks: ["2"] },
          { output: "Updated task #1" }
        )
      )
    ).toEqual([
      { id: "1", title: "Build", status: "in_progress" },
      { id: "2", title: "Ship", status: "pending" },
      { id: "3", title: "Announce", status: "pending", owner: "cy", blockedBy: ["2", "1"] },
    ])
  })

  it("does not record a dependency the tool says it could not add", () => {
    const { current } = deriveSessionTasks([
      assistant(
        created("1", "Ship"),
        tool(
          "TaskUpdate",
          { taskId: "1", status: "in_progress", addBlockedBy: ["9"] },
          { output: "Updated task #1 status. No dependency added between #9 and #1" }
        )
      ),
    ])
    expect(current?.items).toEqual([{ id: "1", title: "Ship", status: "in_progress" }])
  })

  it("forgets a deleted prerequisite", () => {
    const { current } = deriveSessionTasks([
      assistant(
        created("1", "Build"),
        created("2", "Ship"),
        tool("TaskUpdate", { taskId: "2", addBlockedBy: ["1"] }),
        tool("TaskUpdate", { taskId: "1", status: "deleted" })
      ),
    ])
    expect(current?.items).toEqual([{ id: "2", title: "Ship", status: "pending" }])
  })

  it("tells an owner from a title that ends in brackets", () => {
    const listed = tool(
      "TaskList",
      {},
      { output: "#1 [pending] Ship (ana) [blocked by #2, #3]\n#2 [pending] Fix (part 2)" }
    )
    const { current } = deriveSessionTasks([assistant(created("1", "Ship"), listed)])
    expect(current?.items).toEqual([
      { id: "1", title: "Ship", status: "pending", owner: "ana", blockedBy: ["2", "3"] },
      { id: "2", title: "Fix (part 2)", status: "pending" },
    ])
  })

  it("begins a new list when an id is handed out again", () => {
    const { current, byToolCallId } = deriveSessionTasks([
      assistant(created("1", "Old one", "a"), created("2", "Old two", "b")),
      assistant(created("1", "New one", "c"), created("2", "New two", "d")),
    ])
    expect(current?.items.map((item) => item.title)).toEqual(["New one", "New two"])
    expect(byToolCallId.get("b")?.after.map((item) => item.title)).toEqual(["Old one", "Old two"])
    expect(byToolCallId.get("c")?.before).toEqual([])
    expect(byToolCallId.get("d")?.before.map((item) => item.title)).toEqual(["New one"])
  })

  it("builds a snapshot only when it is read", () => {
    const count = 400
    const messages = Array.from({ length: count }, (_, i) =>
      assistant(created(`${i + 1}`, `task ${i + 1}`))
    )
    const values = jest.spyOn(Map.prototype, "values")
    const { byToolCallId, current } = deriveSessionTasks(messages)
    // One walk for the current list, none per call.
    const walks = values.mock.calls.length
    values.mockRestore()
    expect(walks).toBeLessThan(5)
    expect(current?.items).toHaveLength(count)
    expect(byToolCallId.get("create-3")?.before).toHaveLength(2)
    expect(byToolCallId.get("create-3")?.after).toHaveLength(3)
    expect(byToolCallId.get("create-400")?.after).toEqual(current?.items)
  })

  it("records before/after per tool call", () => {
    const first = tool("TodoWrite", todos(["a", "in_progress"]), { id: "t1" })
    const second = tool("TodoWrite", todos(["a", "completed"]), { id: "t2" })
    const { byToolCallId, current } = deriveSessionTasks([assistant(first), assistant(second)])
    expect(byToolCallId.get("t1")?.before).toEqual([])
    expect(byToolCallId.get("t2")?.before[0]?.status).toBe("in_progress")
    expect(byToolCallId.get("t2")?.after[0]?.status).toBe("completed")
    expect(current?.lastToolCallId).toBe("t2")
  })

  it("reuses per-message extraction for unchanged messages", () => {
    const message = assistant(tool("TodoWrite", todos(["a", "pending"])))
    const a = deriveSessionTasks([message]).current?.items
    const b = deriveSessionTasks([message]).current?.items
    expect(b).toEqual(a)
  })
})

describe("diffTaskSnapshots", () => {
  it("reports completed, started, added and removed items", () => {
    const before = [
      { id: "1", title: "a", status: "in_progress" as const },
      { id: "2", title: "b", status: "pending" as const },
      { id: "3", title: "c", status: "pending" as const },
    ]
    const after = [
      { id: "1", title: "a", status: "completed" as const },
      { id: "2", title: "b", status: "in_progress" as const },
      { id: "4", title: "d", status: "pending" as const },
    ]
    const diff = diffTaskSnapshots(before, after, "tasks")
    expect(diff.completed.map((i) => i.title)).toEqual(["a"])
    expect(diff.started.map((i) => i.title)).toEqual(["b"])
    expect(diff.added.map((i) => i.title)).toEqual(["d"])
    expect(diff.removed.map((i) => i.title)).toEqual(["c"])
    expect([diff.done, diff.total]).toEqual([1, 3])
  })

  it("matches TodoWrite items by title, not position", () => {
    const before = [
      { id: "todo-0", title: "a", status: "pending" as const },
      { id: "todo-1", title: "b", status: "pending" as const },
    ]
    const after = [
      { id: "todo-0", title: "b", status: "completed" as const },
      { id: "todo-1", title: "a", status: "pending" as const },
    ]
    const diff = diffTaskSnapshots(before, after, "todo")
    expect(diff.completed.map((i) => i.title)).toEqual(["b"])
    expect(diff.added).toEqual([])
  })
  it("counts items that share a title", () => {
    const item = (index: number, status: "pending" | "completed") => ({
      id: `todo-${index}`,
      title: "Review",
      status,
    })
    const one = diffTaskSnapshots(
      [item(0, "completed"), item(1, "pending")],
      [item(0, "pending")],
      "todo"
    )
    expect(one.removed.map((i) => i.status)).toEqual(["completed"])
    expect([one.added, one.completed, one.started]).toEqual([[], [], []])
    const more = diffTaskSnapshots(
      [item(0, "pending"), item(1, "pending")],
      [item(0, "completed"), item(1, "pending"), item(2, "pending")],
      "todo"
    )
    expect(more.completed).toHaveLength(1)
    expect(more.added).toHaveLength(1)
    expect(more.removed).toEqual([])
    const reordered = diffTaskSnapshots(
      [item(0, "completed"), item(1, "pending")],
      [item(0, "pending"), item(1, "completed")],
      "todo"
    )
    expect([reordered.completed, reordered.added, reordered.removed]).toEqual([[], [], []])
  })
})
