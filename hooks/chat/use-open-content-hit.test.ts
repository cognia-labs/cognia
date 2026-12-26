/** @jest-environment jsdom */

import { act, renderHook } from "@testing-library/react"

const mockJump = jest.fn(async (..._args: unknown[]): Promise<string> => "landed")
jest.mock("@/lib/chat/cross-session-jump", () => ({
  jumpToSessionMessageOutcome: (...args: unknown[]) => mockJump(...args),
}))
const mockToastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => mockToastError(...args) } }))
jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

import { useOpenContentHit } from "./use-open-content-hit"

const hits = new Map([
  ["a", { messageId: "m-1", snippet: { text: "words", positions: [] } }],
  ["b", { messageId: "m-2", snippet: { text: "words", positions: [] } }],
])

function setup(onSelect: (id: string) => boolean | void = jest.fn()) {
  const { result } = renderHook(() =>
    useOpenContentHit({ onSelect, hits, contentOnlyIds: new Set(["a"]) })
  )
  return { open: result.current, onSelect }
}

beforeEach(() => {
  mockJump.mockReset().mockResolvedValue("landed")
  mockToastError.mockClear()
})

it("opens a content-only row at the message that matched", async () => {
  const { open, onSelect } = setup()
  await act(async () => {
    expect(open("a")).toBe(true)
  })
  expect(onSelect).toHaveBeenCalledWith("a")
  expect(mockJump).toHaveBeenCalledWith("a", "m-1", { align: "center" })
  expect(mockToastError).not.toHaveBeenCalled()
})

it("opens a title match as it is, though its messages matched too", async () => {
  const { open, onSelect } = setup()
  await act(async () => void open("b"))
  expect(onSelect).toHaveBeenCalledWith("b")
  expect(mockJump).not.toHaveBeenCalled()
})

it("jumps nowhere when the conversation was refused", async () => {
  const { open } = setup(() => false)
  await act(async () => {
    expect(open("a")).toBe(false)
  })
  expect(mockJump).not.toHaveBeenCalled()
})

it.each([
  ["missing", 1],
  ["unavailable", 1],
  // The reader opened something else before it landed.
  ["left", 0],
])("on a jump that ends %s, says so %i time(s)", async (outcome, times) => {
  mockJump.mockResolvedValue(outcome)
  const { open } = setup()
  await act(async () => void open("a"))
  expect(mockToastError).toHaveBeenCalledTimes(times)
  if (times) expect(mockToastError).toHaveBeenCalledWith("jumpFailed")
})
