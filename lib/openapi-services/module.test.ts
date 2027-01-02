import { WORKFLOW_NODE_KINDS } from "@cognia/plugin-contract/types/workflow/visual"
import openApiServices from "./module"

describe("the openapi-services manifest", () => {
  it("offers its tools to conversations: looking up is free, a change asks every time", async () => {
    expect(openApiServices.tools!.declare).toEqual({
      openapi_operations: { consent: "allow", effect: "read" },
      openapi_read: { consent: "default", effect: "read", network: true },
      openapi_write: { consent: "per-call", effect: "outbound", network: true },
    })
    expect(openApiServices.tools?.when?.requires).toEqual(["session"])
    const { toolFamily } = await openApiServices.tools!.load()
    expect(typeof toolFamily.run).toBe("function")
  })

  it("contributes its steps, its directory and the catalog start", async () => {
    const { workflowNodeKinds } = await openApiServices.workflowNodes!.load()
    expect(WORKFLOW_NODE_KINDS).toEqual(expect.arrayContaining([...workflowNodeKinds]))
    expect(openApiServices.provides?.map(({ port }) => port)).toEqual(["openapi-directory"])
    expect(openApiServices.runtimes?.map(({ name }) => name)).toEqual(["openapi-catalog"])
  })
})
