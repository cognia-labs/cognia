import React from "react"
import { ToolBrowser } from "../components/ToolBrowser"
import { emitLocaleMatrix, noop } from "./run-locale-matrix"

emitLocaleMatrix(({ columns, rows }) => (
  <ToolBrowser
    title="Tools"
    width={columns}
    maxRows={rows - 9}
    onClose={noop}
    entries={Array.from({ length: 100 }, (_, i) => ({
      id: `tool-${i}`,
      name: `tool-${i}`,
      source: "MCP",
      description: "很长的工具说明，需要限制行高以保持分页正确。".repeat(20),
      detail: "full description",
    }))}
  />
))
