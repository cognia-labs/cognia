jest.mock("next/dynamic", () => {
  const loaders: Array<() => Promise<unknown>> = []
  const dynamicMock = (loader: () => Promise<unknown>) => {
    loaders.push(loader)
    const React = jest.requireActual("react")
    // Surface the construction options so we can assert Monaco gets
    // `automaticLayout: true` (the fix for the tiny-editor sizing bug), and fire
    // `onMount` with a fake diff editor so the mount wiring is exercised.
    const Mock = (props: {
      options?: { automaticLayout?: boolean; renderSideBySide?: boolean }
      onMount?: (editor: unknown, monaco: unknown) => void
    }) => {
      const onMount = props?.onMount
      React.useEffect(() => {
        onMount?.(
          { getModifiedEditor: () => ({}) },
          { editor: { defineTheme: () => {}, setTheme: () => {} } }
        )
      }, [onMount])
      return (
        <div
          data-testid="monaco-diff-mock"
          data-automatic-layout={String(props?.options?.automaticLayout)}
          data-side-by-side={String(props?.options?.renderSideBySide)}
        />
      )
    }
    return Mock
  }
  ;(dynamicMock as unknown as { __loaders: typeof loaders }).__loaders = loaders
  return dynamicMock
})
jest.mock("@monaco-editor/react", () => ({
  __esModule: true,
  DiffEditor: () => <div data-testid="monaco-diff-mock" />,
}))
jest.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: "dark" }) }))
const mockLoadMonacoDiffEditor = jest.fn(() => () => null)
jest.mock("@/lib/canvas/monaco-loader", () => ({
  configureMonacoLoader: jest.fn(),
  loadMonacoDiffEditor: () => mockLoadMonacoDiffEditor(),
}))
jest.mock("@/lib/canvas/themes/cognia-active-theme", () => ({
  COGNIA_ACTIVE_THEME_ID: "cognia-active",
  syncCogniaActiveTheme: jest.fn(),
}))
jest.mock("@/lib/canvas/monaco-diff-disposal", () => ({
  guardDiffEditorModelDisposal: jest.fn(),
}))

import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { guardDiffEditorModelDisposal } from "@/lib/canvas/monaco-diff-disposal"
import { copyTextToClipboard } from "@/hooks/ui/use-copy"
import { useGitStore } from "@/stores/git/git-store"
import type { GitConflict } from "@cognia/plugin-contract/types/git/index"
import { ConflictResolver } from "./conflict-resolver"

describe("ConflictResolver dynamic Monaco loader", () => {
  it("loads DiffEditor through loadMonacoDiffEditor so offline assets are configured on demand", async () => {
    const dynamicMod = jest.requireMock<{ __loaders: Array<() => Promise<unknown>> }>(
      "next/dynamic"
    )
    expect(dynamicMod.__loaders.length).toBeGreaterThan(0)
    await dynamicMod.__loaders[0]()
    expect(mockLoadMonacoDiffEditor).toHaveBeenCalledTimes(1)
  })
})

jest.mock("@/hooks/ui/use-copy", () => {
  const copyTextToClipboard = jest.fn(async () => true)
  return {
    copyTextToClipboard,
    useCopy: () => ({ copied: false, isCopying: false, copy: copyTextToClipboard }),
  }
})

const stages = { ours: "o1", theirs: "t1", base: "b1" }
const conflict: GitConflict = {
  path: "a.ts",
  ours: "top\nours line\nmid\nours two\n",
  theirs: "top\ntheirs line\nmid\ntheirs two\n",
  base: "top\nbase\nmid\nbase two\n",
  stages,
}

const resolved = () => jest.fn(async (_resolution: unknown): Promise<null> => null)

function renderResolver(
  props: Partial<React.ComponentProps<typeof ConflictResolver>> = {}
): ReturnType<typeof render> {
  return render(
    <ConflictResolver rootDir="/r" conflict={conflict} onResolve={resolved()} {...props} />
  )
}

/** Clicks and lets the answer of `onResolve` land. */
const click = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)))
const spot = (index: number) => within(screen.getByTestId(`conflict-spot-${index}`))
const keep = (index: number, choice: string) =>
  act(async () => void fireEvent.click(spot(index).getByTestId(`conflict-keep-${choice}`)))

beforeEach(() => {
  act(() => useGitStore.setState({ conflictDrafts: {} }))
})

