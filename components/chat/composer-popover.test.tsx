/**
 * @jest-environment jsdom
 */

import { createRef, type ComponentProps, type RefObject } from "react"
import { render, screen, act, fireEvent, waitFor } from "@testing-library/react"
import { ComposerPopover, type ComposerPopoverHandle } from "./composer-popover"
import type { SlashCommand } from "@/lib/slash-commands/builtin"
import type { ComposerTrigger, MentionableWorkflowElement } from "./composer-trigger"
import { useRemoteDocSearch } from "@/hooks/chat/use-remote-doc-search"
import type { RemoteDocSearchState } from "@/hooks/chat/use-remote-doc-search"
import { isWorkspaceSearchReachable, searchWorkspace } from "@/lib/files/workspace-search"
import type { WorkspaceEntry } from "@/lib/files/types"
import { useEntityMentionSearch } from "@/hooks/chat/use-entity-mention-search"
import { buildRouteTargets } from "@/lib/squads/runtime-targets"
import type { RouteOption } from "@/hooks/chat/use-route-targets"
import { resolveComposerPopoverBoundary } from "./composer/composer-popover-boundary"

jest.mock("@/hooks/chat/use-entity-mention-search", () => ({ useEntityMentionSearch: jest.fn() }))
const mockReferenceSessionTitle = jest.fn()
jest.mock("@/lib/chat/mentions/entity-sources", () => ({
  ...jest.requireActual("@/lib/chat/mentions/entity-sources"),
  referenceSessionTitle: (...args: unknown[]) => mockReferenceSessionTitle(...args),
}))
jest.mock("./composer/composer-popover-boundary", () => {
  const actual = jest.requireActual("./composer/composer-popover-boundary")
  return {
    ...actual,
    resolveComposerPopoverBoundary: jest.fn(actual.resolveComposerPopoverBoundary),
  }
})

jest.mock("@/lib/files/workspace-search", () => ({
  isWorkspaceSearchReachable: jest.fn(() => false),
  searchWorkspace: jest.fn(),
}))

const useRemoteDocSearchMock = useRemoteDocSearch as jest.MockedFunction<typeof useRemoteDocSearch>

function docSearchState(overrides: Partial<RemoteDocSearchState> = {}): RemoteDocSearchState {
  return {
    provider: null,
    hostSupported: false,
    reach: { available: false },
    accounts: null,
    connectorAccountId: null,
    setAccountId: jest.fn(),
    items: [],
    loading: false,
    error: null,
    linkOnly: false,
    ...overrides,
  }
}

beforeEach(() => {
  useRemoteDocSearchMock.mockReturnValue(docSearchState())
  jest.mocked(isWorkspaceSearchReachable).mockReturnValue(false)
  jest.mocked(searchWorkspace).mockReset()
  jest.mocked(useEntityMentionSearch).mockReturnValue({
    source: null,
    items: [],
    loading: false,
    error: null,
    reach: null,
    coverage: null,
    settled: true,
    more: false,
    refinements: [],
  })
})

// Stable `t` per the real next-intl contract (its `t` identity is memoized).
// A fresh function each render would churn effect deps (the file-search effect
// lists `t`) and loop — that's a mock artifact, not component behaviour.
jest.mock("next-intl", () => {
  const t = (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key
  return { useTranslations: () => t }
})

jest.mock("@/hooks/chat/use-remote-doc-search", () => ({
  useRemoteDocSearch: jest.fn(),
}))

// Descriptions are blank (except /review) so the secondary description match
// can't pull extra commands into a short-query result — keeps name-ranking
// assertions deterministic. The "diff" test exercises the description path.
const commands = [
  { name: "clear", description: "", scope: "builtin", category: "chat" },
  { name: "compact", description: "", scope: "builtin" },
  { name: "cost", description: "", scope: "builtin" },
  { name: "model", description: "", scope: "builtin" },
  {
    name: "review",
    description: "Inspect the diff",
    scope: "builtin",
    category: "template",
    argumentHint: "<focus area?>",
  },
  {
    name: "permission-mode",
    description: "Set the permission mode",
    scope: "builtin",
    category: "system",
    argumentHint: "<default | acceptEdits | plan | bypassPermissions>",
    argumentOptions: ["default", "acceptEdits", "plan", "bypassPermissions"],
  },
  {
    name: "enum-only",
    description: "Uses a structured enum",
    scope: "builtin",
    params: [
      {
        name: "mode",
        label: "Mode",
        type: "enum",
        options: ["alpha", "beta"],
      },
    ],
  },
] as SlashCommand[]

function slashTrigger(query: string): ComposerTrigger {
  return { kind: "slash", tokenStart: 0, tokenEnd: query.length + 1, query }
}

function slashArgumentTrigger(command: string, query: string): ComposerTrigger {
  const argumentStart = command.length + 2
  return {
    kind: "slash",
    tokenStart: 0,
    tokenEnd: command.length + 1,
    query: command,
    argumentStart,
    argumentEnd: argumentStart + query.length,
    argumentQuery: query,
  }
}

function setup(trigger: ComposerTrigger | null, onPick = jest.fn(), onDismiss = jest.fn()) {
  const anchor = document.createElement("div")
  document.body.appendChild(anchor)
  const ref = createRef<ComposerPopoverHandle>()
  const view = render(
    <ComposerPopover
      ref={ref}
      trigger={trigger}
      cwd={null}
      slashCommands={commands}
      anchor={anchor}
      onPick={onPick}
      onDismiss={onDismiss}
    />
  )
  return { ref, onPick, onDismiss, unmount: view.unmount }
}

function rowTexts(): string[] {
  return screen.getAllByRole("option").map((li) => li.textContent ?? "")
}

describe("ComposerPopover — reference modes", () => {
  function mount(
    kind: ComposerTrigger["kind"],
    extra: Partial<ComponentProps<typeof ComposerPopover>> = {},
    query = ""
  ) {
    const anchor = document.createElement("div")
    document.body.appendChild(anchor)
    const onPick = jest.fn()
    const ref = createRef<ComposerPopoverHandle>()
    const view = render(
      <ComposerPopover
        ref={ref}
        anchor={anchor}
        cwd={null}
        slashCommands={commands}
        onPick={onPick}
        onDismiss={jest.fn()}
        trigger={{ kind, query, tokenStart: 0, tokenEnd: query.length + 1 }}
        {...extra}
      />
    )
    return { ...view, onPick, ref }
  }

  it("filters and picks skills without losing the selected payload", () => {
    const skills = [
      { id: "one", name: "Review", description: "Inspect code" },
      { id: "two", name: "Write" },
    ]
    const view = mount("skill", { chatSkills: skills })
    expect(rowTexts()).toHaveLength(2)
    fireEvent.mouseEnter(screen.getByText("Write").closest("li")!)
    act(() => {
      view.ref.current?.confirm()
    })
    expect(view.onPick).toHaveBeenCalledWith({ kind: "skill", skill: skills[1] })
    view.unmount()
    mount("skill", { chatSkills: skills }, "nomatch")
    expect(screen.getByText(/noSkillMatches/)).toBeInTheDocument()
  })

  it("renders preset metadata and picks the intended preset", () => {
    const presets = [
      {
        id: "one",
        name: "Review",
        content: "review",
        createdAt: 0,
        updatedAt: 0,
        icon: "R",
        description: "Inspect code",
      },
      { id: "two", name: "Write", content: "write", createdAt: 0, updatedAt: 0 },
    ]
    const view = mount("preset", { chatPresets: presets })
    fireEvent.mouseDown(screen.getByText("Write").closest("li")!)
    expect(view.onPick).toHaveBeenCalledWith({ kind: "preset", preset: presets[1] })
    view.unmount()
    mount("preset", { chatPresets: presets }, "nomatch")
    expect(screen.getByText(/noPresetMatches/)).toBeInTheDocument()
  })

  it("filters the explicit agent namespace and confirms the matching subagent", () => {
    const target = {
      id: "reviewer",
      name: "Reviewer",
      handle: "reviewer",
      description: "Review code",
    }
    const view = mount("subagent", { chatAgents: [target] }, "rev")
    expect(screen.getByTestId("subagent-mention-row-reviewer")).toBeInTheDocument()
    act(() => {
      view.ref.current?.confirm()
    })
    expect(view.onPick).toHaveBeenCalledWith({ kind: "subagent", target })
  })

  it.each(["skill", "preset", "subagent", "wfNode", "wfEdge"] as const)(
    "shows an empty state for %s without intercepting confirm",
    (kind) => {
      const view = mount(kind)
      act(() => {
        expect(view.ref.current?.confirm()).toBe(false)
        view.ref.current?.navigate(1)
      })
      expect(view.onPick).not.toHaveBeenCalled()
      expect(screen.queryAllByRole("option")).toHaveLength(0)
    }
  )

  it("keeps saved and repository templates after commands and preserves pick identity", () => {
    const templates = [
      {
        id: "one",
        name: "Saved review",
        body: "review",
        params: [],
        revision: 1,
        description: "A saved prompt",
      },
      {
        id: "two",
        name: "Repository review",
        body: "review",
        params: [],
        revision: 1,
        source: "repo" as const,
        sourcePath: ".cognia/review.md",
      },
    ]
    const view = mount("slash", { chatTemplates: templates })
    const rows = screen.getAllByRole("option").filter((row) => row.hasAttribute("data-index"))
    expect(rows.slice(-2).map((row) => row.textContent)).toEqual([
      expect.stringContaining("Saved review"),
      expect.stringContaining("Repository review"),
    ])
    fireEvent.mouseDown(screen.getByText("Repository review").closest("li")!)
    expect(view.onPick).toHaveBeenCalledWith({ kind: "chatTemplate", template: templates[1] })
  })

  it("renders memory destinations and shell hints", () => {
    const view = mount("memory", {}, "Remember this")
    expect(rowTexts()).toHaveLength(4)
    act(() => {
      view.ref.current?.confirm()
    })
    expect(view.onPick).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "memory", preview: "Remember this" })
    )
    view.unmount()
    mount("bash", { shellEmptyMessage: "No shell host" }, "ls")
    expect(screen.getByText("$ ls")).toBeInTheDocument()
    expect(screen.getByText("No shell host")).toBeInTheDocument()
  })

  it("says why the file memory rows are unavailable", () => {
    const view = mount("memory", { memoryFilesAccess: "remote-host" }, "Remember this")
    // The two store rows keep the preview; the two file rows give the reason.
    expect(screen.getAllByText("Remember this")).toHaveLength(2)
    expect(screen.getAllByText(/remoteHost/)).toHaveLength(2)
    view.unmount()
    mount("memory", {}, "Remember this")
    // A surface that does not say never offers a file write.
    expect(screen.getAllByText(/desktopOnly/)).toHaveLength(2)
  })

  it("offers the file memory rows where the loaded files are reachable", () => {
    mount("memory", { memoryFilesAccess: "available" }, "Remember this")
    expect(screen.getAllByText("Remember this")).toHaveLength(4)
    expect(screen.queryByText(/desktopOnly|remoteHost/)).toBeNull()
  })

  it("renders entity results, selects the right reference, and surfaces read errors", () => {
    const candidate = {
      entityKind: "issue" as const,
      id: "one",
      title: "First issue",
      subtitle: "Open",
      searchText: "first issue",
    }
    const state = {
      source: { entityKind: "issue" as const, prefix: "issue:", snapshot: jest.fn() },
      items: [candidate],
      loading: false,
      error: null,
      reach: null,
      coverage: null,
      settled: true,
      more: false,
      refinements: [],
    }
    jest.mocked(useEntityMentionSearch).mockReturnValue(state)
    const view = mount("entity")
    fireEvent.mouseDown(screen.getByText("First issue").closest("li")!)
    expect(view.onPick).toHaveBeenCalledWith({ kind: "entity", candidate })
    view.unmount()
    jest
      .mocked(useEntityMentionSearch)
      .mockReturnValue({ ...state, items: [], error: "Read failed" })
    mount("entity", {}, "missing")
    expect(screen.getByText("Read failed")).toBeInTheDocument()
  })

  it("says when the history list came from this device's copy instead of the host", () => {
    const candidate = {
      entityKind: "message" as const,
      id: "s1#m1",
      title: "Release prep",
      searchText: "release prep",
    }
    const state = {
      source: { entityKind: "message" as const, prefix: "msg:", snapshot: jest.fn() },
      items: [candidate],
      loading: false,
      error: null,
      reach: "device-copy" as const,
      coverage: null,
      settled: true,
      more: false,
      refinements: [],
    }
    jest.mocked(useEntityMentionSearch).mockReturnValue(state)
    const view = mount("entity")
    expect(screen.getByTestId("composer-entity-device-copy")).toHaveTextContent("entityDeviceCopy")
    // Still pickable: the copy is real, only partial.
    fireEvent.mouseDown(screen.getByText("Release prep").closest("li")!)
    expect(view.onPick).toHaveBeenCalledWith({ kind: "entity", candidate })
    view.unmount()

    jest.mocked(useEntityMentionSearch).mockReturnValue({ ...state, items: [] })
    const empty = mount("entity", {}, "older")
    expect(screen.getByTestId("composer-entity-device-copy")).toBeInTheDocument()
    empty.unmount()

    jest.mocked(useEntityMentionSearch).mockReturnValue({ ...state, reach: null })
    mount("entity")
    expect(screen.queryByTestId("composer-entity-device-copy")).toBeNull()
  })

  // A07/A04: a short or empty list says how much history it was drawn from,
  // rather than reading as "there is nothing more".
  it.each([
    ["indexing", "entityIndexing"],
    ["partial", "entityPartial"],
  ] as const)("says the list was drawn from %s history", (coverage, key) => {
    const state = {
      source: { entityKind: "message" as const, prefix: "msg:", snapshot: jest.fn() },
      items: [],
      loading: false,
      error: null,
      reach: null,
      coverage,
      settled: true,
      more: false,
      refinements: [],
    }
    jest.mocked(useEntityMentionSearch).mockReturnValue(state)
    const view = mount("entity", {}, "kestrel")
    expect(screen.getByTestId("composer-entity-coverage")).toHaveTextContent(key)
    view.unmount()

    // Not for an answer to an earlier query.
    jest.mocked(useEntityMentionSearch).mockReturnValue({ ...state, settled: false })
    const pending = mount("entity", {}, "kestrel")
    expect(screen.queryByTestId("composer-entity-coverage")).toBeNull()
    pending.unmount()

    jest.mocked(useEntityMentionSearch).mockReturnValue({ ...state, coverage: null })
    mount("entity", {}, "kestrel")
    expect(screen.queryByTestId("composer-entity-coverage")).toBeNull()
  })
})

