/**
 * The model a call's desktop tasks run on, when the person wants another one
 * than the chat's (ADR-0290 §3). Kept in the `speech` module's `liveVoice`
 * settings object beside the turn-taking preferences (`./turn-control`), for the
 * same reason: the settings type is part of the frozen plugin contract.
 */

export interface DesktopTaskModel {
  providerId: string
  modelId: string
}

export function readDesktopTaskModel(liveVoice: unknown): DesktopTaskModel | undefined {
  const { desktopModel } = (liveVoice ?? {}) as { desktopModel?: Partial<DesktopTaskModel> }
  const { providerId, modelId } = desktopModel ?? {}
  return typeof providerId === "string" && providerId && typeof modelId === "string" && modelId
    ? { providerId, modelId }
    : undefined
}

/** `null`: the chat's own model again. */
export function withDesktopTaskModel<T extends object>(
  liveVoice: T,
  model: DesktopTaskModel | null
): T {
  const { desktopModel: _before, ...rest } = liveVoice as T & { desktopModel?: unknown }
  return (model ? { ...rest, desktopModel: { ...model } } : rest) as T
}
