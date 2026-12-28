/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"

import { useHostApproval } from "./use-host-approval"

it("keeps a step that waits for approval, and runs all of it again", async () => {
  const work = jest.fn<Promise<void>, []>().mockRejectedValueOnce(
    new HostConsentRequiredError("wait", "K7Q2")
  )
  const onError = jest.fn()
  const { result } = renderHook(() => useHostApproval())
  await act(() => result.current.run(work, onError))
  expect(result.current.waiting?.code).toBe("K7Q2")
  expect(result.current.busy).toBe(false)

  work.mockResolvedValueOnce(undefined)
  await act(async () => result.current.waiting?.again())
  expect(work).toHaveBeenCalledTimes(2)
  expect(result.current.waiting).toBeNull()
  expect(onError).not.toHaveBeenCalled()
})

it("hands any other failure over", async () => {
  const onError = jest.fn()
  const { result } = renderHook(() => useHostApproval())
  const failure = new Error("offline")
  await act(() => result.current.run(() => Promise.reject(failure), onError))
  expect(onError).toHaveBeenCalledWith(failure)
  expect(result.current).toMatchObject({ busy: false, waiting: null })
})

it("gives a waiting step up", async () => {
  const { result } = renderHook(() => useHostApproval())
  const wait = () => Promise.reject(new HostConsentRequiredError("wait", null))
  await act(() => result.current.run(wait, jest.fn()))
  expect(result.current.waiting).not.toBeNull()
  act(() => result.current.clear())
  expect(result.current.waiting).toBeNull()
})
