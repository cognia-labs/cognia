import React from "react"
import { HooksOverlay } from "../components/overlays/HooksOverlay"
import { emitLocaleMatrix, noop } from "./run-locale-matrix"

emitLocaleMatrix(({ columns, rows }) => (
  <HooksOverlay
    width={columns}
    maxRows={rows - 9}
    rows={Array.from({ length: 40 }, (_, i) => ({
      id: `hook-${i}`,
      label: `hook-${i}`,
      source: "builtin" as const,
      event: "PreToolUse",
      enabled: true,
      detail: "command",
    }))}
    diagnostics={["Configuration inventory"]}
    onToggle={noop}
    onEdit={noop}
    onRefresh={noop}
    onClose={noop}
  />
))