describe("ComposerPopover — file request lifetime", () => {
  beforeEach(() => {
    jest.useFakeTimers()
    jest.mocked(isWorkspaceSearchReachable).mockReturnValue(true)
  })
  afterEach(() => jest.useRealTimers())

  function deferred() {
    let resolve!: (entries: WorkspaceEntry[]) => void
    let reject!: (error: Error) => void
    const promise = new Promise<WorkspaceEntry[]>((yes, no) => {
      resolve = yes
      reject = no
    })
    return { promise, resolve, reject }
  }
  function entries(name: string): WorkspaceEntry[] {
    return [{ relPath: name, absolutePath: `/repo/${name}`, isDir: false, size: 1, mtimeMs: 0 }]
  }
  function fileView() {
    const anchor = document.createElement("div")
    document.body.appendChild(anchor)
    const props = { anchor, slashCommands: commands, onPick: jest.fn(), onDismiss: jest.fn() }
    const node = (cwd: string, query = "a", tokenStart = 0) => (
      <ComposerPopover
        {...props}
        cwd={cwd}
        trigger={{ kind: "file", query, tokenStart, tokenEnd: tokenStart + query.length + 1 }}
      />
    )
    const view = render(node("/first"))
    return {
      ...view,
      close: () => view.rerender(<ComposerPopover {...props} cwd="/first" trigger={null} />),
      update: (cwd: string, query = "a", start = 0) => view.rerender(node(cwd, query, start)),
    }
  }
  const tick = () => act(() => jest.advanceTimersByTime(200))

  it("shows missing-workspace and current search failures without stale rows", async () => {
    jest.mocked(searchWorkspace).mockRejectedValue(new Error("Workspace unavailable"))
    const view = fileView()
    view.update("")
    expect(screen.getByText("workspaceMissing")).toBeInTheDocument()
    expect(searchWorkspace).not.toHaveBeenCalled()
    view.update("/first")
    await tick()
    expect(screen.getByText("Workspace unavailable")).toBeInTheDocument()
    expect(screen.queryAllByRole("option")).toHaveLength(0)
  })

  it("preserves file order and distinguishes directories from file sizes", async () => {
    const files = [
      { ...entries("directory")[0], isDir: true },
      { ...entries("small.ts")[0], size: 1024 },
      { ...entries("large.ts")[0], size: 1024 * 1024 },
    ]
    jest.mocked(searchWorkspace).mockResolvedValue(files)
    const view = fileView()
    view.update("/first", "")
    await tick()
    expect(rowTexts()).toEqual(["directory", "small.ts1.0 KB", "large.ts1.0 MB"])
  })

  it("does not repeat a search when only the token position changes", async () => {
    jest.mocked(searchWorkspace).mockResolvedValue(entries("a.ts"))
    const view = fileView()
    await tick()
    view.update("/first", "a", 10)
    await tick()
    expect(searchWorkspace).toHaveBeenCalledTimes(1)
    expect(screen.getByText("a.ts")).toBeInTheDocument()
  })

  it("ignores an older workspace response for the same query", async () => {
    const old = deferred()
    const current = deferred()
    jest
      .mocked(searchWorkspace)
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(current.promise)
    const view = fileView()
    await tick()
    view.update("/second")
    await tick()
    await act(async () => current.resolve(entries("current.ts")))
    await act(async () => old.resolve(entries("stale.ts")))
    expect(screen.getByText("current.ts")).toBeInTheDocument()
    expect(screen.queryByText("stale.ts")).not.toBeInTheDocument()
  })

  it("ignores a rejected request after typing away and back to the same query", async () => {
    const old = deferred()
    jest
      .mocked(searchWorkspace)
      .mockReturnValueOnce(old.promise)
      .mockResolvedValue(entries("current.ts"))
    const view = fileView()
    await tick()
    view.update("/first", "b")
    view.update("/first", "a")
    await tick()
    await act(async () => old.reject(new Error("stale failure")))
    expect(screen.getByText("current.ts")).toBeInTheDocument()
    expect(screen.queryByText("stale failure")).not.toBeInTheDocument()
  })

  it("ignores a pending response after closing and reopening the file picker", async () => {
    const old = deferred()
    jest
      .mocked(searchWorkspace)
      .mockReturnValueOnce(old.promise)
      .mockResolvedValue(entries("current.ts"))
    const view = fileView()
    await tick()
    view.close()
    view.update("/first")
    await tick()
    await act(async () => old.resolve(entries("stale.ts")))
    expect(screen.getByText("current.ts")).toBeInTheDocument()
    expect(screen.queryByText("stale.ts")).not.toBeInTheDocument()
  })
})

