jest.mock("@/lib/tauri", () => ({
  isTauri: jest.fn(() => true),
  transport: { call: jest.fn() },
}))

import { transport } from "@/lib/tauri"
import {
  defaultSecretRefForVariable,
  grantProjectSecret,
  listProjectSecrets,
  looksLikeSecretVariableName,
  parseDotEnv,
  preflightProjectSecrets,
  setProjectSecret,
} from "./project-secrets"

const mockCall = transport.call as jest.Mock

beforeEach(() => {
  mockCall.mockReset()
})

describe("project-secrets helpers (F3, F21)", () => {
  it("classifies secret-like variable names while allowing ordinary config names", () => {
    expect(looksLikeSecretVariableName("OPENAI_API_KEY")).toBe(true)
    expect(looksLikeSecretVariableName("NPM_TOKEN")).toBe(true)
    expect(looksLikeSecretVariableName("DB_PASSWORD")).toBe(true)
    expect(looksLikeSecretVariableName("DATABASE_URL")).toBe(true)
    expect(looksLikeSecretVariableName("NODE_ENV")).toBe(false)
    expect(looksLikeSecretVariableName("LOG_LEVEL")).toBe(false)
  })

  it("derives safe default secret reference names without ':' or traversal", () => {
    expect(defaultSecretRefForVariable("OPENAI_API_KEY")).toBe("openai_api_key")
    expect(defaultSecretRefForVariable("bad:../name")).toBe("bad__/name")
  })

  it("parses .env files with secret classification, comments, quotes and invalid line numbers", () => {
    const parsed = parseDotEnv(
      [
        "# comment line",
        'export API_TOKEN="tok_123"',
        "NODE_ENV=development # inline comment",
        "1INVALID=bad",
        "BROKEN_LINE_WITHOUT_EQUALS",
      ].join("\n")
    )
    expect(parsed.skippedComments).toBe(1)
    expect(parsed.invalidLines).toEqual([4, 5])
    expect(parsed.entries).toEqual([
      { line: 2, variable: "API_TOKEN", value: "tok_123", looksSecret: true, validName: true },
      { line: 3, variable: "NODE_ENV", value: "development", looksSecret: false, validName: true },
    ])
  })

  it("dispatches list, preflight, set and grant through the bound route transport", async () => {
    mockCall.mockResolvedValueOnce([
      { name: "npm_token", revision: "r1", authorizedWorkspaces: [] },
    ])
    const listed = await listProjectSecrets()
    expect(listed).toHaveLength(1)
    expect(mockCall).toHaveBeenCalledWith("project_environment_secret_list", {})

    mockCall.mockResolvedValueOnce([{ keyringRef: "npm_token", status: "bound", revision: "r1" }])
    const checked = await preflightProjectSecrets("/repo", ["npm_token"])
    expect(checked[0].status).toBe("bound")
    expect(mockCall).toHaveBeenLastCalledWith("project_environment_secret_preflight", {
      cwd: "/repo",
      refs: ["npm_token"],
    })

    mockCall.mockResolvedValueOnce({
      name: "npm_token",
      revision: "r2",
      authorizedWorkspaces: ["/repo"],
    })
    await setProjectSecret({ name: "npm_token", value: "s", cwd: "/repo" })
    expect(mockCall).toHaveBeenLastCalledWith("project_environment_secret_set", {
      name: "npm_token",
      value: "s",
      cwd: "/repo",
    })

    mockCall.mockResolvedValueOnce({
      name: "npm_token",
      revision: "r2",
      authorizedWorkspaces: ["/repo"],
    })
    await grantProjectSecret({ name: "npm_token", cwd: "/repo" })
    expect(mockCall).toHaveBeenLastCalledWith("project_environment_secret_grant", {
      name: "npm_token",
      cwd: "/repo",
    })
  })
})
