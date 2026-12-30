import { resolveBuiltinProcessSandbox } from "./builtin-process-sandbox"
import type { ResolvedConfig } from "../../config/schema"

const config = (sandbox?: unknown) => ({ cwd: "/workspace", sandbox }) as ResolvedConfig
it("keeps disabled and remote sandboxes out of the local launcher", () => {
  expect(resolveBuiltinProcessSandbox(config())).toBeUndefined()
  expect(resolveBuiltinProcessSandbox(config({ enabled: true, tier: "microvm" }))).toBeUndefined()
})
it("confines local processes to the workspace and disables network by default", () => {
  expect(
    resolveBuiltinProcessSandbox(config({ enabled: true, tier: "os" }), () => "/launcher", "linux")
  ).toEqual({
    launcher: "/launcher",
    writableRoots: ["/workspace"],
    readableRoots: ["/workspace"],
    network: false,
  })
})
it("keeps missing helpers fail closed and resolves configured roots", () => {
  expect(
    resolveBuiltinProcessSandbox(
      config({
        enabled: true,
        policy: { writableRoots: ["build"], readableRoots: ["../deps"], network: "allowlist" },
      }),
      () => undefined,
      "linux"
    )
  ).toEqual({
    launcher: "",
    unavailableReason: expect.stringContaining("does not support network allowlists"),
    writableRoots: ["/workspace/build"],
    readableRoots: ["/workspace", "/deps"],
    network: false,
  })
})
it("explains a platform without a sandbox instead of asking for a reinstall or another policy", () => {
  for (const sandbox of [{ enabled: true }, { enabled: true, policy: { network: "allowlist" } }]) {
    const scope = resolveBuiltinProcessSandbox(config(sandbox), () => "C:\\launcher.exe", "win32")
    expect(scope?.unavailableReason).toContain("on Windows")
    expect(scope?.unavailableReason).toContain("cognia-agent config set sandbox.enabled false")
    expect(scope?.unavailableReason).not.toContain("network allowlists")
  }
})
