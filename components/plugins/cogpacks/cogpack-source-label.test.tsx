/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string, vars?: Record<string, unknown>) =>
    `${namespace}.${key}${vars ? `:${JSON.stringify(vars)}` : ""}`,
}))

import { render } from "@testing-library/react"

import { CogpackSourceLabel, type CogpackSourceLabelSource } from "./cogpack-source-label"

const COMMIT = "0123456789abcdef0123456789abcdef01234567"
const NS = "plugins.cogpacks.export"

describe("CogpackSourceLabel", () => {
  it.each<[CogpackSourceLabelSource, string]>([
    [{ kind: "embedded" }, `${NS}.embedded`],
    [{ kind: "local", via: "directory" }, `${NS}.source.local`],
    [{ kind: "builtin" }, `${NS}.source.builtin`],
    [{ kind: "github", owner: "a", repo: "b", commit: COMMIT }, `${NS}.source.github:{"commit":"0123456"}`],
    [{ kind: "git", url: "https://g.example/r.git", commit: COMMIT }, `${NS}.source.git:{"commit":"0123456"}`],
    [
      { kind: "registry", registryUrl: "https://r.example", version: "1.2.0" },
      `${NS}.source.registry:{"version":"1.2.0"}`,
    ],
    [{ kind: "url", bundleUrl: "https://b.example/x.zip", sha256: "a".repeat(64) }, `${NS}.source.url`],
    [
      { kind: "openvsx", namespace: "n", name: "x", version: "3.0.0", sha256: "a".repeat(64) },
      `${NS}.source.openvsx:{"version":"3.0.0"}`,
    ],
    [
      {
        kind: "openvsx",
        namespace: "n",
        name: "x",
        version: "3.0.0",
        sha256: "a".repeat(64),
        targetPlatform: "darwin-arm64",
      },
      `${NS}.source.openvsxPlatform:{"version":"3.0.0","platform":"darwin-arm64"}`,
    ],
  ])("names %j", (source, text) => {
    const { container } = render(<CogpackSourceLabel source={source} />)
    expect(container.textContent).toBe(text)
  })
})
