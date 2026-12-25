import { defineEndpoint } from "./define-endpoint"

describe("defineEndpoint", () => {
  it("returns the definition itself and keeps its kind", () => {
    const input = {
      id: "server",
      label: "Model server",
      kind: "http" as const,
      requests: [{ method: "GET" as const, path: "/v1/models", risk: "read" as const }],
      suggestedPorts: [11434],
    }
    const endpoint = defineEndpoint(input)
    expect(endpoint).toBe(input)
    // Compiles only while the helper keeps the narrow type.
    expect(endpoint.requests[0].path).toBe("/v1/models")
  })
})
