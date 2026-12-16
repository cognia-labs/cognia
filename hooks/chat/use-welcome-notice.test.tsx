/** @jest-environment jsdom */
import { act, render, renderHook } from "@testing-library/react"
import type { ReactNode } from "react"

import type { WelcomeNotice } from "@/lib/chat/welcome-notice"
import { useWelcomeNoticeStore } from "@/stores/chat/welcome-notice-store"

import {
  WelcomeNoticeSourceScope,
  useCurrentWelcomeNotice,
  useReportWelcomeNotice,
  useWelcomeNotice,
} from "./use-welcome-notice"

const MODEL_NOTICE: WelcomeNotice = { title: "No model", blocksSend: true }
const MODULE_NOTICE: WelcomeNotice = { title: "Review waiting", blocksSend: false }

beforeEach(() => {
  useWelcomeNoticeStore.setState({ entries: {} })
})

function BuiltInSource({ notice }: { notice: WelcomeNotice | null }) {
  useReportWelcomeNotice({ id: "model", priority: 1000 }, notice)
  return null
}

function ModuleSource({ notice }: { notice: WelcomeNotice | null }) {
  useWelcomeNotice(notice)
  return null
}

function Reader({ onRead }: { onRead: (notice: WelcomeNotice | null) => void }) {
  onRead(useCurrentWelcomeNotice())
  return null
}

describe("useReportWelcomeNotice", () => {
  it("puts the notice in the queue while mounted and takes it back on unmount", () => {
    const { unmount } = render(<BuiltInSource notice={MODEL_NOTICE} />)
    expect(Object.values(useWelcomeNoticeStore.getState().entries)).toEqual([
      { id: "model", priority: 1000, notice: MODEL_NOTICE },
    ])
    unmount()
    expect(useWelcomeNoticeStore.getState().entries).toEqual({})
  })

  it("follows the source when its notice clears", () => {
    const { rerender } = render(<BuiltInSource notice={MODEL_NOTICE} />)
    rerender(<BuiltInSource notice={null} />)
    expect(useWelcomeNoticeStore.getState().entries).toEqual({})
  })

  it("keeps a second mount's notice when the first one unmounts", () => {
    const first = render(<BuiltInSource notice={MODEL_NOTICE} />)
    render(<BuiltInSource notice={MODEL_NOTICE} />)
    first.unmount()
    expect(Object.values(useWelcomeNoticeStore.getState().entries)).toHaveLength(1)
  })
})

describe("useWelcomeNotice", () => {
  it("reports under the id and priority of the welcome's scope", () => {
    const wrapper = ({ children }: { children: ReactNode }) => (
      <WelcomeNoticeSourceScope.Provider value={{ id: "delivery:review", priority: 40 }}>
        {children}
      </WelcomeNoticeSourceScope.Provider>
    )
    render(<ModuleSource notice={MODULE_NOTICE} />, { wrapper })
    expect(Object.values(useWelcomeNoticeStore.getState().entries)).toEqual([
      { id: "delivery:review", priority: 40, notice: MODULE_NOTICE },
    ])
  })

  it("refuses to run outside a source scope, where it would have no id or priority", () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    try {
      expect(() => renderHook(() => useWelcomeNotice(MODULE_NOTICE))).toThrow(
        /welcome notice source scope/
      )
    } finally {
      spy.mockRestore()
    }
  })
})

describe("useCurrentWelcomeNotice", () => {
  it("reads the highest-priority notice and follows the queue", () => {
    const reads: (WelcomeNotice | null)[] = []
    render(<Reader onRead={(n) => reads.push(n)} />)
    expect(reads.at(-1)).toBeNull()

    act(() => {
      useWelcomeNoticeStore
        .getState()
        .report({ id: "delivery:review", priority: 40 }, "m", MODULE_NOTICE)
    })
    expect(reads.at(-1)).toBe(MODULE_NOTICE)

    act(() => {
      useWelcomeNoticeStore.getState().report({ id: "model", priority: 1000 }, "b", MODEL_NOTICE)
    })
    expect(reads.at(-1)).toBe(MODEL_NOTICE)

    act(() => {
      useWelcomeNoticeStore.getState().report({ id: "model", priority: 1000 }, "b", null)
    })
    expect(reads.at(-1)).toBe(MODULE_NOTICE)
  })

  it("weighs a pane's own notice against the queue's by priority", () => {
    const QUOTA: WelcomeNotice = { title: "Out of quota", blocksSend: false }
    const local = { id: "quota", priority: 900, notice: QUOTA }
    const reads: (WelcomeNotice | null)[] = []
    function LocalReader() {
      reads.push(useCurrentWelcomeNotice(local))
      return null
    }
    render(<LocalReader />)
    // Alone, the pane's own notice is the one drawn.
    expect(reads.at(-1)).toBe(QUOTA)

    act(() => {
      useWelcomeNoticeStore
        .getState()
        .report({ id: "delivery:review", priority: 40 }, "m", MODULE_NOTICE)
    })
    expect(reads.at(-1)).toBe(QUOTA)

    act(() => {
      useWelcomeNoticeStore.getState().report({ id: "model", priority: 1000 }, "b", MODEL_NOTICE)
    })
    expect(reads.at(-1)).toBe(MODEL_NOTICE)
  })
})
