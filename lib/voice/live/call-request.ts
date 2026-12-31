/**
 * Asking for a call. The button sits in a message box, which is mounted anew
 * when a blank chat gets its first message or the person opens another chat.
 * The call must outlive that, so it is held once per window, by the shell, and
 * the button only leaves its request here.
 */

import { create } from "zustand"

interface LiveVoiceCallRequests {
  /** A call was asked for in this window, so what holds it is needed. */
  used: boolean
  /** The chat to talk in, or none for a new one. Taken by whoever holds the call. */
  request: { chatId: string | null } | null
  /** Start a call. While one runs, this brings it back in view. */
  ask(chatId: string | null): void
  /** A request is answered once, also when its reader mounts again. */
  take(): { chatId: string | null } | null
  /** What holds the call broke. The next request gets a new one. */
  drop(): void
}

export const useLiveVoiceCallRequests = create<LiveVoiceCallRequests>((set, get) => ({
  used: false,
  request: null,
  ask: (chatId) => set({ used: true, request: { chatId } }),
  take() {
    const { request } = get()
    if (request) set({ request: null })
    return request
  },
  drop: () => set({ used: false, request: null }),
}))