describe("ComposerPopover — slash fuzzy ranking", () => {
  it("restores the composer query after leaving the popover search field", () => {
    setup(slashTrigger("co"))
    const search = screen.getByRole("searchbox")
    fireEvent.focus(search)
    fireEvent.change(search, { target: { value: "review" } })
    expect(search).toHaveValue("review")
    expect(rowTexts()).toHaveLength(1)
    fireEvent.blur(search)
    expect(search).toHaveValue("co")
    expect(rowTexts()).toHaveLength(2)
  })

  it("renders nothing when there is no trigger", () => {
    setup(null)
    expect(screen.queryAllByRole("option")).toHaveLength(0)
  })

  it("fuzzy-filters and ranks the best slash match first", () => {
    setup(slashTrigger("co"))
    const texts = rowTexts()
    // Only "cost" and "compact" are subsequences of "co"; shorter prefix wins.
    expect(texts).toHaveLength(2)
    expect(texts[0]).toContain("/cost")
    expect(texts[1]).toContain("/compact")
    expect(texts.some((t) => t.includes("/clear"))).toBe(false)
  })

  it("matches against the description as a secondary source", () => {
    setup(slashTrigger("diff"))
    const texts = rowTexts()
    // No command name contains "diff"; only /review's description does.
    expect(texts).toHaveLength(1)
    expect(texts[0]).toContain("/review")
  })

  it("shows the no-match empty message when nothing matches", () => {
    setup(slashTrigger("zzzzz"))
    expect(screen.queryAllByRole("option")).toHaveLength(0)
    expect(screen.getByText(/noCommandMatches/)).toBeInTheDocument()
  })

  it("matches the composer width without an arbitrary desktop cap", () => {
    setup(slashTrigger(""))
    const content = screen.getByRole("dialog")
    expect(content.className).toContain("var(--radix-popper-anchor-width)")
    expect(content.className).not.toContain("max-w-[480px]")
  })

  it("caps itself to the room Radix measured above the composer and scrolls the list inside", () => {
    // With the keyboard open the space above the composer is short; the panel
    // used to keep its natural height and run over the header.
    setup(slashTrigger(""))
    const content = screen.getByRole("dialog")
    expect(content.className).toContain("max-h-[var(--radix-popover-content-available-height)]")
    expect(content.className).toContain("flex-col")
    const list = screen.getByRole("listbox")
    expect(list.className).toContain("overflow-y-auto")
    expect(list.className).toContain("min-h-14")
    // The multi-command tip collapses whole when the cap gets short.
    const tip = content.querySelector("[data-slot='composer-popover-tip']") as HTMLElement
    expect(tip.className).toContain("max-h-[calc((var(--radix-popover-content-available-height")
    expect(tip.className).toContain("overflow-hidden")
  })

  it("bounds itself by the composer's clipping ancestor, resolved from the anchor", () => {
    const resolve = resolveComposerPopoverBoundary as jest.Mock
    resolve.mockClear()
    setup(slashTrigger(""))
    expect(resolve).toHaveBeenCalledWith(expect.any(HTMLElement))
  })

  it("offers a dedicated search that matches command descriptions", async () => {
    setup(slashTrigger(""))

    const search = screen.getByRole("searchbox", { name: "searchAria" })
    fireEvent.change(search, { target: { value: "diff" } })

    await waitFor(() => expect(rowTexts()).toHaveLength(1))
    expect(rowTexts()[0]).toContain("/review")
  })

  it("supports navigation, selection, and dismissal from the search field", async () => {
    const onPick = jest.fn()
    const onDismiss = jest.fn()
    setup(slashTrigger(""), onPick, onDismiss)

    const search = screen.getByRole("searchbox", { name: "searchAria" })
    fireEvent.change(search, { target: { value: "co" } })
    await waitFor(() => expect(rowTexts()).toHaveLength(2))

    fireEvent.keyDown(search, { key: "ArrowDown" })
    fireEvent.keyDown(search, { key: "Enter" })
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "slash",
        command: expect.objectContaining({ name: "compact" }),
      })
    )

    fireEvent.keyDown(search, { key: "Escape" })
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it("keeps entrance motion decorative under reduced-motion preferences", () => {
    setup(slashTrigger(""))
    expect(screen.getByRole("dialog").className).toContain("motion-reduce:animate-none")
  })

  it("explains how to compose multiple commands", () => {
    setup(slashTrigger(""))
    expect(screen.getByText("multiCommandHint")).toBeInTheDocument()
  })

  it("uses category-specific command icons and structured argument tokens", () => {
    setup(slashTrigger("review"))
    expect(document.querySelector('[data-command-icon="template"]')).not.toBeNull()
    expect(screen.getByText("focus area?")).toHaveAttribute("data-slot", "command-argument")
  })

  it("suggests and keyboard-selects matching options for the first command argument", async () => {
    const onPick = jest.fn()
    const { ref } = setup(slashArgumentTrigger("permission-mode", "p"), onPick)

    await waitFor(() => expect(rowTexts()).toEqual(["plan", "bypassPermissions", "acceptEdits"]))
    act(() => ref.current?.confirm())
    expect(onPick).toHaveBeenCalledWith({
      kind: "slashArgument",
      command: expect.objectContaining({ name: "permission-mode" }),
      value: "plan",
      replaceStart: 17,
      replaceEnd: 18,
    })
  })

  it("falls back to enum param options and shows a useful no-match state", () => {
    const { unmount } = setup(slashArgumentTrigger("enum-only", "b"))
    expect(rowTexts()).toEqual(["beta"])
    unmount()

    setup(slashArgumentTrigger("permission-mode", "zzz"))
    expect(
      screen.getByText((content) => content.startsWith("noArgumentMatches"))
    ).toBeInTheDocument()
  })
})

const wfElements: MentionableWorkflowElement[] = [
  {
    type: "node",
    id: "n_a",
    label: "Draft issue",
    kind: "ai.prompt",
    sublabel: "ai.prompt",
    searchText: "n_a draft issue ai.prompt",
  },
  {
    type: "node",
    id: "n_b",
    label: "Split path",
    kind: "flow.branch",
    sublabel: "flow.branch",
    searchText: "n_b split path flow.branch",
  },
  {
    type: "edge",
    id: "e_1",
    label: "A → B",
    kind: "default",
    sublabel: "A → B",
    searchText: "e_1 a → b default",
  },
]

function wfTrigger(kind: "wfNode" | "wfEdge", query: string): ComposerTrigger {
  return { kind, tokenStart: 0, tokenEnd: query.length + 1, query }
}

function setupWf(
  trigger: ComposerTrigger,
  handlers: { onPick?: jest.Mock; onHighlightElement?: jest.Mock } = {}
) {
  const onPick = handlers.onPick ?? jest.fn()
  const onHighlightElement = handlers.onHighlightElement ?? jest.fn()
  const anchor = document.createElement("div")
  document.body.appendChild(anchor)
  const ref = createRef<ComposerPopoverHandle>()
  render(
    <ComposerPopover
      ref={ref}
      trigger={trigger}
      cwd={null}
      slashCommands={commands}
      anchor={anchor}
      workflowElements={wfElements}
      onHighlightElement={onHighlightElement}
      onPick={onPick}
      onDismiss={jest.fn()}
    />
  )
  return { ref, onPick, onHighlightElement }
}

describe("ComposerPopover — workflow node/edge picker", () => {
  it("lists only nodes for a wfNode trigger", () => {
    setupWf(wfTrigger("wfNode", ""))
    const texts = rowTexts()
    expect(texts.some((t) => t.includes("Draft issue"))).toBe(true)
    expect(texts.some((t) => t.includes("Split path"))).toBe(true)
    expect(texts.some((t) => t.includes("A → B"))).toBe(false)
  })

  it("lists only edges for a wfEdge trigger", () => {
    setupWf(wfTrigger("wfEdge", ""))
    const texts = rowTexts()
    expect(texts.some((t) => t.includes("A → B"))).toBe(true)
    expect(texts.some((t) => t.includes("Draft issue"))).toBe(false)
  })

  it("fuzzy-filters nodes by query", () => {
    setupWf(wfTrigger("wfNode", "split"))
    const texts = rowTexts()
    expect(texts).toHaveLength(1)
    expect(texts[0]).toContain("Split path")
  })

  it("shows the empty message when no nodes match", () => {
    setupWf(wfTrigger("wfNode", "zzzzz"))
    expect(screen.queryAllByRole("option")).toHaveLength(0)
    expect(screen.getByText(/noWorkflowNodeMatches/)).toBeInTheDocument()
  })

  it("reports the highlighted element via onHighlightElement", () => {
    const { onHighlightElement } = setupWf(wfTrigger("wfNode", ""))
    // Mount highlights row 0 (the first node).
    expect(onHighlightElement).toHaveBeenCalledWith(wfElements[0])
  })

  it("picks a wfElement item on confirm", () => {
    const { ref, onPick } = setupWf(wfTrigger("wfNode", ""))
    act(() => {
      ref.current?.confirm()
    })
    expect(onPick).toHaveBeenCalledWith({ kind: "wfElement", element: wfElements[0] })
  })
})

