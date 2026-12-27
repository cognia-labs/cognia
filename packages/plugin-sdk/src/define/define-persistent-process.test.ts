import { definePersistentProcess } from "./define-persistent-process"

describe("definePersistentProcess", () => {
  it("returns the definition itself (no copy, no validation)", () => {
    const input = {
      id: "api",
      label: "API server",
      scope: "workspace" as const,
      program: { kind: "workspace" as const, relPaths: ["node_modules/.bin/serve"] },
      argv: [{ port: "http", prefix: "--port=" }],
      ports: [{ name: "http", preferred: 4000 }],
      ready: { kind: "http" as const, port: "http", path: "/health" },
    }
    expect(definePersistentProcess(input)).toBe(input)
  })
})
