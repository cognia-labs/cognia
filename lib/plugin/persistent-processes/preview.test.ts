import type { PluginPersistentProcessDef } from "@cognia/plugin-contract/types/plugin/index"

import { previewUrlOf } from "./preview"
import { processRecord } from "./test-record"

const manifest = (preview?: PluginPersistentProcessDef["preview"]) => ({
  persistentProcesses: [{ id: "api", preview } as PluginPersistentProcessDef],
})

describe("previewUrlOf", () => {
  it("names the declared page on the assigned port", () => {
    expect(previewUrlOf(manifest({ port: "http" }), processRecord())).toBe(
      "http://127.0.0.1:41001/"
    )
    expect(
      previewUrlOf(
        manifest({ port: "http", path: "/a?b=1" }),
        processRecord({ state: "unhealthy" })
      )
    ).toBe("http://127.0.0.1:41001/a?b=1")
  })

  it("cannot be led to another host", () => {
    const url = previewUrlOf(manifest({ port: "http", path: "@evil.example/" }), processRecord())
    expect(new URL(url as string).host).toBe("127.0.0.1:41001")
  })

  it("has no page before the process is up, after it ended, or without a declaration", () => {
    for (const state of ["starting", "stopping", "stopped", "failed"] as const) {
      expect(previewUrlOf(manifest({ port: "http" }), processRecord({ state }))).toBeUndefined()
    }
    expect(previewUrlOf(manifest(), processRecord())).toBeUndefined()
    expect(previewUrlOf({}, processRecord())).toBeUndefined()
    expect(previewUrlOf(manifest({ port: "other" }), processRecord())).toBeUndefined()
  })
})
