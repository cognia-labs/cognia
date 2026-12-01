import {
  createLightweightSshWorkspace,
  LIGHTWEIGHT_SSH_BADGE,
  LIGHTWEIGHT_SSH_CAPABILITIES,
  LightweightSshTrustError,
  probeOpenSshTransport,
  runLightweightSshCommand,
} from "./lightweight-ssh-workspace"
import type { SshHostProfile } from "@/lib/terminal/ssh-profiles"

const PROFILE: SshHostProfile = {
  id: "ssh-1",
  name: "Dev Server",
  host: "dev.example.com",
  port: 22,
  username: "alice",
  authMethod: "agent",
  localForwards: [
    { id: "l1", localPort: 8080, remoteHost: "127.0.0.1", remotePort: 80, enabled: true },
  ],
  dynamicForwards: [{ id: "d1", localPort: 1080, enabled: true }],
}

describe("lightweight SSH workspace (D1.2)", () => {
  it("exposes honest no-sandbox / shell-equivalent / stops-on-disconnect security metadata", () => {
    expect(LIGHTWEIGHT_SSH_BADGE).toEqual({
      mode: "lightweight-ssh",
      isolationLevel: "none",
      shellEquivalent: true,
      stopsOnDisconnect: true,
    })
    expect(LIGHTWEIGHT_SSH_CAPABILITIES.supported).toContain("sftpFiles")
    expect(LIGHTWEIGHT_SSH_CAPABILITIES.supported).toContain("builtinAgentRemoteTools")
    expect(LIGHTWEIGHT_SSH_CAPABILITIES.requiresHostInstall).toEqual(
      expect.arrayContaining(["offlineRuns", "sandboxIsolation", "scheduledTasks", "bots"])
    )
  })

  it("refuses remote command execution until the remote workspace is trusted", async () => {
    const call = jest.fn()
    await expect(
      runLightweightSshCommand({
        profile: PROFILE,
        allProfiles: [PROFILE],
        command: "uname -a",
        workspaceTrusted: false,
        call,
      })
    ).rejects.toBeInstanceOf(LightweightSshTrustError)
    expect(call).not.toHaveBeenCalled()
  })

  it("strips port forwards and invokes ssh_exec_command when workspace is trusted", async () => {
    const call = jest.fn(async () => ({
      exitCode: 0,
      stdout: "Linux dev 6.8\n",
      stderr: "",
      truncated: false,
      durationMs: 42,
      hostKeyFingerprint: "SHA256:abc",
      transport: "russh" as const,
    }))
    const res = await runLightweightSshCommand({
      profile: PROFILE,
      allProfiles: [PROFILE],
      command: "uname -sr",
      cwd: "/srv/app",
      timeoutSecs: 15,
      workspaceTrusted: true,
      call: call as never,
    })
    expect(call).toHaveBeenCalledWith("ssh_exec_command", {
      request: expect.objectContaining({
        command: "uname -sr",
        cwd: "/srv/app",
        timeoutSecs: 15,
        profile: expect.objectContaining({
          host: "dev.example.com",
          localForwards: [],
          remoteForwards: [],
          hostKeyTrustPolicy: "strict",
        }),
      }),
    })
    expect(res.stdout).toBe("Linux dev 6.8\n")
    expect(res.security).toEqual(LIGHTWEIGHT_SSH_BADGE)
  })

  it("binds default cwd and workspace trust in createLightweightSshWorkspace", async () => {
    const call = jest.fn(async () => ({
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      truncated: false,
      durationMs: 5,
      hostKeyFingerprint: "SHA256:abc",
      transport: "openssh" as const,
    }))
    const ws = createLightweightSshWorkspace({
      profile: { ...PROFILE, transport: "openssh" },
      allProfiles: [PROFILE],
      remoteRoot: "/home/alice/repo",
      workspaceTrusted: true,
      call: call as never,
    })
    const out = await ws.exec("git status -s")
    expect(out.transport).toBe("openssh")
    expect(call).toHaveBeenCalledWith(
      "ssh_exec_command",
      expect.objectContaining({
        request: expect.objectContaining({
          cwd: "/home/alice/repo",
          profile: expect.objectContaining({ transport: "openssh" }),
        }),
      })
    )
  })

  it("reports OpenSSH probe unavailable outside Tauri", async () => {
    await expect(probeOpenSshTransport()).resolves.toEqual({
      available: false,
      path: null,
      version: null,
    })
  })
})
