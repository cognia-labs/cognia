/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react"

const openExternalMock = jest.fn(async (_url: string) => {})
jest.mock("@/lib/tauri/opener", () => ({ openExternal: (url: string) => openExternalMock(url) }))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))

import type { ReleaseNote } from "@/lib/constants/release-notes"
import { LAST_SEEN_VERSION_STORAGE_KEY } from "@/lib/updates/whats-new-tracker"
import { PostUpgradeWhatsNew } from "./post-upgrade-whats-new"

describe("<PostUpgradeWhatsNew /> (A08)", () => {
  it("renders changes, migration steps, rollback guide after upgrade and dismisses cleanly", () => {
    const store: Record<string, string> = { [LAST_SEEN_VERSION_STORAGE_KEY]: "1.0.0" }
    const storage = {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => {
        store[k] = v
      },
    }
    const releases: ReleaseNote[] = [
      {
        version: "1.2.0",
        date: "2026-12-12",
        highlightKeys: ["unified"],
        summary: { en: "Unified release pipeline.", zh: "统一发布流水线。" },
        highlights: [
          {
            id: "unified",
            category: "added",
            title: { en: "Bilingual release notes", zh: "双语版本说明" },
            description: { en: "Shared everywhere.", zh: "全端共享。" },
          },
        ],
        migrationSteps: { en: ["Run config sync."], zh: ["运行配置同步。"] },
        rollbackGuide: { en: "Download 1.0.0 installer.", zh: "下载 1.0.0 安装包。" },
      },
    ]

    render(<PostUpgradeWhatsNew currentVersion="1.2.0" storage={storage} releases={releases} />)
    expect(screen.getByTestId("post-upgrade-whats-new")).toBeInTheDocument()
    expect(screen.getByText(/Updated from 1\.0\.0 to 1\.2\.0/)).toBeInTheDocument()
    expect(screen.getByText("Bilingual release notes")).toBeInTheDocument()
    expect(screen.getByText("Run config sync.")).toBeInTheDocument()
    expect(screen.getByText(/Download 1\.0\.0 installer/)).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("post-upgrade-dismiss"))
    expect(screen.queryByTestId("post-upgrade-whats-new")).toBeNull()
    expect(store[LAST_SEEN_VERSION_STORAGE_KEY]).toBe("1.2.0")
  })
})
