import React from "react"
import { McpPanel } from "../components/McpPanel"
import { emitLocaleMatrix, noop } from "./run-locale-matrix"

emitLocaleMatrix(({ columns, rows }) => (
  <McpPanel
    width={columns}
    maxRows={rows - 9}
    runtimeBackend="codex"
    probing={false}
    servers={Array.from({ length: 30 }, (_, index) => ({
      name: `server-${index}`,
      transport: "http",
      enabled: true,
      source: "cognia" as const,
      status: "connected" as const,
      sessionStatus: "submitted" as const,
      sessionError: "Configuration submitted; waiting for agent confirmation.",
      probedAt: 1000,
    }))}
    onRefresh={noop}
    onApply={noop}
    onTools={noop}
    onAuth={noop}
    onReconnect={noop}
    onToggle={noop}
    onAdd={noop}
    onRemove={noop}
    onCancel={noop}
  />
))
