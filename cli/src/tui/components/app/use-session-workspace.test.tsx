import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { act, renderHook } from "@testing-library/react"

import { DEFAULT_RESOLVED_CONFIG } from "../../../config/schema"
import { useSessionWorkspace } from "./use-session-workspace"

it("keeps terminal preferences across projects without inheriting the source project's permissions", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tui-project-"))
  const cwd = path.join(home, "other")
  const config = {
    ...DEFAULT_RESOLVED_CONFIG,
    cwd: path.join(home, "first"),
    permissionMode: "bypassPermissions" as const,
    sidebar: true,
    mouse: "scroll" as const,
    additionalRoots: ["/first-only"],
  }
  fs.mkdirSync(path.join(cwd, ".cognia"), { recursive: true })
  fs.writeFileSync(
    path.join(cwd, ".cognia", "config.json"),
    JSON.stringify({ permissionMode: "default", locale: "zh-CN" })
  )
  try {
    const { result } = renderHook(() =>
      useSessionWorkspace({ sessionId: "a", trusted: true, config }, home, false)
    )
    act(() => result.current.open("b", config, cwd))
    expect(result.current.selected).toBe(1)
    expect(result.current.panes[1]).toMatchObject({
      sessionId: "b",
      trusted: false,
      replay: true,
      config: { cwd, permissionMode: "default", locale: "zh-CN", sidebar: true, mouse: "scroll" },
    })
    expect(result.current.panes[1].config.additionalRoots ?? []).toEqual([])
    act(() => result.current.open("new", config))
    expect(result.current.panes[2]).toMatchObject({ config, trusted: true, replay: false })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
