/**
 * @jest-environment jsdom
 */

import { act, renderHook, waitFor } from "@testing-library/react"

import { readHostPerson } from "@/lib/identity/host-person"
import { isTauri, transport } from "@/lib/tauri"

import { useHostDeviceFacts } from "./use-host-device-facts"

jest.mock("@/lib/tauri", () => ({
  isTauri: jest.fn(() => true),
  transport: { call: jest.fn() },
}))
jest.mock("@/lib/identity/host-person", () => ({ readHostPerson: jest.fn() }))

const call = jest.mocked(transport.call)

beforeEach(() => {
  jest.mocked(isTauri).mockReturnValue(true)
  call.mockReset().mockResolvedValue([{ deviceId: "dev-1", restricted: true }])
  jest
    .mocked(readHostPerson)
    .mockReset()
    .mockResolvedValue({ userId: "usr_ada" } as never)
})

describe("useHostDeviceFacts", () => {
  it("says it has not asked yet, then gives the Host's answer, and re-reads on refresh", async () => {
    const { result } = renderHook(() => useHostDeviceFacts())
    expect(result.current.hostDevices).toBeUndefined()
    await waitFor(() => expect(result.current.hostDevices?.get("dev-1")?.restricted).toBe(true))
    expect(result.current.hostPersonUserId).toBe("usr_ada")

    call.mockResolvedValue([{ deviceId: "dev-1", restricted: false }])
    await act(() => result.current.refresh())
    expect(result.current.hostDevices?.get("dev-1")?.restricted).toBe(false)
  })

  it.each([
    ["the read fails", () => call.mockRejectedValue(new Error("unreachable"))],
    ["the Host answers with something else", () => call.mockResolvedValue("nope")],
    ["this shell is not the Host", () => jest.mocked(isTauri).mockReturnValue(false)],
  ])("is null, not empty, when %s", async (_name, arrange) => {
    arrange()
    jest.mocked(readHostPerson).mockRejectedValue(new Error("unreachable"))
    const { result } = renderHook(() => useHostDeviceFacts())
    await waitFor(() => expect(result.current.hostDevices).toBeNull())
    expect(result.current.hostPersonUserId).toBeUndefined()
  })
})
