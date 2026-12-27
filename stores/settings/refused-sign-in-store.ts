/**
 * The sign-ins a provider refused, by provider id. A saved key keeps its own mark
 * with its usage (`recordKeyVerdict`). This is for the credentials that are not in
 * the settings: an account, a CC Switch relay's key, a key that only the host holds.
 *
 * In-memory only: a restart is a fair reason to ask once more, as it is for the
 * subscription breaker.
 */

import { create } from "zustand"

interface RefusedSignInState {
  /** Provider id → what was refused, as {@link credentialState} names it, and when. */
  refused: Readonly<Record<string, { credential: string; at: number }>>
  refuse: (providerId: string, credential: string) => void
  /** Forget one provider's refusal, or all of them. */
  forget: (providerId?: string) => void
}

export const useRefusedSignInStore = create<RefusedSignInState>((set) => ({
  refused: {},
  refuse: (providerId, credential) =>
    set((state) => ({
      refused: { ...state.refused, [providerId]: { credential, at: Date.now() } },
    })),
  forget: (providerId) =>
    set((state) => {
      if (providerId === undefined) {
        return Object.keys(state.refused).length > 0 ? { refused: {} } : state
      }
      if (!(providerId in state.refused)) return state
      const { [providerId]: _forgotten, ...refused } = state.refused
      return { refused }
    }),
}))