describe("ConflictResolver", () => {
  it("resolves the whole file with one side, for the conflict that was shown", async () => {
    const onResolve = resolved()
    renderResolver({ onResolve })
    expect(screen.getByText("a.ts")).toBeInTheDocument()
    await click("accept-ours")
    expect(onResolve).toHaveBeenLastCalledWith({ side: "ours", expectedStages: stages })
    await click("accept-theirs")
    expect(onResolve).toHaveBeenLastCalledWith({ side: "theirs", expectedStages: stages })
  })

  it("keeps both sides of every conflict and the shared lines once", async () => {
    const onResolve = resolved()
    renderResolver({ onResolve })
    await click("accept-both")
    expect(onResolve).toHaveBeenCalledWith({
      mergedContent: "top\nours line\ntheirs line\nmid\nours two\ntheirs two\n",
      expectedStages: stages,
    })
  })

  it("decides spot by spot and saves only once every spot is decided", async () => {
    const onResolve = resolved()
    renderResolver({ onResolve })
    expect(spot(0).getByTestId("conflict-base")).toHaveTextContent("base")
    expect(screen.getByTestId("conflict-open-count")).toHaveTextContent("2")
    expect(screen.getByTestId("save-merged")).toBeDisabled()

    await keep(0, "theirs")
    expect(spot(0).getByTestId("conflict-theirs")).toHaveAttribute("data-kept", "true")
    expect(spot(0).getByTestId("conflict-ours")).not.toHaveAttribute("data-kept")
    // The pick settles that spot only.
    expect(spot(1).getByTestId("conflict-ours")).toHaveTextContent("ours two")
    expect(spot(1).getByTestId("conflict-theirs")).not.toHaveAttribute("data-kept")
    expect(screen.getByTestId("save-merged")).toBeDisabled()
    await keep(1, "bothReversed")
    expect(screen.queryByTestId("conflict-next-open")).not.toBeInTheDocument()

    await click("save-merged")
    expect(onResolve).toHaveBeenCalledWith({
      mergedContent: "top\ntheirs line\nmid\ntheirs two\nours two\n",
      expectedStages: stages,
    })
  })

  it("keeps the picks when another file is looked at, and drops them once resolved", async () => {
    const first = renderResolver()
    await keep(0, "ours")
    first.unmount()
    renderResolver()
    expect(screen.getByTestId("conflict-open-count")).toHaveTextContent("1")
    await click("accept-ours")
    expect(useGitStore.getState().conflictDrafts).toEqual({})
  })

  it("keeps the picks when the Host refuses", async () => {
    renderResolver({
      onResolve: jest.fn(async () => ({ kind: "targetChanged" as const, detail: "moved" })),
    })
    await keep(0, "ours")
    await click("accept-both")
    expect(screen.getByTestId("conflict-open-count")).toHaveTextContent("1")
  })

  it("edits the merged text by hand, blocked while a spot is still marked", async () => {
    const onResolve = resolved()
    renderResolver({ onResolve })
    await keep(0, "ours")
    await click("edit-merged")
    const editor = screen.getByTestId("merged-content-editor")
    expect(editor).toHaveValue(
      "top\nours line\nmid\n<<<<<<< current\nours two\n=======\ntheirs two\n>>>>>>> incoming\n"
    )
    expect(screen.getByTestId("save-merged")).toBeDisabled()
    expect(screen.getByTestId("conflict-hint")).toBeInTheDocument()
    fireEvent.change(editor, { target: { value: "custom resolution\n" } })
    await click("save-merged")
    expect(onResolve).toHaveBeenCalledWith({
      mergedContent: "custom resolution\n",
      expectedStages: stages,
    })
  })

  it("never applies a draft to a new conflict at the same path, but keeps its text", async () => {
    const onResolve = resolved()
    const view = renderResolver({ onResolve })
    await click("edit-merged")
    fireEvent.change(screen.getByTestId("merged-content-editor"), {
      target: { value: "for the first conflict\n" },
    })
    view.rerender(
      <ConflictResolver
        rootDir="/r"
        conflict={{ ...conflict, stages: { ...stages, theirs: "t2" } }}
        onResolve={onResolve}
      />
    )
    expect(screen.queryByTestId("merged-content-editor")).not.toBeInTheDocument()
    expect(screen.getByTestId("conflict-outdated-draft")).toBeInTheDocument()
    // Starting on the new one does not throw the old text away either.
    await keep(0, "ours")
    await click("conflict-copy-draft")
    expect(copyTextToClipboard).toHaveBeenCalledWith("for the first conflict\n")
    await click("conflict-drop-draft")
    expect(screen.queryByTestId("conflict-outdated-draft")).not.toBeInTheDocument()
    expect(screen.getByTestId("conflict-open-count")).toHaveTextContent("1")
  })

  it("does not join two files it cannot line up: both means writing it by hand", async () => {
    const unrelated = (side: string) =>
      Array.from({ length: 9_000 }, (_, i) => `${side} ${i}`).join("\n")
    const onResolve = resolved()
    renderResolver({
      onResolve,
      conflict: { ...conflict, ours: unrelated("o"), theirs: unrelated("t"), base: unrelated("b") },
    })
    expect(screen.getByTestId("monaco-diff-mock")).toBeInTheDocument()
    await click("accept-both")
    expect(onResolve).not.toHaveBeenCalled()
    expect(screen.getByTestId("merged-content-editor")).toBeInTheDocument()
    expect(screen.getByTestId("save-merged")).toBeDisabled()
  })

  it("says so when both sides fit together and only needs saving", async () => {
    const onResolve = resolved()
    renderResolver({
      onResolve,
      conflict: { ...conflict, ours: "A\nb\nc\n", theirs: "a\nb\nC\n", base: "a\nb\nc\n" },
    })
    expect(screen.getByTestId("conflict-nothing-open")).toBeInTheDocument()
    await click("save-merged")
    expect(onResolve).toHaveBeenCalledWith({
      mergedContent: "A\nb\nC\n",
      expectedStages: stages,
    })
  })

  it("fails closed when conflict resolution is unavailable", () => {
    renderResolver({ onResolve: undefined })
    for (const id of ["accept-ours", "accept-theirs", "accept-both"]) {
      expect(screen.getByTestId(id)).toBeDisabled()
    }
    for (const button of screen.getAllByTestId(/^conflict-keep-/)) expect(button).toBeDisabled()
    expect(screen.queryByTestId("save-merged")).not.toBeInTheDocument()
  })

  it("blocks text merge for binary conflicts and shows a binary notice", async () => {
    const onResolve = resolved()
    renderResolver({
      onResolve,
      conflict: {
        path: "logo.png",
        ours: "",
        theirs: "",
        base: null,
        oursState: "binary",
        theirsState: "binary",
        isBinary: true,
      },
    })
    expect(screen.getByTestId("conflict-binary-notice")).toBeInTheDocument()
    expect(screen.getByTestId("accept-both")).toBeDisabled()
    expect(screen.queryByTestId("edit-merged")).not.toBeInTheDocument()
    await click("accept-theirs")
    expect(onResolve).toHaveBeenCalledWith({ side: "theirs" })
  })

  it("labels the deleted side and disables Accept Both for modify/delete conflicts", () => {
    renderResolver({
      conflict: {
        path: "removed.ts",
        ours: "updated\n",
        theirs: "",
        base: "orig\n",
        oursState: "text",
        theirsState: "absent",
        isBinary: false,
      },
    })
    expect(screen.getByTestId("conflict-modify-delete-notice")).toBeInTheDocument()
    expect(screen.getByTestId("accept-theirs")).toHaveTextContent(/Delete/i)
    expect(screen.getByTestId("accept-both")).toBeDisabled()
  })
})

describe("ConflictResolver file comparison", () => {
  const compare = async (density?: "touch") => {
    renderResolver(density ? { density } : {})
    await click("conflict-compare")
    return screen.getByTestId("monaco-diff-mock")
  }

  it("fills its container with two columns and guards the model disposal order", async () => {
    const editor = await compare()
    expect(editor).toHaveAttribute("data-automatic-layout", "true")
    expect(editor).toHaveAttribute("data-side-by-side", "true")
    expect(guardDiffEditorModelDisposal).toHaveBeenCalledWith(
      expect.objectContaining({ getModifiedEditor: expect.any(Function) })
    )
  })

  it("renders inline on a phone, with touch-sized buttons", async () => {
    expect(await compare("touch")).toHaveAttribute("data-side-by-side", "false")
    for (const id of ["accept-ours", "accept-theirs", "accept-both", "save-merged"]) {
      expect(screen.getByTestId(id).className).toMatch(/\bmin-h-11\b/)
    }
  })
})
