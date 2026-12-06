const mockHasHostRuntime = jest.fn(() => true)
jest.mock("@/lib/platform/capabilities", () => ({
  hasHostRuntime: () => mockHasHostRuntime(),
}))
jest.mock("@/lib/tauri", () => ({
  isTauri: jest.fn(() => true),
  transport: { call: jest.fn() },
}))

import { isTauri, transport } from "@/lib/tauri"
import {
  PROJECT_SECRET_LEASE_OPERATIONS,
  defaultSecretRefForVariable,
  deleteProjectSecret,
  grantProjectSecret,
  listProjectSecrets,
  looksLikeSecretVariableName,
  parseDotEnv,
  preflightProjectSecrets,
  requestProjectSecretsLease,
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

  it("allows paired non-Tauri Host runtimes and rejects web-standalone without a Host", async () => {
    ;(isTauri as jest.Mock).mockReturnValueOnce(false)
    mockHasHostRuntime.mockReturnValueOnce(true)
    mockCall.mockResolvedValueOnce([])
    await expect(listProjectSecrets()).resolves.toEqual([])

    ;(isTauri as jest.Mock).mockReturnValueOnce(false)
    mockHasHostRuntime.mockReturnValueOnce(false)
    await expect(listProjectSecrets()).rejects.toThrow(/desktop or paired Host/i)

    ;(isTauri as jest.Mock).mockReturnValueOnce(false)
    mockHasHostRuntime.mockReturnValueOnce(false)
    await expect(preflightProjectSecrets("/repo", ["npm_token"])).rejects.toThrow(
      /desktop or paired Host/i
    )
  })

  it("issues an admin lease on a pinned remote route and forwards adminLease on secret writes (F3, F4)", async () => {
    const remoteCall = jest.fn()
    const route = {
      hostKey: "remote:mini",
      scopeKey: "remote:mini",
      cacheable: true,
      remote: true,
      reachableAfterSwitch: true,
      transport: { call: remoteCall },
      usesDefaultTransport: false,
      isCurrent: () => true,
      assertCurrent: jest.fn(),
      release: jest.fn(),
    }

    remoteCall.mockResolvedValueOnce({
      token: "lease-xyz",
      operations: [...PROJECT_SECRET_LEASE_OPERATIONS],
      expiresAt: Date.now() + 600_000,
    })
    const lease = await requestProjectSecretsLease(route)
    expect(lease.token).toBe("lease-xyz")
    expect(remoteCall).toHaveBeenCalledWith("host_admin_lease_issue", {
      operations: [...PROJECT_SECRET_LEASE_OPERATIONS],
      ttlSeconds: 600,
    })

    remoteCall.mockResolvedValueOnce({
      name: "api_token",
      revision: "r1",
      authorizedWorkspaces: ["/repo"],
    })
    await setProjectSecret(
      { name: "api_token", value: "sk-remote", cwd: "/repo", adminLease: lease.token },
      route
    )
    expect(remoteCall).toHaveBeenLastCalledWith("project_environment_secret_set", {
      name: "api_token",
      value: "sk-remote",
      cwd: "/repo",
      adminLease: "lease-xyz",
    })

    remoteCall.mockResolvedValueOnce({
      name: "api_token",
      revision: "r1",
      authorizedWorkspaces: ["/repo"],
    })
    await grantProjectSecret({ name: "api_token", cwd: "/repo", adminLease: lease.token }, route)
    expect(remoteCall).toHaveBeenLastCalledWith("project_environment_secret_grant", {
      name: "api_token",
      cwd: "/repo",
      adminLease: "lease-xyz",
    })

    remoteCall.mockResolvedValueOnce(true)
    await deleteProjectSecret("api_token", route, lease.token)
    expect(remoteCall).toHaveBeenLastCalledWith("project_environment_secret_delete", {
      name: "api_token",
      adminLease: "lease-xyz",
    })
  })
})
