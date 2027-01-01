import { act, fireEvent, render, screen } from "@testing-library/react"
import type { GitDiscardPreview, GitDiscardTarget } from "@cognia/plugin-contract/types/git/index"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { useDiscardFlow, type DiscardActions, type DiscardRequest } from "./use-discard-flow"

const mockToast = { info: jest.fn(), error: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    info: (...args: unknown[]) => mockToast.info(...args),
    error: (...args: unknown[]) => mockToast.error(...args),
  },
}))

const target = (path: string, over: Partial<GitDiscardTarget> = {}): GitDiscardTarget => ({
  path,
  tracked: true,
  stamp: `${path}@1`,
  ...over,
})
const preview = (...targets: GitDiscardTarget[]): GitDiscardPreview => ({
  expected: { branch: "main", head: "h" },
  targets,
})
const shown = (value: GitDiscardPreview) => ({ error: null, value })

type MockedActions = { [K in keyof DiscardActions]: jest.Mock }
const makeActions = (first: GitDiscardPreview): MockedActions => ({
  previewDiscard: jest.fn().mockResolvedValue(shown(first)),
  discard: jest.fn().mockResolvedValue(null),
})

function setConfirm(confirmDiscard: boolean) {
  act(() => {
    useSettingsStore.setState({
      settings: { gitSettings: { panel: { confirmDiscard } } } as never,
    })
  })
}

function Harness({
  actions,
  request,
  rootDir = "/work/app",
}: {
  actions: MockedActions
  request: DiscardRequest
  rootDir?: string
}) {
  const { requestDiscard, discardDialog } = useDiscardFlow({
    rootDir,
    branch: "main",
    actions: actions as unknown as DiscardActions,
  })
  return (
    <>
      <button type="button" onClick={() => requestDiscard(request)}>
        ask
      </button>
      {discardDialog}
    </>
  )
}

const ask = () =>
  act(async () => {
    fireEvent.click(screen.getByText("ask"))
  })
const confirm = () =>
  act(async () => {
    fireEvent.click(screen.getByTestId("discard-confirm-action"))
  })

beforeEach(() => {
  jest.clearAllMocks()
  setConfirm(true)
})

it("lists what the Host says would go and discards exactly that", async () => {
  const listed = preview(target("a.ts"), target("new.ts", { tracked: false }))
  const actions = makeActions(listed)
  const onDiscarded = jest.fn()
  render(<Harness actions={actions} request={{ paths: ["a.ts", "new.ts"], onDiscarded }} />)
  await ask()
  const files = screen.getByTestId("discard-confirm-files")
  expect(files).toHaveTextContent("a.ts")
  expect(files).toHaveTextContent("new.tsUntracked")
  expect(screen.getByTestId("discard-confirm-target")).toHaveTextContent("app (main)")
  expect(actions.discard).not.toHaveBeenCalled()

  await confirm()
  expect(actions.discard).toHaveBeenCalledWith(["a.ts", "new.ts"], {
    confirmed: listed,
    expectedRootDir: "/work/app",
  })
  expect(onDiscarded).toHaveBeenCalledTimes(1)
  expect(screen.queryByTestId("discard-confirm")).not.toBeInTheDocument()
})

it("asks again with the new list when the files moved on while it was open", async () => {
  const actions = makeActions(preview(target("a.ts")))
  const moved = preview(target("a.ts", { stamp: "a.ts@2" }))
  actions.discard.mockResolvedValueOnce({ kind: "targetChanged" })
  render(<Harness actions={actions} request={{ paths: ["a.ts"] }} />)
  await ask()
  expect(screen.queryByTestId("discard-confirm-changed")).not.toBeInTheDocument()
  actions.previewDiscard.mockResolvedValueOnce(shown(moved))
  await confirm()

  expect(screen.getByTestId("discard-confirm-changed")).toBeInTheDocument()
  await confirm()
  expect(actions.discard).toHaveBeenLastCalledWith(
    ["a.ts"],
    expect.objectContaining({ confirmed: moved })
  )
})

it("covers the whole repository only when no paths were named, and lists it", async () => {
  const actions = makeActions(preview(target("seen.ts"), target("hidden.ts")))
  render(<Harness actions={actions} request={{}} />)
  await ask()
  expect(actions.previewDiscard).toHaveBeenCalledWith(undefined)
  expect(screen.getByTestId("discard-confirm-files")).toHaveTextContent("hidden.ts")
  expect(screen.getByTestId("discard-confirm")).toHaveTextContent(
    /Every uncommitted change in this repository/
  )
})

it("still bounds the discard by what was listed when nobody is asked", async () => {
  setConfirm(false)
  const listed = preview(target("a.ts"))
  const actions = makeActions(listed)
  render(<Harness actions={actions} request={{ paths: ["a.ts"] }} />)
  await ask()
  expect(screen.queryByTestId("discard-confirm")).not.toBeInTheDocument()
  expect(actions.discard).toHaveBeenCalledWith(
    ["a.ts"],
    expect.objectContaining({ confirmed: listed })
  )
  expect(mockToast.error).not.toHaveBeenCalled()

  actions.discard.mockResolvedValueOnce({ kind: "targetChanged" })
  await ask()
  expect(mockToast.error).toHaveBeenCalledTimes(1)
})

it("asks before a hunk goes too, shows it and says it cannot be undone", async () => {
  const actions = makeActions(preview())
  const request = { fileName: "a.ts", hunkPatch: "@@ -1 +1 @@\n-old\n+new\n" }
  render(<Harness actions={actions} request={request} />)
  await ask()
  expect(actions.discard).not.toHaveBeenCalled()
  expect(actions.previewDiscard).not.toHaveBeenCalled()
  expect(screen.getByTestId("discard-confirm-hunk")).toHaveTextContent("+new")
  expect(screen.getByTestId("discard-confirm")).toHaveTextContent(/cannot be undone/)
  await confirm()
  expect(actions.discard).toHaveBeenCalledWith([], {
    hunkPatch: request.hunkPatch,
    expectedRootDir: "/work/app",
  })
})

it("says so when nothing is left to discard", async () => {
  const actions = makeActions(preview(target("gone.ts", { tracked: false, stamp: null })))
  render(<Harness actions={actions} request={{ paths: ["gone.ts"] }} />)
  await ask()
  expect(screen.queryByTestId("discard-confirm")).not.toBeInTheDocument()
  expect(mockToast.info).toHaveBeenCalledTimes(1)
  expect(actions.discard).not.toHaveBeenCalled()
})

it("closes when the panel moves to another repository", async () => {
  const actions = makeActions(preview(target("a.ts")))
  const request = { paths: ["a.ts"] }
  const { rerender } = render(<Harness actions={actions} request={request} />)
  await ask()
  rerender(<Harness actions={actions} request={request} rootDir="/work/other" />)
  expect(screen.queryByTestId("discard-confirm")).not.toBeInTheDocument()
  expect(actions.discard).not.toHaveBeenCalled()
})

it("drops a list that arrives after the dialog was closed", async () => {
  const actions = makeActions(preview())
  let answer!: (value: unknown) => void
  actions.previewDiscard.mockReturnValue(new Promise((resolve) => (answer = resolve)))
  render(<Harness actions={actions} request={{ paths: ["a.ts"] }} />)
  await ask()
  expect(screen.getByTestId("discard-confirm-action")).toBeDisabled()
  fireEvent.click(screen.getByRole("button", { name: /cancel/i }))
  await act(async () => answer(shown(preview(target("a.ts")))))
  expect(screen.queryByTestId("discard-confirm")).not.toBeInTheDocument()
})
