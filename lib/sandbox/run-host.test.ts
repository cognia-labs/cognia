const headless = jest.fn(() => false)
const alwaysOn = jest.fn((_session: undefined) => false)
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isHeadlessHost: () => headless(),
}))
jest.mock("@/lib/chat/session-host-binding", () => ({
  runsOnAlwaysOnHost: (session: undefined) => alwaysOn(session),
}))

import { currentRunHost, isSharedHost } from "./run-host"

const mode = process.env.COGNIA_DEPLOYMENT_MODE
beforeEach(() => {
  delete process.env.COGNIA_DEPLOYMENT_MODE
  headless.mockReturnValue(false)
  alwaysOn.mockReturnValue(false)
})
afterAll(() => {
  if (mode === undefined) delete process.env.COGNIA_DEPLOYMENT_MODE
  else process.env.COGNIA_DEPLOYMENT_MODE = mode
})

const answering = (multiTenant: boolean) => jest.fn(async () => ({ multiTenant }))
const failing = (code: string) =>
  jest.fn(async () => {
    throw { code, message: code }
  })

describe("currentRunHost", () => {
  it("is a desktop's own processes, without asking for the catalog", async () => {
    const catalog = answering(true)
    await expect(currentRunHost(catalog)).resolves.toEqual({ alwaysOn: false, multiTenant: false })
    expect(catalog).not.toHaveBeenCalled()
  })

  it("is the always-on Host this window works with, as its catalog describes it", async () => {
    alwaysOn.mockReturnValue(true)
    for (const multiTenant of [false, true]) {
      await expect(currentRunHost(answering(multiTenant))).resolves.toEqual({
        alwaysOn: true,
        multiTenant,
      })
    }
  })

  it("knows on the Host itself how it was deployed, whatever its catalog says", async () => {
    headless.mockReturnValue(true)
    process.env.COGNIA_DEPLOYMENT_MODE = "multi-tenant"
    const catalog = failing("sandbox_store_unavailable")
    await expect(currentRunHost(catalog)).resolves.toEqual({ alwaysOn: true, multiTenant: true })
    expect(catalog).not.toHaveBeenCalled()
    expect(alwaysOn).not.toHaveBeenCalled()
  })

  it("stays an always-on Host when its catalog cannot be read", async () => {
    alwaysOn.mockReturnValue(true)
    await expect(currentRunHost(failing("host_unreachable"))).resolves.toEqual({
      alwaysOn: true,
      multiTenant: false,
    })
  })
})

describe("isSharedHost", () => {
  it("is not shared without a sandbox pool, and unknown when the Host does not answer", async () => {
    await expect(isSharedHost(answering(true))).resolves.toBe(true)
    await expect(isSharedHost(failing("sandbox_pool_disabled"))).resolves.toBe(false)
    await expect(isSharedHost(failing("host_unreachable"))).rejects.toMatchObject({
      code: "host_unreachable",
    })
  })
})
