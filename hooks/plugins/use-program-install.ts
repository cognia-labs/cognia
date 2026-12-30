"use client"

/**
 * Install missing programs from the place that names them: what a plugin needs,
 * in its install review and its dependency list, or the engine of an external
 * agent. One command runs at a time, in a terminal that the caller shows.
 * `check` is called while it runs, because not every shell reports the end of
 * a command, and once more when one does.
 */

import { useCallback, useEffect, useRef, useState } from "react"

import { findProgramInstall, type UnmetProgram } from "@/lib/plugin/cli-tools/binary-status"
import { canRunProgramInstall, runProgramInstall } from "./run-program-install"

export const CHECK_INTERVAL_MS = 4_000
/** A large package takes minutes. After this the user can still check by hand. */
export const CHECK_LIMIT_MS = 15 * 60_000

/** A program to install, and the packages its command can be composed from. */
export type MissingProgram = Pick<UnmetProgram, "name" | "packages">

export interface InstallCommand {
  command: string
}

export interface ProgramInstallRun {
  program: string
  command: string
  /** Terminal session that the command runs in. */
  sessionId: string
}

export interface UseProgramInstall {
  /** The command per program, for those that can be installed from here. */
  commands: Readonly<Record<string, InstallCommand>>
  run: ProgramInstallRun | null
  /** The program of the running command is still missing and is being looked for. */
  waiting: boolean
  /** The command ended, and its program is still missing. */
  notFound: boolean
  /** The terminal did not start. */
  failed: boolean
  install: (program: string) => Promise<void>
  /** Stop looking, so that a command can be started again. */
  stop: () => void
  /**
   * Look for the programs now. Also finds a package manager that was not there
   * before, while the same programs are missing.
   */
  checkNow: () => Promise<void>
}

/** `findInstall` must keep its identity between renders. */
export function useProgramInstall(
  missing: readonly MissingProgram[],
  check: () => Promise<unknown>,
  findInstall: (program: MissingProgram) => Promise<InstallCommand | null> = findProgramInstall
): UseProgramInstall {
  const [commands, setCommands] = useState<Record<string, InstallCommand>>({})
  const [run, setRun] = useState<ProgramInstallRun | null>(null)
  /** The terminal session that is no longer waited for, and whether its command ended. */
  const [settled, setSettled] = useState<{ sessionId: string; ended: boolean } | null>(null)
  const [failed, setFailed] = useState(false)
  const [round, setRound] = useState(0)
  const starting = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const packagesKey = JSON.stringify(missing.map(({ name, packages }) => [name, packages]))
  useEffect(() => {
    if (!canRunProgramInstall()) return
    let cancelled = false
    const programs = JSON.parse(packagesKey) as Array<[string, MissingProgram["packages"]]>
    void Promise.all(
      programs.map(async ([name, packages]) => [name, await findInstall({ name, packages })])
    ).then((found) => {
      if (!cancelled) setCommands(Object.fromEntries(found.filter(([, install]) => install)))
    })
    return () => {
      cancelled = true
    }
  }, [findInstall, packagesKey, round])

  const stillMissing = !!run && missing.some(({ name }) => name === run.program)
  const done = run && settled?.sessionId === run.sessionId ? settled : null
  const waiting = stillMissing && !done
  const notFound = stillMissing && done?.ended === true
  const checkRef = useRef(check)
  useEffect(() => {
    checkRef.current = check
  }, [check])
  const sessionId = run?.sessionId
  useEffect(() => {
    if (!waiting) return
    let timer: ReturnType<typeof setTimeout>
    let stopped = false
    const next = () => {
      timer = setTimeout(async () => {
        await checkRef.current().catch(() => undefined)
        if (!stopped) next()
      }, CHECK_INTERVAL_MS)
    }
    next()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [waiting, sessionId])
  useEffect(() => {
    if (!sessionId) return
    const limit = setTimeout(() => setSettled({ sessionId, ended: false }), CHECK_LIMIT_MS)
    return () => clearTimeout(limit)
  }, [sessionId])

  const install = useCallback(
    async (program: string) => {
      const command = commands[program]?.command
      if (!command || starting.current) return
      starting.current = true
      setFailed(false)
      try {
        const { sessionId: session, ended } = await runProgramInstall(
          program,
          command,
          CHECK_LIMIT_MS
        )
        setRun({ program, command, sessionId: session })
        void ended.then(async (seen) => {
          if (!seen || !mounted.current) return
          await checkRef.current().catch(() => undefined)
          if (mounted.current) setSettled({ sessionId: session, ended: true })
        })
      } catch (error) {
        console.warn(`[program-install] the install of ${program} did not start:`, error)
        setFailed(true)
      } finally {
        starting.current = false
      }
    },
    [commands]
  )

  const stop = useCallback(() => {
    if (sessionId) setSettled({ sessionId, ended: false })
  }, [sessionId])
  const checkNow = useCallback(async () => {
    await checkRef.current()
    if (mounted.current) setRound((current) => current + 1)
  }, [])

  return { commands, run, waiting, notFound, failed, install, stop, checkNow }
}
