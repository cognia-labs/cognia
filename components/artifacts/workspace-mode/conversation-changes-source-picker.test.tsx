/** @jest-environment jsdom */

import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

jest.mock("@/components/ui/dropdown-menu", () => {
  const React = jest.requireActual<typeof import("react")>("react")
  const RadioValue = React.createContext<string | undefined>(undefined)
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
  return {
    DropdownMenu: Pass,
    DropdownMenuTrigger: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    DropdownMenuContent: ({ children }: { children?: React.ReactNode }) => (
      <div role="menu">{children}</div>
    ),
    DropdownMenuSub: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
    DropdownMenuSubTrigger: ({ children }: { children?: React.ReactNode }) => (
      <div role="menuitem">{children}</div>
    ),
    DropdownMenuSubContent: ({ children }: { children?: React.ReactNode }) => (
      <div role="menu">{children}</div>
    ),
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuRadioGroup: ({
      value,
      children,
    }: {
      value: string
      children?: React.ReactNode
    }) => (
      <RadioValue.Provider value={value}>
        <div role="radiogroup">{children}</div>
      </RadioValue.Provider>
    ),
    DropdownMenuRadioItem: function MockRadioItem({
      value,
      children,
      onSelect,
      disabled,
    }: {
      value: string
      children?: React.ReactNode
      onSelect?: () => void
      disabled?: boolean
    }) {
      const current = React.useContext(RadioValue)
      return (
        <button
          type="button"
          role="menuitemradio"
          aria-checked={current === value}
          disabled={disabled}
          onClick={() => onSelect?.()}
        >
          {children}
        </button>
      )
    },
  }
})

import type { TurnReviewOption } from "@/hooks/git/use-session-turn-reviews"
import type { SessionLedgerRun } from "@/hooks/task-workspace/use-session-ledger-runs"
import type { ConversationChangesSource } from "@/types/review"

import {
  changesSourceKey,
  ConversationChangesSourcePicker,
  defaultChangesSource,
  runSource,
  runsWithoutTurn,
  turnSource,
} from "./conversation-changes-source-picker"

function makeTurn(ordinal: number, over: Partial<TurnReviewOption> = {}): TurnReviewOption {
  return {
    runId: `run:turn-${ordinal}`,
    ordinal,
    ts: ordinal * 1000,
    files: 2,
    added: 10,
    removed: 3,
    prompt: null,
    ...over,
  }
}

function makeLedgerRun(
  runId: string,
  over: { agentId?: string; createdAt?: number; workspaceRoot?: string; taskId?: string } = {}
): SessionLedgerRun {
  const taskId = over.taskId ?? `task:${runId}`
  const createdAt = over.createdAt ?? 1_700_000_000_000
  return {
    task: {
      taskId,
      sessionId: "s1",
      workspaceRoot: over.workspaceRoot ?? `/repo/${runId}`,
      state: "applied",
      revision: 1,
      createdAt,
      expiresAt: createdAt + 10_000,
      pinned: false,
    },
    run: {
      runId,
      taskId,
      parentRunId: null,
      agentId: over.agentId ?? "teammate-a",
      agentKind: "chat",
      executionRoot: `/exec/${runId}`,
      isolationKind: "shadow",
      isolationRef: null,
      workspaceId: null,
      base: { kind: "localHead" },
      workspaceKey: null,
      executionRunId: null,
      traceId: null,
      turnId: null,
      attemptId: null,
      providerAttemptId: null,
      surface: null,
      trackingPolicy: { generatedOutputRoots: [], autoDetect: true },
      baselineRevision: 0,
      state: "ready",
      createdAt,
      settledAt: createdAt + 5,
    },
  }
}

