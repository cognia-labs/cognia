import { port } from "./workflow-from-template"

const preflight = jest.fn()
const instantiate = jest.fn()

jest.mock("../runtime", () => ({
  getTemplateRuntime: () => ({
    service: {
      preflight: (...args: unknown[]) => preflight(...args),
      instantiate: (...args: unknown[]) => instantiate(...args),
    },
  }),
}))

beforeEach(() => jest.clearAllMocks())

describe("workflow-from-template port", () => {
  it("creates from the exact version", async () => {
    const plan = { status: "ready" }
    preflight.mockResolvedValue(plan)
    instantiate.mockResolvedValue({ resources: [{ domain: "workflow", id: "wf-1" }] })
    await expect(port.create({ id: "acme:report", version: "1.0.0" }, "web")).resolves.toBe("wf-1")
    expect(preflight).toHaveBeenCalledWith({
      definitionId: "acme:report",
      version: "1.0.0",
      platform: "web",
      bindings: {},
    })
    expect(instantiate).toHaveBeenCalledWith({ plan, confirmed: false })
  })

  it("creates nothing while the template needs a decision", async () => {
    preflight.mockResolvedValue({ status: "needs-confirmation" })
    await expect(port.create({ id: "draft", version: null }, "desktop")).resolves.toBeNull()
    expect(preflight).toHaveBeenCalledWith({
      definitionId: "draft",
      platform: "desktop",
      bindings: {},
    })
    expect(instantiate).not.toHaveBeenCalled()
  })

  it("fails when the template made something else", async () => {
    preflight.mockResolvedValue({ status: "ready" })
    instantiate.mockResolvedValue({ resources: [] })
    await expect(port.create({ id: "x", version: null }, "web")).rejects.toThrow(
      "created no workflow"
    )
  })
})
