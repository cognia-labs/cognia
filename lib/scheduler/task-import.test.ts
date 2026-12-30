import { parseTaskImport, taskImportIssues } from "./task-import"

const timestamp = "2030-01-01T00:00:00.000Z"
const row = {
  id: "portable",
  type: "test",
  name: "portable",
  createdAt: timestamp,
  updatedAt: timestamp,
  endAt: timestamp,
  trigger: { type: "once", runAt: timestamp },
}
const doc = { version: 1, tasks: [row] }

it.each(["preview", "commit"] as const)(
  "T041 restores the explicit environment in task import %s",
  (mode) => {
    const original = { projectId: "p", execution: { environmentId: "chosen", mode: "local" } }
    const payload = { prompt: "hello", executionContext: original }
    const tasks = [{ ...row, type: "chat", payload }]
    const imported = parseTaskImport({ version: 1, tasks }, mode)
    expect(imported.tasks[0].payload?.executionContext).toEqual({
      projectId: "p",
      execution: { mode: "local" },
      environment: { kind: "environment", environmentId: "chosen" },
    })
    expect(original.execution.environmentId).toBe("chosen")
  }
)

it("shows a row error instead of an empty field list for malformed legacy rows", () => {
  expect(taskImportIssues("Task 4: Invalid task fields: ")).toEqual([{ row: 4, code: "rowFailed" }])
})

it("attaches typed issues with each failing row while preserving legacy error messages", () => {
  const input = { ...doc, tasks: [row, row, { ...row, id: "bad", endAt: "not a date" }, null] }
  let failure: unknown
  try {
    parseTaskImport(input)
  } catch (error) {
    failure = error
  }
  expect(failure).toMatchObject({
    issues: [
      { code: "duplicateId", row: 2, detail: "portable" },
      { code: "invalidFields", row: 3, detail: "endAt" },
      { code: "rowFailed", row: 4 },
    ],
  })
  expect(failure).toBeInstanceOf(Error)
  expect((failure as Error).message).toContain("Task 2: Duplicate task id: portable")
  expect((failure as Error).message).toContain("Task 3: Invalid task fields: endAt")
})

it.each([doc, JSON.stringify(doc), JSON.stringify(JSON.stringify(doc))])(
  "decodes a versioned document and its historic encodings",
  (value) => {
    const { tasks } = parseTaskImport(value)
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({
      createdAt: new Date(timestamp),
      updatedAt: new Date(timestamp),
      endAt: new Date(timestamp),
      trigger: { runAt: new Date(timestamp) },
    })
  }
)

it.each([
  [[]],
  [[row]],
  [{ ...doc, version: 2 }],
  [{ ...doc, tasks: [row, row] }],
  [{ ...doc, tasks: [{ ...row, endAt: "invalid" }] }],
])("rejects ambiguous or malformed imports", (value) => {
  expect(() => parseTaskImport(value)).toThrow()
})

it.each([
  { type: "unknown" },
  { status: "enabled" },
  { trigger: { type: "once", runAt: "2028-02-30T00:00:00Z" } },
  { trigger: { type: "interval", intervalMs: 30000, dependsOn: "other" } },
  { trigger: { type: "event", eventType: "test", nextRunOverride: {} } },
  { config: { overlapPolicy: "unknown" } },
  { config: { maxRetries: -1 } },
  { notification: { channels: ["unknown"] } },
  { intervalAnchorMs: "last-week" },
  { endAt: "2030-06-31T00:00:00Z" },
  { onSuccessTaskIds: "not-a-list" },
])("rejects malformed portable fields before showing a preview %p", (patch) => {
  expect(() => parseTaskImport({ ...doc, tasks: [{ ...row, ...patch }] })).toThrow("Task 1")
})

it("accepts an exported zero timeout without changing the execution policy", () => {
  expect(
    parseTaskImport({ ...doc, tasks: [{ ...row, config: { timeout: 0 } }] }).tasks[0].config.timeout
  ).toBe(0)
  expect(() => parseTaskImport({ ...doc, tasks: [{ ...row, config: { timeout: -1 } }] })).toThrow(
    "Task 1"
  )
})

it.each([
  ["workflow", {}, "workflowId"],
  ["agent-team", { teamId: " " }, "teamId"],
  ["im-push", { conversationKey: "k" }, "text"],
  ["goal", { objective: false }, "objective"],
  ["script", { language: "python" }, "code"],
  ["script", { language: "bash", code: "fixture", args: ["x\0y"] }, "args"],
  ["script", { language: "sh", code: "fixture", env: { MODE: "x\0y" } }, "env"],
  ["script", { language: "rust", code: "fixture" }, "language"],
  ["script", { language: "bash", code: "fixture", memory_mb: 512 }, "memory_mb"],
  ["plugin", { handler: "daily" }, "pluginId"],
  ["background-command", { command: "example" }, "cwd"],
  ["twin", {}, "twinId"],
  ["connection:presence:refresh", {}, "adapterId"],
  ["issue-wakeup", { issueId: "x" }, "instruction"],
  ["agent", { prompt: "hi" }, "characterId"],
  ["monitor", {}, "condition"],
] as const)(
  "rejects missing %s executor input in preview and identifies the row",
  (type, payload, field) => {
    expect.assertions(1)
    try {
      parseTaskImport({ version: 1, tasks: [row, { ...row, id: "broken", type, payload }] })
    } catch (error) {
      expect(taskImportIssues(error)).toEqual([
        expect.objectContaining({
          row: 2,
          code: "invalidFields",
          detail: expect.stringContaining(field),
        }),
      ])
    }
  }
)

it("T041 keeps supported aliases and desktop settings when previewing away from the runner", () => {
  for (const language of ["PyThOn3", "JS", "node", "ts", "shell", "sh", "pwsh", "ruby"]) {
    const payload = {
      language,
      code: "  fixture\n",
      working_dir: "",
      args: ["", "a b"],
      env: { MODE: "a b" },
      timeout_secs: 0,
      use_sandbox: true,
    }
    const data = { ...doc, tasks: [{ ...row, type: "script", payload }] }
    expect(parseTaskImport(data).tasks[0].payload).toEqual(payload)
    expect(parseTaskImport(data, "commit").tasks[0].payload).toEqual(payload)
  }
})
