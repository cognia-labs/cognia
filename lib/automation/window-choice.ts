/**
 * Asks the person for one window of this computer (ADR-0290 §7). The list opens
 * in the app's main window, wherever the question comes from. One is open at a
 * time, and a later question takes the place of an earlier one.
 */

import { create } from "zustand"

import type { DesktopWindow } from "./desktop-window"

export type WindowPurpose =
  /** The desktop work of a voice call. `window` is what was chosen before. */
  | { kind: "call"; window: DesktopWindow | null }
  /** One task that goes on. Its own window, of this application, is not open. */
  | { kind: "task"; title: string; appName: string }

/** `null`: none, on purpose. `undefined`: the list was closed, so nothing changes. */
export type WindowAnswer = DesktopWindow | null | undefined

export interface WindowQuestion {
  /** Tells one question from the next. */
  id: number
  purpose: WindowPurpose
  answer(window: WindowAnswer): void
}

export const useWindowQuestion = create<{ question: WindowQuestion | null }>(() => ({
  question: null,
}))

let asked = 0

export function askForWindow(purpose: WindowPurpose, signal?: AbortSignal): Promise<WindowAnswer> {
  if (signal?.aborted) return Promise.resolve(undefined)
  useWindowQuestion.getState().question?.answer(undefined)
  return new Promise((resolve) => {
    const close = () => question.answer(undefined)
    const question: WindowQuestion = {
      id: ++asked,
      purpose,
      answer(window) {
        signal?.removeEventListener("abort", close)
        if (useWindowQuestion.getState().question === question) {
          useWindowQuestion.setState({ question: null })
        }
        resolve(window)
      },
    }
    signal?.addEventListener("abort", close)
    useWindowQuestion.setState({ question })
  })
}