describe("ComposerPopover — a record taken as text", () => {
  const prompt = {
    entityKind: "prompt" as const,
    id: "s1#m1",
    title: "tag the release then push",
    subtitle: "Release prep · 2026-09-02",
    searchText: "tag the release then push",
    insertText: "tag the release\nthen push",
  }
  const issue = {
    entityKind: "issue" as const,
    id: "one",
    title: "First issue",
    searchText: "first issue",
  }

  function mountEntities(items: (typeof prompt | typeof issue)[]) {
    jest.mocked(useEntityMentionSearch).mockReturnValue({
      source: { entityKind: "prompt", prefix: "prompt:", snapshot: jest.fn() },
      items,
      loading: false,
      error: null,
      reach: null,
      coverage: null,
      settled: true,
      more: false,
      refinements: [],
    })
    return setup({ kind: "entity", namespace: "prompt:", query: "", tokenStart: 0, tokenEnd: 8 })
  }

  // A02: the rows on screen answer the query before the last keystroke. Enter
  // used to stage the first of them — a record the user had typed past.
  it("does not stage a row from an earlier query while the current one is unanswered", () => {
    jest.mocked(useEntityMentionSearch).mockReturnValue({
      source: { entityKind: "prompt", prefix: "prompt:", snapshot: jest.fn() },
      items: [prompt],
      loading: true,
      error: null,
      reach: null,
      coverage: null,
      settled: false,
      more: false,
      refinements: [],
    })
    const { ref, onPick } = setup({
      kind: "entity",
      namespace: "prompt:",
      query: "push",
      tokenStart: 0,
      tokenEnd: 12,
    })
    expect(ref.current!.isPending()).toBe(true)
    let picked = true
    act(() => {
      picked = ref.current!.confirm()
    })
    expect(picked).toBe(false)
    expect(onPick).not.toHaveBeenCalled()
  })

  it("is not pending once the current query has its answer", () => {
    const { ref } = mountEntities([prompt])
    expect(ref.current!.isPending()).toBe(false)
  })

  it("stages the chip on a plain Enter", () => {
    const { ref, onPick } = mountEntities([prompt])
    act(() => {
      ref.current!.confirm()
    })
    expect(onPick).toHaveBeenCalledWith({ kind: "entity", candidate: prompt })
  })

  it("takes the row as text on ⌥↵", () => {
    const { ref, onPick } = mountEntities([prompt])
    let picked = false
    act(() => {
      picked = ref.current!.confirm({ alternate: true })
    })
    expect(picked).toBe(true)
    expect(onPick).toHaveBeenCalledWith({ kind: "entity", candidate: prompt, mode: "text" })
  })

  // The modifier must never turn a working Enter into nothing.
  it("picks a row with no text the ordinary way on ⌥↵", () => {
    const { ref, onPick } = mountEntities([issue])
    act(() => {
      ref.current!.confirm({ alternate: true })
    })
    expect(onPick).toHaveBeenCalledWith({ kind: "entity", candidate: issue })
  })

  it("offers an insert button that does not also stage the row beneath it", () => {
    const { onPick } = mountEntities([prompt, issue])
    const buttons = screen.getAllByRole("button", { name: /^entityInsertAction/ })
    // Only the row that carries words gets one.
    expect(buttons).toHaveLength(1)
    expect(buttons[0]).toHaveAccessibleName(
      `entityInsertAction:${JSON.stringify({ title: prompt.title })}`
    )
    fireEvent.mouseDown(buttons[0]!)
    expect(onPick).toHaveBeenCalledTimes(1)
    expect(onPick).toHaveBeenCalledWith({ kind: "entity", candidate: prompt, mode: "text" })
  })

  it("names both keys only while a row can be taken as text", () => {
    const view = mountEntities([prompt])
    const hint = screen.getByTestId("composer-entity-insert-hint")
    expect(hint).toHaveTextContent("entityReferenceHint")
    expect(hint).toHaveTextContent("entityInsertHint")
    view.unmount()
    mountEntities([issue])
    expect(screen.queryByTestId("composer-entity-insert-hint")).toBeNull()
  })
})

describe("ComposerPopover — keyboard navigation handle", () => {
  it("confirm() picks the highlighted (first) item", () => {
    const { ref, onPick } = setup(slashTrigger("co"))
    let picked = false
    act(() => {
      picked = ref.current!.confirm()
    })
    expect(picked).toBe(true)
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "slash",
        command: expect.objectContaining({ name: "cost" }),
      })
    )
  })

  it("navigate() moves the highlight before confirming", () => {
    const { ref, onPick } = setup(slashTrigger("co"))
    act(() => {
      ref.current!.navigate(1)
    })
    act(() => {
      ref.current!.confirm()
    })
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "slash",
        command: expect.objectContaining({ name: "compact" }),
      })
    )
  })

  it("navigate() wraps around the list", () => {
    const { ref, onPick } = setup(slashTrigger("co"))
    act(() => {
      ref.current!.navigate(-1)
    })
    act(() => {
      ref.current!.confirm()
    })
    // Wrapping up from index 0 lands on the last item ("compact").
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "slash",
        command: expect.objectContaining({ name: "compact" }),
      })
    )
  })

  it("confirm() returns false when the list is empty", () => {
    const { ref, onPick } = setup(slashTrigger("zzzzz"))
    let picked = true
    act(() => {
      picked = ref.current!.confirm()
    })
    expect(picked).toBe(false)
    expect(onPick).not.toHaveBeenCalled()
  })
})

describe("ComposerPopover — combined @ panel (subagents + files)", () => {
  const chatAgents = [
    {
      id: "workflow-designer",
      name: "Workflow Designer",
      description: "Designs flows",
      handle: "workflow-designer",
    },
    {
      id: "template:my-reviewer",
      name: "My Reviewer",
      description: "Reviews code",
      model: "opus",
      handle: "my-reviewer",
    },
  ]

  function fileTrigger(query: string): ComposerTrigger {
    return { kind: "file", tokenStart: 0, tokenEnd: query.length + 1, query }
  }

  function setupCombined(query: string, onPick = jest.fn()) {
    const anchor = document.createElement("div")
    document.body.appendChild(anchor)
    const ref = createRef<ComposerPopoverHandle>()
    render(
      <ComposerPopover
        ref={ref}
        trigger={fileTrigger(query)}
        cwd={null}
        slashCommands={commands}
        anchor={anchor}
        chatAgents={chatAgents}
        onPick={onPick}
        onDismiss={jest.fn()}
      />
    )
    return { ref, onPick }
  }

  it("lists matching subagents under an Agents section header", () => {
    setupCombined("")
    // Both agents render as @handle rows.
    expect(screen.getByTestId("subagent-mention-row-workflow-designer")).toBeInTheDocument()
    expect(screen.getByTestId("subagent-mention-row-template:my-reviewer")).toBeInTheDocument()
    // Agents section header is rendered (mocked t returns the key). The Files
    // header only appears once file results exist (needs a live workspace).
    expect(screen.getByText("agentsSection")).toBeInTheDocument()
  })

  it("fuzzy-filters the agent section by the @handle query", () => {
    setupCombined("rev")
    expect(screen.queryByTestId("subagent-mention-row-workflow-designer")).not.toBeInTheDocument()
    expect(screen.getByTestId("subagent-mention-row-template:my-reviewer")).toBeInTheDocument()
  })

  it("confirm() picks the highlighted subagent (flat keyboard nav across the panel)", () => {
    const { ref, onPick } = setupCombined("")
    act(() => {
      ref.current!.confirm()
    })
    expect(onPick).toHaveBeenCalledWith({
      kind: "subagent",
      target: expect.objectContaining({ id: "workflow-designer", handle: "workflow-designer" }),
    })
  })

  it("does not show section headers when there are no subagents", () => {
    const anchor = document.createElement("div")
    document.body.appendChild(anchor)
    render(
      <ComposerPopover
        ref={createRef<ComposerPopoverHandle>()}
        trigger={fileTrigger("")}
        cwd={null}
        slashCommands={commands}
        anchor={anchor}
        chatAgents={[]}
        onPick={jest.fn()}
        onDismiss={jest.fn()}
      />
    )
    expect(screen.queryByText("agentsSection")).not.toBeInTheDocument()
  })
})

describe("ComposerPopover — team members in the combined @ panel", () => {
  // A team room used to fall through to the file-only picker, so desktop had
  // no `@` completion for the people in the room at all.
  const members = [
    { id: "char_a", name: "Ana", description: "Reads the spec", avatarColor: "#f00" },
    { id: "char_b", name: "Ben", description: "Writes the code", avatarColor: "#0f0" },
  ] as never

  function fileTrigger(query: string): ComposerTrigger {
    return { kind: "file", tokenStart: 0, tokenEnd: query.length + 1, query }
  }

  function setupMembers(
    query: string,
    extra: Partial<ComponentProps<typeof ComposerPopover>> = {}
  ) {
    const anchor = document.createElement("div")
    document.body.appendChild(anchor)
    const ref = createRef<ComposerPopoverHandle>()
    const onPick = jest.fn()
    render(
      <ComposerPopover
        ref={ref}
        trigger={fileTrigger(query)}
        cwd={null}
        slashCommands={commands}
        anchor={anchor}
        teamMembers={members}
        onPick={onPick}
        onDismiss={jest.fn()}
        {...extra}
      />
    )
    return { ref, onPick }
  }

  it("lists the room's members under a Members section header", () => {
    setupMembers("")
    expect(screen.getByText("Ana")).toBeInTheDocument()
    expect(screen.getByText("Ben")).toBeInTheDocument()
    expect(screen.getByText("membersSection")).toBeInTheDocument()
  })

  it("fuzzy-filters members by name", () => {
    setupMembers("be")
    expect(screen.queryByText("Ana")).not.toBeInTheDocument()
    expect(screen.getByText("Ben")).toBeInTheDocument()
  })

  it("shows each member's role in this team when the slot assigns one", () => {
    setupMembers("", { teamMemberRoleById: new Map([["char_a", "Critic"]]) })
    expect(screen.getByText("Critic")).toBeInTheDocument()
  })

  it("picks a member as its own kind, never as a subagent", () => {
    const { ref, onPick } = setupMembers("")
    act(() => {
      ref.current!.confirm()
    })
    expect(onPick).toHaveBeenCalledWith({
      kind: "member",
      target: expect.objectContaining({ id: "char_a", name: "Ana" }),
    })
  })

  it("puts members above subagents, because in a room they are what you want", () => {
    const { ref, onPick } = setupMembers("", {
      chatAgents: [
        { id: "sub_1", name: "Workflow Designer", description: "d", handle: "workflow-designer" },
      ],
    })
    act(() => {
      ref.current!.confirm()
    })
    expect(onPick.mock.calls[0][0].kind).toBe("member")
  })

  it("renders section headers for a room with members and no subagents", () => {
    // `hasSubagentSection` used to gate every header on a subagent existing, so
    // a team room's members and files ran together with no separator.
    setupMembers("")
    expect(screen.getByText("membersSection")).toBeInTheDocument()
  })

  it("shows no members section outside a team room", () => {
    const anchor = document.createElement("div")
    document.body.appendChild(anchor)
    render(
      <ComposerPopover
        ref={createRef<ComposerPopoverHandle>()}
        trigger={fileTrigger("")}
        cwd={null}
        slashCommands={commands}
        anchor={anchor}
        onPick={jest.fn()}
        onDismiss={jest.fn()}
      />
    )
    expect(screen.queryByText("membersSection")).not.toBeInTheDocument()
  })

  it("lists files only when the user typed the explicit @file: namespace", () => {
    const anchor = document.createElement("div")
    document.body.appendChild(anchor)
    render(
      <ComposerPopover
        ref={createRef<ComposerPopoverHandle>()}
        trigger={{ kind: "file", tokenStart: 0, tokenEnd: 6, query: "", namespace: "file:" }}
        cwd={null}
        slashCommands={commands}
        anchor={anchor}
        teamMembers={members}
        onPick={jest.fn()}
        onDismiss={jest.fn()}
      />
    )
    expect(screen.queryByText("Ana")).not.toBeInTheDocument()
  })
})

