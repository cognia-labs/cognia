import { readFileSync } from "node:fs"
import { join } from "node:path"

import {
  LOCAL_ENVIRONMENT_COMMAND,
  LOCAL_ENVIRONMENT_COMMANDS,
  localInvocation,
} from "./local-environment-commands"

describe("local environment commands", () => {
  it("are exactly the Host arm's COMMANDS plus Desktop local task shell commands", () => {
    const envSource = readFileSync(
      join(process.cwd(), "crates/cognia-companion-rpc/src/rpc/environment.rs"),
      "utf8"
    )
    const envBlock = envSource.match(/pub const COMMANDS: &\[&str\] = &\[([\s\S]*?)\];/)
    expect(envBlock).not.toBeNull()
    const envRust = [...(envBlock?.[1] ?? "").matchAll(/"([a-z_]+)"/g)]
      .map((match) => match[1])
      .filter((name) => name.startsWith("environment_"))

    const serviceSource = readFileSync(
      join(process.cwd(), "crates/cognia-companion-rpc/src/rpc/service_plane.rs"),
      "utf8"
    )
    const taskShellBlock = serviceSource.match(
      /pub\(super\) const TASK_SHELL_COMMANDS: &\[&str\] = &\[([\s\S]*?)\];/
    )
    expect(taskShellBlock).not.toBeNull()
    const taskShellRust = [...(taskShellBlock?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map(
      (match) => match[1]
    )

    expect(new Set([...envRust, ...taskShellRust])).toEqual(new Set(LOCAL_ENVIRONMENT_COMMANDS))
  })

  it("routes an environment command through the local dispatcher", () => {
    expect(localInvocation("environment_delivery_list", { agentId: "agent-1" })).toEqual({
      command: LOCAL_ENVIRONMENT_COMMAND,
      args: { name: "environment_delivery_list", args: { agentId: "agent-1" } },
    })
    expect(localInvocation("environment_driver_status", { a: 1 })).toEqual({
      command: LOCAL_ENVIRONMENT_COMMAND,
      args: { name: "environment_driver_status", args: { a: 1 } },
    })
    expect(localInvocation("environment_catalog_list")).toEqual({
      command: LOCAL_ENVIRONMENT_COMMAND,
      args: { name: "environment_catalog_list", args: {} },
    })
  })

  it("leaves every other command untouched", () => {
    expect(localInvocation("greet", { name: "x" })).toEqual({
      command: "greet",
      args: { name: "x" },
    })
    expect(localInvocation(LOCAL_ENVIRONMENT_COMMAND)).toEqual({
      command: LOCAL_ENVIRONMENT_COMMAND,
      args: undefined,
    })
  })
})
