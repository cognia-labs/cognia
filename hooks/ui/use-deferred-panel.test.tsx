import { act, renderHook, waitFor } from "@testing-library/react"
import { toast } from "sonner"
import { useDeferredPanel } from "./use-deferred-panel"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))
jest.mock("@cognia/logging", () => ({ loggers: { ui: { warn: jest.fn() } } }))

const Panel = () => null

it("does not mount a closed panel until visited, then keeps the same component for exit and reopen", async () => {
  const load = jest.fn(async () => Panel)
  const close = jest.fn()
  const { result, rerender } = renderHook((open) => useDeferredPanel(open, load, {}, close), {
    initialProps: false,
  })
  expect(load).not.toHaveBeenCalled()
  rerender(true)
  await waitFor(() => expect(result.current?.type).toBe(Panel))
  rerender(false)
  expect(result.current?.type).toBe(Panel)
  rerender(true)
  expect(load).toHaveBeenCalledTimes(1)
  expect(close).not.toHaveBeenCalled()
})

it("dismisses a failed request and allows another attempt without remounting the host", async () => {
  const load = jest.fn(async () => Panel).mockRejectedValueOnce(new Error("offline"))
  const close = jest.fn()
  const { result, rerender } = renderHook((open) => useDeferredPanel(open, load, {}, close), {
    initialProps: true,
  })
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1))
  expect(toast.error).toHaveBeenCalledWith("title")
  rerender(false)
  rerender(true)
  await waitFor(() => expect(result.current?.type).toBe(Panel))
  expect(load).toHaveBeenCalledTimes(2)
})

it("ignores a late import after dismissal", async () => {
  const { promise, resolve } = Promise.withResolvers<typeof Panel>()
  const load = () => promise
  const close = jest.fn()
  const { result, rerender } = renderHook((open) => useDeferredPanel(open, load, {}, close), {
    initialProps: true,
  })
  rerender(false)
  await act(async () => resolve(Panel))
  expect(result.current).toBeNull()
  expect(close).not.toHaveBeenCalled()
})

it("keeps a reopened panel alive when its previous request fails late", async () => {
  const first = Promise.withResolvers<typeof Panel>()
  const load = jest.fn(async () => Panel).mockReturnValueOnce(first.promise)
  const close = jest.fn()
  jest.mocked(toast.error).mockClear()
  const { result, rerender } = renderHook((open) => useDeferredPanel(open, load, {}, close), {
    initialProps: true,
  })
  rerender(false)
  rerender(true)
  await waitFor(() => expect(result.current?.type).toBe(Panel))
  await act(async () => first.reject(new Error("stale import")))
  expect(result.current?.type).toBe(Panel)
  expect(close).not.toHaveBeenCalled()
  expect(toast.error).not.toHaveBeenCalled()
})