describe("ComposerPopover — route targets at the leading @", () => {
  const routeTargets = buildRouteTargets({
    squads: [
      {
        team: { id: "s1", name: "Platform" },
        teammates: [
          {
            id: "tm-1",
            teamId: "s1",
            name: "Critic",
            description: "Pokes holes",
            config: {},
          } as never,
        ],
      },
    ],
  })
  const routeOptions: RouteOption[] = [
    {
      target: routeTargets[0],
      lane: { ok: true, runtimeRef: { kind: "builtin", engine: "claude-agent-sdk" } },
    },
    { target: routeTargets[1], lane: { ok: false, reason: "not-configured", runtime: "codex" } },
    {
      target: routeTargets[2],
      lane: { ok: true, runtimeRef: { kind: "builtin", engine: "claude-agent-sdk" } },
    },
  ]

  function setupRoutes(
    trigger: ComposerTrigger,
    extra: Partial<ComponentProps<typeof ComposerPopover>> = {}
  ) {
    const anchor = document.createElement("div")
    document.body.appendChild(anchor)
    const ref = createRef<ComposerPopoverHandle>()
    const onPick = jest.fn()
    render(
      <ComposerPopover
        ref={ref}
        trigger={trigger}
        cwd={null}
        slashCommands={commands}
        anchor={anchor}
        routeOptions={routeOptions}
        chatAgents={[
          { id: "sub_1", name: "Workflow Designer", description: "d", handle: "workflow-designer" },
        ]}
        onPick={onPick}
        onDismiss={jest.fn()}
        {...extra}
      />
    )
    return { ref, onPick }
  }

  const at = (query: string): ComposerTrigger => ({
    kind: "file",
    tokenStart: 0,
    tokenEnd: query.length + 1,
    query,
  })

  it("leads with the runtimes and the Squad members, each under its own header", () => {
    setupRoutes(at(""))
    // Headers are aria-hidden, so read every `li` rather than the option role.
    const texts = Array.from(document.body.querySelectorAll("li")).map((li) => li.textContent)
    expect(texts[0]).toBe("runtimesSection")
    expect(texts[1]).toContain("@claude")
    expect(texts[2]).toContain("@codex")
    expect(texts[3]).toBe("squadMembersSection")
    expect(texts[4]).toContain("@critic")
    expect(texts[4]).toContain("Platform")
    expect(texts[5]).toBe("agentsSection")
    expect(screen.getByTestId("subagent-mention-row-sub_1")).toBeInTheDocument()
  })

  it("dims a runtime that cannot run here and keeps the others ready", () => {
    setupRoutes(at(""))
    expect(screen.getByTestId("agent-mention-row-__virtual_codex__")).toHaveAttribute(
      "data-unavailable",
      "true"
    )
    expect(screen.getByTestId("agent-mention-row-__virtual_claude__")).not.toHaveAttribute(
      "data-unavailable"
    )
  })

  it("filters by the handle being typed and picks the route with its lane", () => {
    const { ref, onPick } = setupRoutes(at("cod"))
    expect(screen.queryByTestId("agent-mention-row-__virtual_claude__")).toBeNull()
    act(() => {
      ref.current!.confirm()
    })
    expect(onPick).toHaveBeenCalledWith({
      kind: "agent",
      target: expect.objectContaining({ handle: "codex" }),
      lane: { ok: false, reason: "not-configured", runtime: "codex" },
    })
  })

  it("offers no routes under the explicit @file: namespace", () => {
    setupRoutes({ kind: "file", tokenStart: 0, tokenEnd: 6, query: "", namespace: "file:" })
    expect(screen.queryByTestId("agent-mention-row-__virtual_claude__")).toBeNull()
  })

  it("offers no routes when the composer passes none (a mid-sentence @)", () => {
    setupRoutes(at(""), { routeOptions: undefined })
    expect(screen.queryByText("runtimesSection")).toBeNull()
    expect(screen.queryByTestId("agent-mention-row-__virtual_codex__")).toBeNull()
  })
})

describe("ComposerPopover — @skill: / @preset: namespaced pickers", () => {
  const chatSkills = [
    { id: "sk_a", name: "Concise", description: "Short answers" },
    { id: "sk_b", name: "Cite sources", description: "Cite everything" },
  ]
  const chatPresets = [
    { id: "p1", name: "Coding", description: "Engineering preset" },
    { id: "p2", name: "Writing", description: "Prose preset" },
  ] as unknown as React.ComponentProps<typeof ComposerPopover>["chatPresets"]

  function setupNamespaced(kind: "skill" | "preset", query: string, onPick = jest.fn()) {
    const anchor = document.createElement("div")
    document.body.appendChild(anchor)
    const ref = createRef<ComposerPopoverHandle>()
    render(
      <ComposerPopover
        ref={ref}
        trigger={{ kind, tokenStart: 0, tokenEnd: query.length + 1, query }}
        cwd={null}
        slashCommands={commands}
        anchor={anchor}
        chatSkills={chatSkills}
        chatPresets={chatPresets}
        onPick={onPick}
        onDismiss={jest.fn()}
      />
    )
    return { ref, onPick }
  }

  it("explains that multiple skills can be attached", () => {
    setupNamespaced("skill", "")
    expect(screen.getByText("multiSkillHint")).toBeInTheDocument()
  })

  it("lists enabled skills and fuzzy-filters by name", () => {
    setupNamespaced("skill", "")
    expect(rowTexts().some((t) => t.includes("Concise"))).toBe(true)
    expect(rowTexts().some((t) => t.includes("Cite sources"))).toBe(true)
  })

  it("confirm() picks a skill item (enable on pick, no text)", () => {
    const { ref, onPick } = setupNamespaced("skill", "cite")
    act(() => ref.current!.confirm())
    expect(onPick).toHaveBeenCalledWith({
      kind: "skill",
      skill: expect.objectContaining({ id: "sk_b", name: "Cite sources" }),
    })
  })

  it("lists presets and confirm() picks one", () => {
    const { ref, onPick } = setupNamespaced("preset", "writ")
    expect(rowTexts().some((t) => t.includes("Writing"))).toBe(true)
    act(() => ref.current!.confirm())
    expect(onPick).toHaveBeenCalledWith({
      kind: "preset",
      preset: expect.objectContaining({ id: "p2", name: "Writing" }),
    })
  })

  it("shows the empty message when no skills are available", () => {
    const anchor = document.createElement("div")
    document.body.appendChild(anchor)
    render(
      <ComposerPopover
        ref={createRef<ComposerPopoverHandle>()}
        trigger={{ kind: "skill", tokenStart: 0, tokenEnd: 1, query: "" }}
        cwd={null}
        slashCommands={commands}
        anchor={anchor}
        chatSkills={[]}
        onPick={jest.fn()}
        onDismiss={jest.fn()}
      />
    )
    expect(screen.getByText("noSkills")).toBeInTheDocument()
  })
})