describe("conversation-changes-source-picker pure helpers", () => {
  it("builds stable keys and sources for turns, runs, and conversation", () => {
    expect(changesSourceKey({ kind: "conversation" })).toBe("conversation")
    expect(changesSourceKey({ kind: "turn", runId: "r-1" })).toBe("run:r-1")

    const origin = { kind: "remote" as const, hostId: "host-1" }
    const multiRuns = [
      { runId: "r-1", workspaceRoot: "/a", origin },
      { runId: "r-2", workspaceRoot: "/b", origin },
    ]
    expect(turnSource(makeTurn(1))).toEqual({ kind: "turn", runId: "run:turn-1" })
    expect(turnSource(makeTurn(2, { origin, runs: multiRuns }))).toEqual({
      kind: "turn",
      runId: "run:turn-2",
      origin,
      runs: multiRuns,
    })
    expect(runSource(makeLedgerRun("run:extra"))).toEqual({
      kind: "turn",
      runId: "run:extra",
    })
  })

  it("filters out runs already covered by any turn primary runId or multi-root runs list", () => {
    const r1 = makeLedgerRun("run:turn-1")
    const r2 = makeLedgerRun("run:turn-2")
    const r2Sub = makeLedgerRun("run:turn-2-sub")
    const extra = makeLedgerRun("run:scheduled")

    const turns = [
      makeTurn(2, {
        runId: "run:turn-2",
        runs: [
          { runId: "run:turn-2", workspaceRoot: "/repo/a" },
          { runId: "run:turn-2-sub", workspaceRoot: "/repo/b" },
        ],
      }),
      makeTurn(1, { runId: "run:turn-1" }),
    ]

    expect(runsWithoutTurn([r1, r2, r2Sub, extra], turns)).toEqual([extra])
  })

  it("defaults to latest turn, else latest ledger run, else whole conversation", () => {
    const t2 = makeTurn(2, { origin: { kind: "local" } })
    const t1 = makeTurn(1)
    const oldRun = makeLedgerRun("run:old", { createdAt: 100 })
    const newRun = makeLedgerRun("run:new", { createdAt: 200 })

    expect(defaultChangesSource([t2, t1], [oldRun, newRun])).toEqual({
      kind: "turn",
      runId: "run:turn-2",
      origin: { kind: "local" },
    })
    expect(defaultChangesSource([], [oldRun, newRun])).toEqual({
      kind: "turn",
      runId: "run:new",
    })
    expect(defaultChangesSource([], [])).toEqual({ kind: "conversation" })
  })
})

