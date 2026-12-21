/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"
import { readHookPreview, type HookPreview } from "@/lib/ai/agent/execution/claude-settings"
import { HookPreviewPanel } from "./hook-preview"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))
jest.mock("@/lib/ai/agent/execution/claude-settings", () => ({
  readHookPreview: jest.fn(),
  subscribeClaudeSettings: async () => () => {},
}))

const snapshot: HookPreview = {
  projectTrusted: false,
  entries: [
    {
      entryId: "hk_1",
      source: "managed",
      origin: "policy.json",
      handlerType: "command",
      matcher: "Bash|Read",
      toolKinds: "execute",
      agents: "worker",
      failClosed: true,
      detached: false,
    },
  ],
  diagnostics: [{ severity: "info", code: "duplicate", source: "user", origin: "user.json" }],
}

beforeEach(() => jest.mocked(readHookPreview).mockReset())

it.each(["PreModelSwitch", "PostModelSwitch"] as const)(
  "leaves %s model filtering to the SDK while still checking local selectors",
  async (event) => {
    const group = { ...snapshot.entries[0]!, toolKinds: null, agents: null, matcher: ".*sonnet.*" }
    jest.mocked(readHookPreview).mockResolvedValue({
      ...snapshot,
      entries: [
        group,
        { ...group, entryId: "hk_2", agents: "teammate" },
        { ...group, entryId: "hk_3", matcher: null },
      ],
    })
    render(<HookPreviewPanel event={event} />)
    fireEvent.click(screen.getByRole("button", { name: "title" }))
    const sample = await screen.findByRole("textbox", { name: "sample" })
    fireEvent.change(sample, {
      target: { value: JSON.stringify({ to_model: "opus", agent_kind: "chat" }) },
    })
    expect(screen.getByText("sdkModelMatcher")).toBeVisible()
    expect(screen.getByText(".*sonnet.*")).toBeVisible()
    expect(screen.getByText("agents")).toBeVisible()
    expect(screen.getByText("match")).toBeVisible()
  }
)

it("resolves a Task subagent before the sample's host identity", async () => {
  jest.mocked(readHookPreview).mockResolvedValue({
    ...snapshot,
    entries: [{ ...snapshot.entries[0]!, agents: "subagent" }],
  })
  render(<HookPreviewPanel event="PreToolUse" />)
  fireEvent.click(screen.getByRole("button", { name: "title" }))
  const sample = await screen.findByRole("textbox", { name: "sample" })
  expect(screen.getByText("agents")).toBeVisible()
  fireEvent.change(sample, {
    target: {
      value: JSON.stringify({
        agent_kind: "chat",
        agent_id: "worker-1",
        agent_type: "reviewer",
        tool_name: "Bash",
      }),
    },
  })
  expect(await screen.findByText("match")).toBeVisible()
  expect(readHookPreview).toHaveBeenCalledTimes(1)
})

it("lazily shows the saved source and tests a sample locally against all three selectors", async () => {
  jest.mocked(readHookPreview).mockResolvedValue(snapshot)
  render(<HookPreviewPanel event="PreToolUse" cwd="/repo" />)
  expect(readHookPreview).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "title" }))
  expect(await screen.findByText("hk_1")).toBeVisible()
  expect(screen.getByText("folderExcluded")).toBeVisible()
  expect(screen.getByText(/policy.json/)).toBeVisible()
  expect(screen.getByText(/user.json/)).toBeVisible()
  expect(screen.getByText("failClosed")).toBeVisible()
  const sample = screen.getByRole("textbox", { name: "sample" })
  for (const [tool_name, agent_kind, expected] of [
    ["Edit", "worker", "matcher"],
    ["Read", "worker", "toolKinds"],
    ["Bash", "other", "agents"],
    ["Bash", "worker", "match"],
  ]) {
    fireEvent.change(sample, { target: { value: JSON.stringify({ tool_name, agent_kind }) } })
    expect(await screen.findByText(expected)).toBeVisible()
  }
  fireEvent.change(sample, { target: { value: "[]" } })
  expect(await screen.findByRole("alert")).toHaveTextContent("invalid")
  expect(screen.queryByText("match")).toBeNull()
  expect(readHookPreview).toHaveBeenCalledTimes(1)
  expect(readHookPreview).toHaveBeenCalledWith("PreToolUse", "/repo")
})

it("retries a failed read and drops a previous folder's entries when the target changes", async () => {
  jest
    .mocked(readHookPreview)
    .mockRejectedValueOnce(new Error("host"))
    .mockResolvedValueOnce(snapshot)
    .mockResolvedValueOnce({ entries: [], diagnostics: [], projectTrusted: true })
  const { rerender } = render(<HookPreviewPanel event="PreToolUse" cwd="/old" />)
  fireEvent.click(screen.getByRole("button", { name: "title" }))
  expect(await screen.findByRole("alert")).toHaveTextContent("failed")
  fireEvent.click(screen.getByRole("button", { name: "refresh" }))
  expect(await screen.findByText("hk_1")).toBeVisible()
  rerender(<HookPreviewPanel event="Stop" cwd="/new" />)
  expect(screen.queryByText("hk_1")).toBeNull()
  expect(await screen.findByText("empty")).toBeVisible()
})

it("evaluates handler-level if permission rules against tool_input in preview simulation", async () => {
  jest.mocked(readHookPreview).mockResolvedValue({
    ...snapshot,
    entries: [
      {
        ...snapshot.entries[0]!,
        agents: null,
        toolKinds: null,
        matcher: "Bash",
        if: "Bash(git push*)",
      },
    ],
  })
  render(<HookPreviewPanel event="PreToolUse" />)
  fireEvent.click(screen.getByRole("button", { name: "title" }))
  const sample = await screen.findByRole("textbox", { name: "sample" })
  fireEvent.change(sample, {
    target: {
      value: JSON.stringify({
        tool_name: "Bash",
        tool_input: { command: "git status" },
        agent_kind: "chat",
      }),
    },
  })
  expect(await screen.findByText("if")).toBeVisible()
  fireEvent.change(sample, {
    target: {
      value: JSON.stringify({
        tool_name: "Bash",
        tool_input: { command: "git push origin main" },
        agent_kind: "chat",
      }),
    },
  })
  expect(await screen.findByText("match")).toBeVisible()
})