describe("ComposerPopover — highlight, grouping & pinning", () => {
  function setupSlash(
    trigger: ComposerTrigger | null,
    extra: Partial<React.ComponentProps<typeof ComposerPopover>> = {}
  ) {
    const anchor = document.createElement("div")
    document.body.appendChild(anchor)
    const ref = createRef<ComposerPopoverHandle>()
    const onPick = (extra.onPick as jest.Mock) ?? jest.fn()
    render(
      <ComposerPopover
        ref={ref}
        trigger={trigger}
        cwd={null}
        slashCommands={commands}
        anchor={anchor}
        onPick={onPick}
        onDismiss={jest.fn()}
        {...extra}
      />
    )
    return { ref, onPick }
  }

  it("highlights the matched characters in a row name", () => {
    setupSlash(slashTrigger("co"))
    // "cost" row → "co" wrapped in a <mark>.
    const marks = document.querySelectorAll("mark")
    expect(Array.from(marks).some((m) => m.textContent === "co")).toBe(true)
  })

  it("renders Pinned / Recent / category section headers for an empty query", () => {
    setupSlash(slashTrigger(""), {
      pinnedCommands: ["model"],
      recentCommands: ["cost"],
      onTogglePin: jest.fn(),
    })
    expect(screen.getByText("Pinned")).toBeInTheDocument()
    expect(screen.getByText("Recent")).toBeInTheDocument()
    // Remaining uncategorized commands fall under "Other".
    expect(screen.getByText("Other")).toBeInTheDocument()
  })

  it("gives section headers consistent separation from the preceding group", () => {
    setupSlash(slashTrigger(""), {
      pinnedCommands: ["model"],
      recentCommands: ["cost"],
      onTogglePin: jest.fn(),
    })

    const headers = ["Pinned", "Recent", "Other"].map((label) =>
      screen.getByText(label).closest("li")
    )
    expect(headers.every(Boolean)).toBe(true)
    for (const header of headers) {
      expect(header).toHaveClass("mt-2", "py-1.5")
      expect(header).not.toHaveClass("first:mt-0")
    }
  })

  it("pins section headers as opaque bars and clears them for scrolled rows", () => {
    setupSlash(slashTrigger(""), {
      pinnedCommands: ["model"],
      recentCommands: ["cost"],
      onTogglePin: jest.fn(),
    })

    // A stuck header must read as a bar: opaque surface, bottom rule, painted
    // above the rows sliding beneath. A translucent band lets a half-covered
    // row bleed through and reads as a broken empty strip.
    for (const label of ["Pinned", "Recent", "Other"]) {
      const header = screen.getByText(label).closest("li")
      expect(header).toHaveClass("sticky", "top-0", "z-10", "border-b", "bg-popover")
      expect(header).not.toHaveClass("bg-popover/95", "backdrop-blur-sm")
    }

    // scrollIntoView tops a row at scroll-margin — ~40px clears the ~35px
    // stuck header so the row's name line is never parked underneath it.
    const rows = document.querySelectorAll("li[data-index]")
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect(row).toHaveClass("scroll-mt-10")
    }
  })

  it("keyboard nav skips headers — confirm() at index 0 picks the pinned command", () => {
    const { ref, onPick } = setupSlash(slashTrigger(""), {
      pinnedCommands: ["model"],
      recentCommands: ["cost"],
      onTogglePin: jest.fn(),
    })
    act(() => {
      ref.current!.confirm()
    })
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "slash",
        command: expect.objectContaining({ name: "model" }),
        group: "pinned",
      })
    )
  })

  it("renders a pin button that toggles without picking the command", () => {
    const onTogglePin = jest.fn()
    const onPick = jest.fn()
    setupSlash(slashTrigger(""), { onTogglePin, onPick })
    // Pin a command via its aria-label (mocked t echoes the key + params).
    const pinButtons = screen.getAllByRole("button", { name: /pinAction/ })
    expect(pinButtons.length).toBeGreaterThan(0)
    act(() => {
      pinButtons[0].dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
    })
    expect(onTogglePin).toHaveBeenCalledTimes(1)
    // The mousedown must NOT bubble into a row pick.
    expect(onPick).not.toHaveBeenCalled()
  })

  it("shows an unpin affordance for an already-pinned command", () => {
    setupSlash(slashTrigger(""), {
      pinnedCommands: ["model"],
      onTogglePin: jest.fn(),
    })
    expect(screen.getAllByRole("button", { name: /unpinAction/ }).length).toBeGreaterThan(0)
  })
})

describe("ComposerPopover — remote documents", () => {
  const provider = { id: "lark", mentionPrefix: "lark:" } as RemoteDocSearchState["provider"]

  function docTrigger(query: string): ComposerTrigger {
    return {
      kind: "doc",
      namespace: "lark:",
      tokenStart: 0,
      tokenEnd: 6 + query.length,
      query,
    }
  }

  it("never rebinds an old result to the currently selected account on Enter or click", () => {
    const onPick = jest.fn()
    useRemoteDocSearchMock.mockReturnValue(
      docSearchState({
        provider,
        hostSupported: true,
        accounts: [{ id: "b", label: "B" }],
        connectorAccountId: "b",
        items: [
          {
            providerId: "lark",
            kind: "doc",
            id: "d1",
            title: "Old A result",
            accountBinding: { accountId: "a" },
          },
        ],
        loading: true,
      })
    )
    const { ref } = setup(docTrigger("spec"), onPick)
    act(() => ref.current?.confirm())
    expect(onPick).not.toHaveBeenCalled()
    expect(screen.queryByText("Old A result")).not.toBeInTheDocument()
  })

  it("lists the provider's hits and labels each document kind", () => {
    useRemoteDocSearchMock.mockReturnValue(
      docSearchState({
        provider,
        hostSupported: true,
        accounts: [{ id: "cai_1", label: "Acme" }],
        connectorAccountId: "cai_1",
        items: [
          { providerId: "lark", kind: "doc", id: "d1", title: "Spec" },
          { providerId: "lark", kind: "bitable", id: "b1", title: "Roadmap" },
        ],
      })
    )
    setup(docTrigger("spec"))
    const texts = rowTexts()
    expect(texts.some((t) => t.includes("Spec") && t.includes("kind.doc"))).toBe(true)
    expect(texts.some((t) => t.includes("Roadmap") && t.includes("kind.bitable"))).toBe(true)
  })

  it("hands the picked document its provider and account", () => {
    const onPick = jest.fn()
    useRemoteDocSearchMock.mockReturnValue(
      docSearchState({
        provider,
        hostSupported: true,
        accounts: [{ id: "cai_1", label: "Acme" }],
        connectorAccountId: "cai_1",
        items: [{ providerId: "lark", kind: "doc", id: "d1", title: "Spec" }],
      })
    )
    const { ref } = setup(docTrigger("spec"), onPick)
    act(() => ref.current?.confirm())
    expect(onPick).toHaveBeenCalledWith({
      kind: "doc",
      providerId: "lark",
      connectorAccountId: "cai_1",
      doc: { providerId: "lark", kind: "doc", id: "d1", title: "Spec" },
    })
  })

  it("names the reason this host cannot read documents, not an empty list", () => {
    useRemoteDocSearchMock.mockReturnValue(
      docSearchState({
        provider,
        hostSupported: false,
        reach: { available: false, block: "runs-on-host" },
      })
    )
    setup(docTrigger("spec"))
    expect(screen.queryAllByRole("option")).toHaveLength(0)
    // Reason AND next step: a companion is told its paired host can do this,
    // which is a different answer from a standalone browser's dead end.
    expect(
      screen.getByText(/reach\.block\.runs-on-host reach\.nextStep\.runs-on-host/)
    ).toBeInTheDocument()
  })

  it("distinguishes a standalone browser from a companion", () => {
    useRemoteDocSearchMock.mockReturnValue(
      docSearchState({
        provider,
        hostSupported: false,
        reach: { available: false, block: "no-runtime" },
      })
    )
    setup(docTrigger("spec"))
    expect(screen.getByText(/reach\.block\.no-runtime/)).toBeInTheDocument()
  })

  it("asks the user to connect an account when none is selected", () => {
    useRemoteDocSearchMock.mockReturnValue(
      docSearchState({ provider, hostSupported: true, accounts: [], connectorAccountId: null })
    )
    setup(docTrigger("spec"))
    expect(screen.getByText("picker.noAccount")).toBeInTheDocument()
  })

  it("surfaces a provider error over the generic no-matches message", () => {
    useRemoteDocSearchMock.mockReturnValue(
      docSearchState({
        provider,
        hostSupported: true,
        accounts: [{ id: "cai_1", label: "Acme" }],
        connectorAccountId: "cai_1",
        error: { code: "noPermission" },
      })
    )
    setup(docTrigger("spec"))
    // The next-intl mock renders `key:<params>`; the params object is always
    // passed so a message with placeholders keeps working.
    expect(screen.getByText("errors.noPermission:{}")).toBeInTheDocument()
  })

  it("tells a search-less provider's user to paste a link", () => {
    useRemoteDocSearchMock.mockReturnValue(
      docSearchState({
        provider,
        hostSupported: true,
        accounts: [{ id: "cai_1", label: "Acme" }],
        connectorAccountId: "cai_1",
        linkOnly: true,
      })
    )
    setup(docTrigger(""))
    expect(screen.getByText("picker.linkOnlyHint")).toBeInTheDocument()
  })

  it("shows the single connected account in the footer", () => {
    useRemoteDocSearchMock.mockReturnValue(
      docSearchState({
        provider,
        hostSupported: true,
        accounts: [{ id: "cai_1", label: "Acme Feishu" }],
        connectorAccountId: "cai_1",
      })
    )
    setup(docTrigger(""))
    expect(screen.getByTestId("composer-doc-account")).toHaveTextContent("Acme Feishu")
  })
})

import { openDockDocument } from "@/lib/artifacts/dock-documents"
jest.mock("@/lib/artifacts/dock-documents", () => ({ openDockDocument: jest.fn() }))
it("Preview preserves the trigger and pick behavior; Enter/Tab confirmation still attaches", () => {
  const doc = {
    providerId: "google",
    kind: "doc" as const,
    id: "abcdefghijklmnop1234",
    title: "Plan",
    url: "https://docs.google.com/document/d/abcdefghijklmnop1234/edit",
    accountBinding: { accountId: "a", authorizationEpoch: "v1" },
  }
  useRemoteDocSearchMock.mockReturnValue(
    docSearchState({
      provider: { id: "google" } as never,
      hostSupported: true,
      reach: { available: true },
      connectorAccountId: "a",
      accounts: [{ id: "a", label: "Alice", authorizationEpoch: "v1" }],
      items: [doc],
    })
  )
  const onPick = jest.fn(),
    onDismiss = jest.fn(),
    ref = createRef<ComposerPopoverHandle>(),
    anchor = document.createElement("div")
  document.body.append(anchor)
  render(
    <ComposerPopover
      ref={ref}
      anchor={anchor}
      trigger={{ kind: "doc", namespace: "gdoc:", query: "Plan", tokenStart: 0, tokenEnd: 10 }}
      cwd={null}
      slashCommands={commands}
      entityContext={{ sessionId: "owner" }}
      onPick={onPick}
      onDismiss={onDismiss}
    />
  )
  const preview = screen.getByRole("button", { name: /previewDocument/ })
  fireEvent.mouseDown(preview)
  fireEvent.click(preview)
  expect(onPick).not.toHaveBeenCalled()
  expect(onDismiss).not.toHaveBeenCalled()
  expect(openDockDocument).toHaveBeenCalledWith(
    expect.objectContaining({
      sessionId: "owner",
      view: "snapshot",
      binding: doc.accountBinding,
      entry: "picker",
    })
  )
  act(() => {
    ref.current!.confirm()
  })
  expect(onPick).toHaveBeenCalledTimes(1)
  expect(onPick).toHaveBeenCalledWith({
    kind: "doc",
    providerId: "google",
    connectorAccountId: "a",
    doc,
  })
})