describe("ConversationChangesSourcePicker", () => {
  it("renders latest turn, earlier turns, other runs (newest first), and whole conversation with callbacks", async () => {
    const user = userEvent.setup()
    const onChange = jest.fn()
    const origin = { kind: "remote" as const, hostId: "h1" }
    const turn2 = makeTurn(2, {
      prompt: "Fix auth",
      origin,
      runs: [{ runId: "run:turn-2", workspaceRoot: "/repo/app", origin }],
    })
    const turn1 = makeTurn(1, { files: 1, added: 4, removed: 2 })
    const otherOld = makeLedgerRun("run:other-1", {
      agentId: "scheduler",
      createdAt: 1_700_000_000_000,
      workspaceRoot: "/repo/old",
    })
    const otherNew = makeLedgerRun("run:other-2", {
      agentId: "teammate",
      createdAt: 1_700_000_060_000,
      workspaceRoot: "/repo/new",
    })

    render(
      <ConversationChangesSourcePicker
        value={{ kind: "conversation" }}
        onChange={onChange}
        turns={[turn2, turn1]}
        otherRuns={[otherOld, otherNew]}
      />
    )

    const trigger = screen.getByRole("button", { name: 'label:{"source":"conversation"}' })
    expect(trigger).toHaveTextContent("conversation")

    // Latest turn selection preserves origin and multi-root runs.
    await user.click(screen.getByRole("menuitemradio", { name: "latestTurn" }))
    expect(onChange).toHaveBeenLastCalledWith({
      kind: "turn",
      runId: "run:turn-2",
      origin,
      runs: turn2.runs,
    })

    // Earlier turns submenu shows prompt-labeled and promptless turns with stats.
    expect(screen.getByRole("menuitem", { name: "earlierTurns" })).toBeInTheDocument()
    const turn2Item = screen.getByRole("menuitemradio", {
      name: /turnWithPrompt:\{"ordinal":2,"prompt":"Fix auth"\}/,
    })
    expect(turn2Item).toHaveTextContent("+10")
    expect(turn2Item).toHaveTextContent("−3")
    await user.click(screen.getByRole("menuitemradio", { name: /turn:\{"ordinal":1\}/ }))
    expect(onChange).toHaveBeenLastCalledWith({ kind: "turn", runId: "run:turn-1" })

    // Other runs submenu renders newest first with workspace root.
    const otherMenuItem = screen.getByRole("menuitem", { name: "otherRuns" })
    expect(otherMenuItem).toBeInTheDocument()
    const otherRunItems = within(otherMenuItem.parentElement as HTMLElement).getAllByRole(
      "menuitemradio"
    )
    expect(otherRunItems).toHaveLength(2)
    expect(otherRunItems[0]).toHaveTextContent("/repo/new")
    expect(otherRunItems[1]).toHaveTextContent("/repo/old")

    await user.click(otherRunItems[0])
    expect(onChange).toHaveBeenLastCalledWith({ kind: "turn", runId: "run:other-2" })

    // Re-selecting the already active conversation source does not invoke onChange.
    onChange.mockClear()
    await user.click(screen.getByRole("menuitemradio", { name: "conversation" }))
    expect(onChange).not.toHaveBeenCalled()
  })

  it("switches to whole conversation when currently viewing a turn", async () => {
    const user = userEvent.setup()
    const onChange = jest.fn()
    const turn1 = makeTurn(1)

    render(
      <ConversationChangesSourcePicker
        value={{ kind: "turn", runId: turn1.runId }}
        onChange={onChange}
        turns={[turn1]}
        otherRuns={[]}
      />
    )

    expect(screen.getByRole("button", { name: 'label:{"source":"latestTurn"}' })).toHaveTextContent(
      "latestTurn"
    )
    expect(screen.queryByRole("menuitem", { name: "earlierTurns" })).toBeNull()
    expect(screen.queryByRole("menuitem", { name: "otherRuns" })).toBeNull()

    await user.click(screen.getByRole("menuitemradio", { name: "conversation" }))
    expect(onChange).toHaveBeenCalledWith({ kind: "conversation" })
  })

  it("disables latest turn when no turns exist and formats trigger labels for earlier, other, and unknown runs", () => {
    const other = makeLedgerRun("run:other", { agentId: "cron-bot", createdAt: 1_700_000_000_000 })
    const { rerender } = render(
      <ConversationChangesSourcePicker
        value={{ kind: "turn", runId: "run:other" }}
        onChange={jest.fn()}
        turns={[]}
        otherRuns={[other]}
        density="touch"
      />
    )

    const latestItem = screen.getByRole("menuitemradio", { name: /latestTurn/ })
    expect(latestItem).toBeDisabled()
    expect(latestItem).toHaveTextContent("noTurns")
    expect(screen.getByRole("button")).toHaveTextContent("cron-bot")

    const unknownSource: ConversationChangesSource = { kind: "turn", runId: "run:missing" }
    rerender(
      <ConversationChangesSourcePicker
        value={unknownSource}
        onChange={jest.fn()}
        turns={[makeTurn(2), makeTurn(1)]}
        otherRuns={[]}
      />
    )
    expect(screen.getByRole("button")).toHaveTextContent("aRun")

    rerender(
      <ConversationChangesSourcePicker
        value={{ kind: "turn", runId: "run:turn-1" }}
        onChange={jest.fn()}
        turns={[makeTurn(2), makeTurn(1)]}
        otherRuns={[]}
      />
    )
    expect(screen.getByRole("button")).toHaveTextContent('turn:{"ordinal":1}')
  })
})
