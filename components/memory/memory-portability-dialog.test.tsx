/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"

import type { Memory } from "@cognia/plugin-contract/types/memory/memory"
import { MemoryPortabilityDialog } from "./memory-portability-dialog"

function makeMemory(overrides: Partial<Memory> & { id: string; text: string }): Memory {
  return {
    scope: "global",
    type: "semantic",
    tags: ["setup"],
    importance: 7,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    lastAccessedAt: 1_700_000_000_000,
    accessCount: 0,
    version: 1,
    status: "active",
    pinned: false,
    provenance: "user",
    ...overrides,
  }
}

describe("MemoryPortabilityDialog", () => {
  it("exports current filtered memories and copies the bundle", () => {
    const onCopyText = jest.fn()
    const row = makeMemory({ id: "m1", text: "User prefers pnpm workspaces." })

    render(
      <MemoryPortabilityDialog
        open
        onOpenChange={jest.fn()}
        allMemories={[row]}
        filteredRows={[row]}
        projectNames={{ "p-1": "Cognia" }}
        onCommand={jest.fn()}
        onCopyText={onCopyText}
      />
    )

    expect(screen.getByTestId("memory-export-count")).toHaveTextContent("1 memory ready to export")
    const preview = screen.getByTestId("memory-export-preview") as HTMLTextAreaElement
    expect(preview.value).toContain("cognia-memory-export-v1")
    expect(preview.value).toContain("User prefers pnpm workspaces.")

    fireEvent.click(screen.getByTestId("memory-export-copy"))
    expect(onCopyText).toHaveBeenCalledWith(preview.value)
  })
})