// ── The active option, for assistive tech (F09) ────────────────────────────
//
// ↑/↓ move a highlight while focus stays in the composer's textarea (or the
// `/` panel's search box), so a screen reader heard nothing: the rows were a
// plain list and no field named the active one. W3C APG combobox/listbox:
// focus stays in the field, which points `aria-activedescendant` at the active
// `option` and `aria-controls` at the `listbox`.

/** A composer-like field that keeps focus while the panel is open. */
const relationFields: HTMLElement[] = []
function focusedTextarea(): HTMLTextAreaElement {
  const textarea = document.body.appendChild(document.createElement("textarea"))
  textarea.focus()
  relationFields.push(textarea)
  return textarea
}
afterEach(() => {
  for (const field of relationFields.splice(0)) field.remove()
})

function expectNoRelation(field: HTMLElement) {
  expect(field).not.toHaveAttribute("aria-controls")
  expect(field).not.toHaveAttribute("aria-autocomplete")
  expect(field).not.toHaveAttribute("aria-activedescendant")
}

describe("ComposerPopover — the active option, exposed on the focused field", () => {
  const members = [
    { id: "char_a", name: "Ana", description: "Reads the spec", avatarColor: "#f00" },
    { id: "char_b", name: "Ben", description: "Writes the code", avatarColor: "#0f0" },
  ] as never

  function mention(query = ""): ComposerTrigger {
    return { kind: "file", tokenStart: 0, tokenEnd: query.length + 1, query }
  }

  function mountWithField(trigger: ComposerTrigger | null) {
    const anchor = document.body.appendChild(document.createElement("div"))
    const textarea = focusedTextarea()
    const ref = createRef<ComposerPopoverHandle>()
    const element = (next: ComposerTrigger | null) => (
      <ComposerPopover
        ref={ref}
        trigger={next}
        cwd={null}
        slashCommands={commands}
        anchor={anchor}
        inputRef={{ current: textarea }}
        teamMembers={members}
        onPick={jest.fn()}
        onDismiss={jest.fn()}
      />
    )
    const view = render(element(trigger))
    return { ref, textarea, update: (next: ComposerTrigger | null) => view.rerender(element(next)) }
  }

  it("names the @ list's highlighted option on the textarea as the highlight moves", () => {
    const { ref, textarea } = mountWithField(mention())
    const listbox = screen.getByRole("listbox", { name: "fileTitle" })
    expect(textarea).toHaveAttribute("aria-controls", listbox.id)
    expect(textarea).toHaveAttribute("aria-autocomplete", "list")
    const ana = screen.getByRole("option", { name: /Ana/ })
    const ben = screen.getByRole("option", { name: /Ben/ })
    expect(ana).toHaveAttribute("aria-selected", "true")
    expect(ben).toHaveAttribute("aria-selected", "false")
    expect(textarea).toHaveAttribute("aria-activedescendant", ana.id)

    act(() => ref.current!.navigate(1))
    expect(screen.getByRole("option", { selected: true })).toBe(ben)
    expect(ana).toHaveAttribute("aria-selected", "false")
    expect(textarea).toHaveAttribute("aria-activedescendant", ben.id)
    expect(document.getElementById(textarea.getAttribute("aria-activedescendant")!)).toBe(ben)
    expect(document.activeElement).toBe(textarea)
    // Every option is owned by the listbox and carries its own id.
    const ids = screen.getAllByRole("option").map((option) => option.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(screen.getAllByRole("option").every((option) => listbox.contains(option))).toBe(true)
  })

  it("keeps section headers out of the listbox's options", () => {
    mountWithField(mention())
    const header = screen.getByText("membersSection")
    expect(header).toHaveAttribute("aria-hidden", "true")
    expect(screen.getAllByRole("option").map((option) => option.textContent)).not.toContain(
      "membersSection"
    )
  })

  it("takes the relation off the textarea when the panel closes", () => {
    const { textarea, update } = mountWithField(mention())
    expect(textarea).toHaveAttribute("aria-activedescendant")
    update(null)
    expect(screen.queryByRole("listbox")).toBeNull()
    expectNoRelation(textarea)
  })

  it("takes the relation off while no list is on screen, and restores it when one returns", () => {
    const { textarea, update } = mountWithField(mention())
    // Nothing matches: the panel shows its empty state, so there is no listbox
    // to control and no option to name.
    update(mention("zzzz"))
    expect(screen.queryByRole("listbox")).toBeNull()
    expectNoRelation(textarea)
    update(mention("be"))
    const ben = screen.getByRole("option", { selected: true })
    expect(ben).toHaveTextContent("Ben")
    expect(textarea).toHaveAttribute("aria-controls", screen.getByRole("listbox").id)
    expect(textarea).toHaveAttribute("aria-activedescendant", ben.id)
  })

  it("takes the relation off the textarea when the panel unmounts", () => {
    const textarea = focusedTextarea()
    const anchor = document.body.appendChild(document.createElement("div"))
    const view = render(
      <ComposerPopover
        trigger={mention()}
        cwd={null}
        slashCommands={commands}
        anchor={anchor}
        inputRef={{ current: textarea }}
        teamMembers={members}
        onPick={jest.fn()}
        onDismiss={jest.fn()}
      />
    )
    expect(textarea).toHaveAttribute("aria-controls")
    view.unmount()
    expectNoRelation(textarea)
  })

  it("gives the / panel's search box the same relation, following its own ↑/↓", () => {
    const { textarea } = mountWithField(slashTrigger(""))
    const search = screen.getByRole("searchbox", { name: "searchAria" })
    const listbox = screen.getByRole("listbox", { name: "slashTitle" })
    const first = screen.getByRole("option", { selected: true })
    for (const field of [search, textarea]) {
      expect(field).toHaveAttribute("aria-controls", listbox.id)
      expect(field).toHaveAttribute("aria-autocomplete", "list")
      expect(field).toHaveAttribute("aria-activedescendant", first.id)
    }

    fireEvent.keyDown(search, { key: "ArrowDown" })
    const second = screen.getByRole("option", { selected: true })
    expect(second).not.toBe(first)
    expect(search).toHaveAttribute("aria-activedescendant", second.id)
    expect(textarea).toHaveAttribute("aria-activedescendant", second.id)
  })

  it("names the listbox after the panel's heading, including argument completion", () => {
    mountWithField(slashArgumentTrigger("permission-mode", ""))
    expect(
      screen.getByRole("listbox", {
        name: `argumentTitle:${JSON.stringify({ name: "permission-mode" })}`,
      })
    ).toBeInTheDocument()
  })
})

// ── Many commands ───────────────────────────────────────────────────────────
//
// Past a few dozen rows the list is windowed: only the rows in view are
// mounted. jsdom has no layout, so these tests give the scroll box a
// `clientHeight` (what `@tanstack/virtual-core` reads via `getRect`) and each
// row an `offsetHeight` (what `measureElement` reads without a ResizeObserver
// entry); without it the list renders whole, which every other suite relies on.
describe("ComposerPopover — a large command list", () => {
  const many = Array.from({ length: 200 }, (_, index) => ({
    name: `cmd-${String(index).padStart(3, "0")}`,
    description: `Command ${index}`,
    // Alternating categories give the empty-query view several sections.
    category: index < 100 ? "chat" : "system",
  })) as SlashCommand[]

  let clientHeightSpy: jest.SpyInstance | null = null
  let offsetHeightSpy: jest.SpyInstance | null = null
  function giveLayout() {
    clientHeightSpy = jest
      .spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        return this.classList.contains("max-h-80") ? 320 : 0
      })
    offsetHeightSpy = jest
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("max-h-80")) return 320
        if (this.hasAttribute("data-row")) return this.hasAttribute("data-index") ? 52 : 31
        return 0
      })
  }
  afterEach(() => {
    clientHeightSpy?.mockRestore()
    clientHeightSpy = null
    offsetHeightSpy?.mockRestore()
    offsetHeightSpy = null
  })

  function mountMany(query = "", inputRef?: RefObject<HTMLElement | null>) {
    const anchor = document.createElement("div")
    document.body.appendChild(anchor)
    const ref = createRef<ComposerPopoverHandle>()
    const onPick = jest.fn()
    render(
      <ComposerPopover
        ref={ref}
        trigger={slashTrigger(query)}
        cwd={null}
        slashCommands={many}
        anchor={anchor}
        inputRef={inputRef}
        onPick={onPick}
        onDismiss={jest.fn()}
      />
    )
    return { ref, onPick }
  }

  it("mounts only the rows in view, however many commands there are", () => {
    giveLayout()
    mountMany()
    const list = document.querySelector('[data-windowed="true"]')
    expect(list).not.toBeNull()
    const mounted = document.querySelectorAll("[data-index]").length
    expect(mounted).toBeGreaterThan(0)
    expect(mounted).toBeLessThan(30)
    // The section header of the rows in view is mounted with them.
    expect(list!.querySelector("li[aria-hidden]")).not.toBeNull()
  })

  it("keeps keyboard selection on every command, mounting the one it reaches", () => {
    giveLayout()
    const { ref, onPick } = mountMany()
    // ↑ from the top wraps to the last command, far outside the first window.
    act(() => ref.current!.navigate(-1))
    act(() => {
      ref.current!.confirm()
    })
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "slash",
        command: expect.objectContaining({ name: "cmd-199" }),
      })
    )
  })

  // F09: a field may only name an option that is in the DOM. jsdom cannot
  // scroll, so `scrollToIndex` leaves a far row unmounted until a scroll event
  // moves the window — the two states a browser passes through in one frame.
  it("names the highlighted command only while the window holds its row", () => {
    giveLayout()
    const textarea = focusedTextarea()
    const { ref } = mountMany("", { current: textarea })
    const search = screen.getByRole("searchbox")
    const listboxId = screen.getByRole("listbox").id
    expect(textarea).toHaveAttribute(
      "aria-activedescendant",
      screen.getByRole("option", { selected: true }).id
    )

    // ↑ from the top wraps to the last command, far outside the first window.
    act(() => ref.current!.navigate(-1))
    expect(screen.queryByText("cmd-199")).toBeNull()
    expect(screen.queryByRole("option", { selected: true })).toBeNull()
    for (const field of [textarea, search]) {
      expect(field).toHaveAttribute("aria-controls", listboxId)
      expect(field).not.toHaveAttribute("aria-activedescendant")
    }

    // The window reaching the row mounts it, and the fields name it from then on.
    const scroller = document.querySelector<HTMLElement>('[data-windowed="true"]')!
    act(() => {
      scroller.scrollTop = many.length * 52
      fireEvent.scroll(scroller)
    })
    const active = screen.getByRole("option", { selected: true })
    expect(active).toHaveTextContent("/cmd-199")
    for (const field of [textarea, search]) {
      expect(field).toHaveAttribute("aria-activedescendant", active.id)
    }
  })

  it("renders a short filtered result whole", () => {
    giveLayout()
    mountMany("cmd-199")
    expect(document.querySelector('[data-windowed="true"]')).toBeNull()
    const rows = document.querySelectorAll("[data-index]")
    expect(rows).toHaveLength(1)
    expect(rows[0]).toHaveTextContent("/cmd-199")
  })

  it("renders every row when there is no layout to window against", () => {
    mountMany()
    expect(document.querySelector('[data-windowed="true"]')).toBeNull()
    expect(document.querySelectorAll("[data-index]")).toHaveLength(200)
  })
})

