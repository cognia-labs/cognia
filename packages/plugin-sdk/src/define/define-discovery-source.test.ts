import { defineDiscoverySource, discoveryFailure } from "./define-discovery-source"

describe("defineDiscoverySource", () => {
  it("returns the definition itself (no copy, no validation)", () => {
    const input = {
      id: "models",
      label: "Model server",
      endpoint: "server",
      reads: [{ id: "models", label: "Models", records: ["service" as const] }],
      entry: "discovery.js",
      export: "createDiscovery",
    }
    expect(defineDiscoverySource(input)).toBe(input)
  })
})

describe("discoveryFailure", () => {
  it("is an error that carries the reason", () => {
    const failure = discoveryFailure("not-running", "exit code 1")
    expect(failure).toBeInstanceOf(Error)
    expect(failure.reason).toBe("not-running")
    expect(failure.message).toBe("exit code 1")
  })

  it("uses the reason as message when there is nothing to add", () => {
    expect(discoveryFailure("unreachable").message).toBe("unreachable")
  })
})
