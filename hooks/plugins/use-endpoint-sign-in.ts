"use client"

/**
 * Signing in to an MCP endpoint of a Host from the device the person sits at
 * (ADR-0279). The Host keeps the verifier and the token. This device opens the
 * browser and hands the one-time code over.
 */

import { useCallback, useEffect, useRef, useState } from "react"

import { useHostApproval, type HostApproval } from "@/hooks/plugins/use-host-approval"
import { openUrl } from "@/lib/native/opener"
import {
  changeSignIn,
  DiscoveryRequestError,
  readDiscovery,
  type DiscoveryHostRef,
} from "@/lib/plugin/discovery/client"
import {
  canListenForSignIn,
  listenForSignIn,
  parsePastedCallback,
  PASTED_CALLBACK_URL,
  stopListeningForSignIn,
  waitForSignIn,
  type SignInCallbackAnswer,
} from "@/lib/plugin/endpoints/device-callback"
import type { SignInCallback } from "@/lib/plugin/endpoints/sign-in"

export const SIGN_IN_POLL_MS = 2000

export type SignInProblem =
  /** The person said no in the browser. */
  | "refused"
  /** Not finished in time, or another sign-in took its place. */
  | "expired"
  /** The endpoint or its plugin is gone. */
  | "gone"
  | "failed"

export type SignInStep =
  | { step: "ready" }
  | { step: "starting" }
  /** The browser is open. `paste`: its last address has to be copied over. */
  | { step: "browser"; authorizationUrl: string; paste: boolean }
  | { step: "finishing" }
  | { step: "done" }
  | { step: "problem"; problem: SignInProblem }

export interface EndpointSignIn {
  state: SignInStep
  approval: HostApproval
  start: () => void
  /** `false` when the text is not the address of the last page. */
  paste: (text: string) => boolean
  /** The browser again, for a window that did not open. */
  reopen: () => void
}

interface Attempt {
  /** Stops waiting and forgets the attempt on the Host. */
  stop: () => void
  stopped: boolean
  attemptId?: string
}

const problemOf = (error: unknown): SignInProblem =>
  error instanceof DiscoveryRequestError ? error.code : "failed"

export function useEndpointSignIn(
  host: DiscoveryHostRef,
  endpoint: { pluginId: string; endpointId: string },
  page: { done: string; failed: string }
): EndpointSignIn {
  const { pluginId, endpointId } = endpoint
  const [state, setState] = useState<SignInStep>({ step: "ready" })
  const approval = useHostApproval()
  const current = useRef<Attempt | null>(null)

  const end = useCallback(() => {
    const attempt = current.current
    current.current = null
    if (attempt && !attempt.stopped) attempt.stop()
  }, [])
  useEffect(() => end, [end])

  const finish = async (attempt: Attempt, answer: SignInCallbackAnswer | null) => {
    if (attempt.stopped) return
    if (!answer?.code || !answer.state || !attempt.attemptId) {
      end()
      return setState({ step: "problem", problem: answer ? "refused" : "expired" })
    }
    const { code, state: returned, iss } = answer
    const attemptId = attempt.attemptId
    setState({ step: "finishing" })
    await approval.run(
      async () => {
        await changeSignIn(host, {
          op: "complete",
          attemptId,
          code,
          state: returned,
          ...(iss === undefined ? {} : { iss }),
        })
        if (attempt.stopped) return
        attempt.stopped = true
        setState({ step: "done" })
      },
      (error) => {
        if (attempt.stopped) return
        // The code is used up either way.
        attempt.stopped = true
        setState({ step: "problem", problem: problemOf(error) })
      }
    )
  }

  /** The Host received the answer itself. */
  const poll = async (attempt: Attempt, expiresAtMs: number) => {
    while (!attempt.stopped) {
      await new Promise((resolve) => setTimeout(resolve, SIGN_IN_POLL_MS))
      if (attempt.stopped) return
      const status = await readDiscovery(host, {
        op: "sign_in_status",
        pluginId,
        endpointId,
      }).catch(() => null)
      if (attempt.stopped) return
      if (status?.signedIn && status.pendingAttemptId === null) {
        attempt.stopped = true
        return setState({ step: "done" })
      }
      const ended = status !== null && status.pendingAttemptId !== attempt.attemptId
      if (ended || Date.now() > expiresAtMs) {
        attempt.stopped = true
        return setState({ step: "problem", problem: "expired" })
      }
    }
  }

  const begin = async () => {
    end()
    let listenerId: string | undefined
    const attempt: Attempt = {
      stopped: false,
      stop: () => {
        attempt.stopped = true
        if (listenerId) void stopListeningForSignIn(listenerId)
        if (attempt.attemptId) {
          const { attemptId } = attempt
          void changeSignIn(host, { op: "cancel", attemptId }).catch(() => undefined)
        }
      },
    }
    current.current = attempt
    setState({ step: "starting" })

    const ask = (callback: SignInCallback) =>
      changeSignIn(host, { op: "start", pluginId, endpointId, callback })
    let way: "listen" | "host" | "paste" = "host"
    let started
    try {
      if (canListenForSignIn()) {
        way = "listen"
        const listener = await listenForSignIn(page)
        listenerId = listener.listenerId
        started = await ask({ kind: "loopback", url: listener.url })
      } else {
        started = await ask({ kind: "public" })
        if (started.status === "no-public-address") {
          way = "paste"
          started = await ask({ kind: "loopback", url: PASTED_CALLBACK_URL })
        }
      }
    } catch (error) {
      if (listenerId) void stopListeningForSignIn(listenerId)
      throw error
    }
    if (started.status === "pending") attempt.attemptId = started.attemptId
    if (attempt.stopped) return attempt.stop()
    if (started.status !== "pending") {
      attempt.stop()
      return setState(
        started.status === "authorized"
          ? { step: "done" }
          : { step: "problem", problem: "failed" }
      )
    }
    const { authorizationUrl, expiresAtMs } = started
    setState({ step: "browser", authorizationUrl, paste: way === "paste" })
    void openUrl(authorizationUrl)
    if (way === "listen" && listenerId) {
      void waitForSignIn(listenerId).then(
        (answer) => finish(attempt, answer),
        () => finish(attempt, null)
      )
    }
    if (way === "host") void poll(attempt, expiresAtMs)
  }

  const start = () =>
    void approval.run(begin, (error) => setState({ step: "problem", problem: problemOf(error) }))

  return {
    state,
    approval,
    start,
    paste: (text) => {
      const answer = parsePastedCallback(text)
      const attempt = current.current
      if (!answer || !attempt) return false
      void finish(attempt, answer)
      return true
    },
    reopen: () => {
      if (state.step === "browser") void openUrl(state.authorizationUrl)
    },
  }
}
