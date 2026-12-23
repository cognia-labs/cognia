/** @jest-environment jsdom */
import { renderHook } from "@testing-library/react"

import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import { useGlanceHost } from "./use-glance-host"

jest.mock("@/hooks/use-runtime-snapshot", () => ({ useRuntimeSnapshot: jest.fn() }))
const runtime = useRuntimeSnapshot as jest.Mock

const host = (compatible: boolean, operations: string[]) => ({
  target: { kind: "companion" },
  host: { compatible, operations },
})

it.each([
  ["a device of its own", { target: { kind: "local" }, host: null }, false, false],
  ["a paired one before the manifest", { target: { kind: "companion" }, host: null }, true, null],
  ["a computer that serves glance", host(true, ["glance_subscribe"]), true, true],
  ["one that does not", host(true, []), true, false],
  ["one of another contract", host(false, ["glance_subscribe"]), true, false],
])("reads %s", (_case, snapshot, paired, supported) => {
  runtime.mockReturnValue(snapshot)
  expect(renderHook(() => useGlanceHost()).result.current).toEqual({ paired, supported })
})
