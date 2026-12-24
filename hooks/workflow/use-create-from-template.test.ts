/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"
import { toast } from "sonner"
import { __resetPortsForTesting, __setPortForTesting } from "@/lib/modules/ports"

import { useCreateFromTemplate } from "./use-create-from-template"

const push = jest.fn()

jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))
jest.mock("@/hooks/use-platform", () => ({ usePlatform: () => "tauri" }))

const definition = { id: "acme:report", version: "1.0.0", contentHash: "hash" } as never
const createFrom = jest.fn()

beforeEach(() => {
  jest.clearAllMocks()
  __setPortForTesting("workflow-from-template", { create: createFrom })
})
afterEach(() => __resetPortsForTesting())

describe("useCreateFromTemplate", () => {
  it("creates the workflow and opens it", async () => {
    createFrom.mockResolvedValue("wf new")
    const { result } = renderHook(() => useCreateFromTemplate())
    await act(() => result.current.create(definition))
    expect(createFrom).toHaveBeenCalledWith(definition, "desktop")
    expect(push).toHaveBeenCalledWith("/workflows/editor?id=wf%20new")
  })

  it("sends a template that needs a decision to the template library", async () => {
    createFrom.mockResolvedValue(null)
    const { result } = renderHook(() => useCreateFromTemplate())
    await act(() => result.current.create(definition))
    expect(push).toHaveBeenCalledWith("/templates?definition=acme%3Areport")
  })

  it("reports a failure and allows another try", async () => {
    createFrom.mockRejectedValue(new Error("Template definition acme:report not found"))
    const { result } = renderHook(() => useCreateFromTemplate())
    await act(() => result.current.create(definition))
    expect(toast.error).toHaveBeenCalledWith("Template definition acme:report not found")
    expect(push).not.toHaveBeenCalled()
    expect(result.current.creating).toBeUndefined()
  })
})
