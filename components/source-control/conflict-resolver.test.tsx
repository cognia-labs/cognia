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

import { fireEvent, render, screen } from "@testing-library/react"
import { ConflictResolver, mergeBoth } from "./conflict-resolver"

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
import { guardDiffEditorModelDisposal } from "@/lib/canvas/monaco-diff-disposal"
import type { GitConflict } from "@cognia/plugin-contract/types/git/index"

const conflict: GitConflict = {
  path: "a.ts",
  ours: "ours line\n",
  theirs: "theirs line\n",
  base: "base\n",
}

describe("ConflictResolver", () => {
  it("renders the conflicted path and accept buttons", () => {
    render(<ConflictResolver conflict={conflict} onResolve={() => {}} />)
    expect(screen.getByText("a.ts")).toBeInTheDocument()
    expect(screen.getByTestId("accept-ours")).toBeInTheDocument()
    expect(screen.getByTestId("accept-theirs")).toBeInTheDocument()
    expect(screen.getByTestId("accept-both")).toBeInTheDocument()
  })

  it("enables automaticLayout so the editor fills its container", () => {
    render(<ConflictResolver conflict={conflict} onResolve={() => {}} />)
    expect(screen.getByTestId("monaco-diff-mock")).toHaveAttribute("data-automatic-layout", "true")
  })

  it("guards diff model disposal on mount (monaco-react dispose-order bug)", () => {
    render(<ConflictResolver conflict={conflict} onResolve={() => {}} />)
    expect(guardDiffEditorModelDisposal).toHaveBeenCalledWith(
      expect.objectContaining({ getModifiedEditor: expect.any(Function) })
    )
  })

  it("resolves with a single side", () => {
    const onResolve = jest.fn()
    render(<ConflictResolver conflict={conflict} onResolve={onResolve} />)
    fireEvent.click(screen.getByTestId("accept-ours"))
    expect(onResolve).toHaveBeenCalledWith({ side: "ours" })
    fireEvent.click(screen.getByTestId("accept-theirs"))
    expect(onResolve).toHaveBeenCalledWith({ side: "theirs" })
  })

  it("accept both sends the merged buffer", () => {
    const onResolve = jest.fn()
    render(<ConflictResolver conflict={conflict} onResolve={onResolve} />)
    fireEvent.click(screen.getByTestId("accept-both"))
    expect(onResolve).toHaveBeenCalledWith({ mergedContent: "ours line\ntheirs line\n" })
  })

  it("fails closed when conflict resolution is unavailable", () => {
    render(<ConflictResolver conflict={conflict} />)
    expect(screen.getByTestId("accept-ours")).toBeDisabled()
    expect(screen.getByTestId("accept-theirs")).toBeDisabled()
    expect(screen.getByTestId("accept-both")).toBeDisabled()
  })

  it("blocks text merge for binary conflicts and shows a binary notice", () => {
    const onResolve = jest.fn()
    const bin: GitConflict = {
      path: "logo.png",
      ours: "",
      theirs: "",
      base: null,
      oursState: "binary",
      theirsState: "binary",
      isBinary: true,
    }
    render(<ConflictResolver conflict={bin} onResolve={onResolve} />)
    expect(screen.getByTestId("conflict-binary-notice")).toBeInTheDocument()
    expect(screen.getByTestId("accept-both")).toBeDisabled()
    expect(screen.queryByTestId("edit-merged")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("accept-theirs"))
    expect(onResolve).toHaveBeenCalledWith({ side: "theirs" })
  })

  it("labels the deleted side and disables Accept Both for modify/delete conflicts", () => {
    const onResolve = jest.fn()
    const modDel: GitConflict = {
      path: "removed.ts",
      ours: "updated\n",
      theirs: "",
      base: "orig\n",
      oursState: "text",
      theirsState: "absent",
      isBinary: false,
    }
    render(<ConflictResolver conflict={modDel} onResolve={onResolve} />)
    expect(screen.getByTestId("conflict-modify-delete-notice")).toBeInTheDocument()
    expect(screen.getByTestId("accept-theirs")).toHaveTextContent(/Delete/i)
    expect(screen.getByTestId("accept-both")).toBeDisabled()
    fireEvent.click(screen.getByTestId("accept-theirs"))
    expect(onResolve).toHaveBeenCalledWith({ side: "theirs" })
  })

  it("lets the user edit the merged buffer before saving", () => {
    const onResolve = jest.fn()
    render(<ConflictResolver conflict={conflict} onResolve={onResolve} />)
    fireEvent.click(screen.getByTestId("edit-merged"))
    const editor = screen.getByTestId("merged-content-editor")
    fireEvent.change(editor, { target: { value: "custom resolution\n" } })
    fireEvent.click(screen.getByTestId("save-merged"))
    expect(onResolve).toHaveBeenCalledWith({ mergedContent: "custom resolution\n" })
  })
})

describe("mergeBoth", () => {
  it("joins ours then theirs, ensuring a separating newline", () => {
    expect(mergeBoth({ path: "x", ours: "a", theirs: "b", base: null })).toBe("a\nb")
    expect(mergeBoth({ path: "x", ours: "a\n", theirs: "b", base: null })).toBe("a\nb")
  })

  it("deduplicates shared unchanged lines in three-way merges instead of concatenating whole files", () => {
    const merged = mergeBoth({
      path: "shared.ts",
      base: "header\nmiddle\nfooter\n",
      ours: "header\nours-mid\nfooter\n",
      theirs: "header\ntheirs-mid\nfooter\n",
    })
    expect(merged).toBe("header\nours-mid\ntheirs-mid\nfooter\n")
  })

  it("refuses to text-merge binary conflicts", () => {
    expect(() =>
      mergeBoth({
        path: "bin.dat",
        ours: "",
        theirs: "",
        base: null,
        isBinary: true,
      })
    ).toThrow(/Binary conflicts/)
  })

  it("grows its accept buttons to touch size and renders inline on a phone", () => {
    render(<ConflictResolver conflict={conflict} onResolve={() => {}} density="touch" />)
    for (const id of ["accept-ours", "accept-theirs", "accept-both"]) {
      expect(screen.getByTestId(id).className).toMatch(/\bmin-h-11\b/)
    }
    expect(screen.getByTestId("monaco-diff-mock")).toHaveAttribute("data-side-by-side", "false")
  })

  it("keeps two columns on the desktop", () => {
    render(<ConflictResolver conflict={conflict} onResolve={() => {}} />)
    expect(screen.getByTestId("monaco-diff-mock")).toHaveAttribute("data-side-by-side", "true")
  })
})
