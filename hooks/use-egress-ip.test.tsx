/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"

import { fetchIpInfo, onIpInfoReset } from "@/lib/network/ip-info"

import { useEgressIp } from "./use-egress-ip"

jest.mock("@/lib/network/ip-info", () => ({ fetchIpInfo: jest.fn(), onIpInfoReset: jest.fn() }))

const fetchMock = fetchIpInfo as jest.Mock
const answers: ((ip: string) => Promise<void>)[] = []
let reset: (() => void) | null = null

beforeEach(() => {
  answers.length = 0
  fetchMock.mockReset().mockImplementation(
    () =>
      new Promise((resolve) => {
        answers.push((ip) => act(async () => resolve({ ok: true, info: { ip } })))
      })
  )
  ;(onIpInfoReset as jest.Mock).mockImplementation((listener: () => void) => {
    reset = listener
    return () => {
      reset = null
    }
  })
})

const signalOf = (call: number) => fetchMock.mock.calls[call]![0].signal as AbortSignal
const mount = (initialProps: { enabled: boolean }) =>
  renderHook((props: { enabled: boolean }) => useEgressIp(props), { initialProps })

it("looks nothing up while disabled, and ends the lookup when switched off", async () => {
  const { result, rerender } = mount({ enabled: false })
  expect(fetchMock).not.toHaveBeenCalled()
  expect(result.current).toMatchObject({ result: null, loading: false })

  rerender({ enabled: true })
  expect(result.current.loading).toBe(true)
  rerender({ enabled: false })
  expect(signalOf(0).aborted).toBe(true)
  await answers[0]!("203.0.113.7")
  expect(result.current).toMatchObject({ result: null, loading: false })
})

it("keeps the answer on screen while refreshing, and only takes the newest", async () => {
  const { result } = mount({ enabled: true })
  await answers[0]!("203.0.113.7")
  act(() => result.current.refresh())
  act(() => result.current.refresh())
  expect(result.current).toMatchObject({ loading: true, result: { info: { ip: "203.0.113.7" } } })
  expect(signalOf(1).aborted).toBe(true)

  await answers[2]!("192.0.2.2")
  await answers[1]!("192.0.2.1")
  expect(result.current).toMatchObject({ loading: false, result: { info: { ip: "192.0.2.2" } } })
})

it("drops the answer and asks again when the network changes", async () => {
  const { result, unmount } = mount({ enabled: true })
  await answers[0]!("203.0.113.7")
  act(() => reset!())
  expect(result.current).toMatchObject({ result: null, loading: true })
  await answers[1]!("198.51.100.1")
  expect(result.current).toMatchObject({ result: { info: { ip: "198.51.100.1" } } })

  act(() => reset!())
  unmount()
  expect(signalOf(2).aborted).toBe(true)
  expect(reset).toBeNull()
})

it("does not go around the proxy again on its own when the network changes", async () => {
  const onOutdated = jest.fn()
  const { result, rerender } = renderHook(
    (props: { enabled: boolean }) => useEgressIp({ ...props, bypassProxy: true, onOutdated }),
    { initialProps: { enabled: true } }
  )
  act(() => reset!())
  expect(signalOf(0).aborted).toBe(true)
  expect(onOutdated).toHaveBeenCalledTimes(1)
  expect(fetchMock).toHaveBeenCalledTimes(1)
  await answers[0]!("203.0.113.7")
  expect(result.current.result).toBeNull()

  rerender({ enabled: false })
  rerender({ enabled: true })
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(fetchMock).toHaveBeenLastCalledWith(expect.objectContaining({ bypassProxy: true }))
})
