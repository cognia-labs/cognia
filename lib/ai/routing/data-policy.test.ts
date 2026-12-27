import type { AppSettings } from "@cognia/agent-config-types"
import { mayCogniaPickProvider, type DataPolicySettings } from "./data-policy"

function settings(
  autoRouting: Partial<NonNullable<AppSettings["autoRouting"]>>,
  rest: Partial<DataPolicySettings> = {}
): DataPolicySettings {
  return { autoRouting: { enabled: false, ...autoRouting }, ...rest } as DataPolicySettings
}

const localOnly = { dataPolicy: { locality: "local-only" } } as Partial<
  NonNullable<AppSettings["autoRouting"]>
>

describe("mayCogniaPickProvider", () => {
  it("allows everything while no policy is set", () => {
    expect(mayCogniaPickProvider("openai", undefined)).toBe(true)
    expect(mayCogniaPickProvider("openai", settings({}))).toBe(true)
  })

  it("holds while Auto is off", () => {
    expect(mayCogniaPickProvider("openai", settings(localOnly))).toBe(false)
    expect(mayCogniaPickProvider("ollama", settings(localOnly))).toBe(true)
  })

  it("decides locality by address, not by name", () => {
    const policy = settings(localOnly, {
      providerSettings: {
        ollama: { baseURL: "https://gpu.example.com" },
      } as unknown as AppSettings["providerSettings"],
      customProviders: [
        { id: "lan", baseURL: "http://192.168.1.4:1234/v1" },
      ] as unknown as AppSettings["customProviders"],
    })
    expect(mayCogniaPickProvider("ollama", policy)).toBe(false)
    expect(mayCogniaPickProvider("lan", policy)).toBe(true)
  })

  it("reads the allow list and both exclusion lists", () => {
    expect(
      mayCogniaPickProvider(
        "openai",
        settings({
          dataPolicy: { allowedProviderIds: ["anthropic"] },
        } as never)
      )
    ).toBe(false)
    expect(
      mayCogniaPickProvider(
        "openai",
        settings({ dataPolicy: { excludedProviderIds: ["openai"] } } as never)
      )
    ).toBe(false)
    expect(
      mayCogniaPickProvider("openai", settings({ excludedProviders: ["openai"] } as never))
    ).toBe(false)
  })
})