// G01: a history list narrowed by conversation, speaker and period, and paged.
describe("ComposerPopover — narrowing a history list", () => {
  const message = {
    entityKind: "message" as const,
    id: "s2#m1",
    title: "Plan",
    subtitle: "assistant · 2026-11-02 · ship it",
    sourceSessionId: "s2",
    searchText: "plan ship it",
  }
  const result = {
    entityKind: "result" as const,
    id: "m9:0",
    title: "/tmp/report.txt",
    sourceSessionId: "s9",
    searchText: "read report",
  }
  const state = (over: Record<string, unknown> = {}) => ({
    source: { entityKind: "message" as const, prefix: "msg:", snapshot: jest.fn() },
    items: [message],
    loading: false,
    error: null,
    reach: null,
    coverage: null,
    settled: true,
    more: false,
    refinements: ["source", "speaker", "period"] as const,
    ...over,
  })
  const trigger = (query = ""): ComposerTrigger => ({
    kind: "entity",
    namespace: "msg:",
    query,
    tokenStart: 0,
    tokenEnd: query.length + 5,
  })
  /** The refinement the panel last asked the search for. */
  const lastRefine = () => jest.mocked(useEntityMentionSearch).mock.calls.at(-1)![0].refine

  beforeEach(() => {
    jest.mocked(useEntityMentionSearch).mockClear()
    mockReferenceSessionTitle.mockReset()
  })

  it("offers no controls for a source that cannot narrow, or history on a paired device", () => {
    jest.mocked(useEntityMentionSearch).mockReturnValue({ ...state(), refinements: [] })
    setup(trigger())
    expect(screen.queryByTestId("composer-entity-refine")).toBeNull()
    expect(document.querySelector('[data-slot="entity-narrow-source"]')).toBeNull()
    expect(lastRefine()).toEqual({ pages: 1 })
  })

  it("shows the controls the source offers", () => {
    jest.mocked(useEntityMentionSearch).mockReturnValue({
      ...state(),
      refinements: ["source", "period"],
    })
    setup(trigger())
    expect(screen.getByTestId("composer-entity-refine")).toBeInTheDocument()
    expect(screen.getByTestId("composer-entity-period")).toBeInTheDocument()
    expect(screen.queryByTestId("composer-entity-speaker")).toBeNull()
  })

  // Two conversations can share a title; the row's own conversation is the scope.
  it("narrows to the conversation a row came from, and widens again", () => {
    jest.mocked(useEntityMentionSearch).mockReturnValue(state())
    const { onPick } = setup(trigger())
    fireEvent.mouseDown(document.querySelector('[data-slot="entity-narrow-source"]')!)
    expect(onPick).not.toHaveBeenCalled()
    expect(lastRefine()).toEqual({ sourceSessionId: "s2", pages: 1 })
    expect(screen.getByTestId("composer-entity-scope")).toHaveTextContent(
      'entityScopeChip:{"title":"Plan"}'
    )
    // Narrowed already: the rows offer no second narrowing.
    expect(document.querySelector('[data-slot="entity-narrow-source"]')).toBeNull()
    fireEvent.click(screen.getByTestId("composer-entity-scope-clear"))
    expect(lastRefine()).toEqual({ pages: 1 })
    expect(screen.queryByTestId("composer-entity-scope")).toBeNull()
  })

  it("names a conversation a row is not titled by once its title is read", async () => {
    mockReferenceSessionTitle.mockResolvedValue("Reports")
    jest.mocked(useEntityMentionSearch).mockReturnValue({
      ...state(),
      source: { entityKind: "result" as const, prefix: "result:", snapshot: jest.fn() },
      items: [result],
      refinements: ["source", "period"],
    })
    setup({ kind: "entity", namespace: "result:", query: "", tokenStart: 0, tokenEnd: 8 })
    fireEvent.mouseDown(document.querySelector('[data-slot="entity-narrow-source"]')!)
    expect(screen.getByTestId("composer-entity-scope")).toHaveTextContent("entityScopeChipUntitled")
    await waitFor(() =>
      expect(screen.getByTestId("composer-entity-scope")).toHaveTextContent(
        'entityScopeChip:{"title":"Reports"}'
      )
    )
    expect(mockReferenceSessionTitle).toHaveBeenCalledWith("s9", expect.any(Object))
  })

  it("asks for a further page while the list says there is one", () => {
    jest.mocked(useEntityMentionSearch).mockReturnValue(state({ more: true }))
    setup(trigger())
    fireEvent.click(screen.getByTestId("composer-entity-more"))
    expect(lastRefine()).toEqual({ pages: 2 })
  })

  it("offers no further page for an answer still on its way, or a full list", () => {
    jest.mocked(useEntityMentionSearch).mockReturnValue(state({ more: true, settled: false }))
    const pending = setup(trigger())
    expect(screen.queryByTestId("composer-entity-more")).toBeNull()
    pending.unmount()
    jest.mocked(useEntityMentionSearch).mockReturnValue(state())
    setup(trigger())
    expect(screen.queryByTestId("composer-entity-more")).toBeNull()
  })

  it("starts a new query, and a new token, from the first page", () => {
    jest.mocked(useEntityMentionSearch).mockReturnValue(state({ more: true }))
    const anchor = document.createElement("div")
    document.body.appendChild(anchor)
    const props = {
      cwd: null,
      slashCommands: commands,
      anchor,
      onPick: jest.fn(),
      onDismiss: jest.fn(),
    }
    const view = render(<ComposerPopover {...props} trigger={trigger("pla")} />)
    fireEvent.mouseDown(document.querySelector('[data-slot="entity-narrow-source"]')!)
    fireEvent.click(screen.getByTestId("composer-entity-more"))
    expect(lastRefine()).toEqual({ sourceSessionId: "s2", pages: 2 })
    // The narrowing outlives a changed query; the pages do not.
    view.rerender(<ComposerPopover {...props} trigger={trigger("plan")} />)
    expect(lastRefine()).toEqual({ sourceSessionId: "s2", pages: 1 })
    // A new `@` token starts from the whole list.
    view.rerender(
      <ComposerPopover {...props} trigger={{ ...trigger("plan"), tokenStart: 12, tokenEnd: 21 }} />
    )
    expect(lastRefine()).toEqual({ pages: 1 })
  })

  it("narrows to a period and a speaker, and widens again", () => {
    jest.mocked(useEntityMentionSearch).mockReturnValue(state({ items: [] }))
    setup(trigger())
    const choose = (control: string, option: string) => {
      fireEvent.click(screen.getByRole("combobox", { name: control }))
      fireEvent.click(screen.getByRole("option", { name: option }))
    }
    choose("entityPeriodLabel", "entityPeriod.month")
    expect(lastRefine()).toEqual({ period: "month", pages: 1 })
    choose("entitySpeakerLabel", "entitySpeaker.assistant")
    expect(lastRefine()).toEqual({ period: "month", speaker: "assistant", pages: 1 })
    choose("entityPeriodLabel", "entityPeriod.any")
    expect(lastRefine()).toEqual({ speaker: "assistant", pages: 1 })
  })

  it("points a partial list at the further page", () => {
    jest
      .mocked(useEntityMentionSearch)
      .mockReturnValue(state({ items: [], coverage: "partial", more: true }))
    const view = setup(trigger("kestrel"))
    expect(screen.getByTestId("composer-entity-coverage")).toHaveTextContent("entityPartialMore")
    view.unmount()
    jest.mocked(useEntityMentionSearch).mockReturnValue(state({ items: [], coverage: "partial" }))
    setup(trigger("kestrel"))
    expect(screen.getByTestId("composer-entity-coverage")).toHaveTextContent(/^entityPartial$/)
  })
})
